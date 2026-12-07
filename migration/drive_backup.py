"""Send a verified Firestore snapshot to an approved Google Drive folder."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
from urllib.parse import urlsplit

from google.auth.exceptions import RefreshError
from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
import httpx

from migration.firestore_snapshot import verify_snapshot

DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file"
DRIVE_API = "https://www.googleapis.com/drive/v3"
FOLDER_TYPE = "application/vnd.google-apps.folder"


def drive_json(response):
    if response.is_error:
        raise SystemExit(f"Drive API request failed with HTTP {response.status_code}.")
    return response.json()


def check_folder(client, folder):
    info = drive_json(client.get(f"{DRIVE_API}/files/{folder}", params={
        "fields": "id,mimeType,trashed,capabilities(canAddChildren)", "supportsAllDrives": "true",
    }))
    if (
        info.get("id") != folder or info.get("mimeType") != FOLDER_TYPE
        or info.get("trashed") or not info.get("capabilities", {}).get("canAddChildren")
    ):
        raise SystemExit("The configured Drive destination is unavailable for uploads.")
    params = {"fields": "nextPageToken,permissions(type,deleted)", "supportsAllDrives": "true"}
    while True:
        page = drive_json(client.get(f"{DRIVE_API}/files/{folder}/permissions", params=params))
        permissions = page.get("permissions", [])
        if any(item["type"] in ("anyone", "domain") and not item.get("deleted") for item in permissions):
            raise SystemExit("The configured Drive folder has link or domain-wide access.")
        if not page.get("nextPageToken"):
            return
        params["pageToken"] = page["nextPageToken"]


def upload(client, folder, name, mime_type, data):
    session = client.post("https://www.googleapis.com/upload/drive/v3/files", params={
        "uploadType": "resumable", "supportsAllDrives": "true",
        "fields": "name,parents,size,sha256Checksum",
    }, headers={
        "X-Upload-Content-Type": mime_type, "X-Upload-Content-Length": str(len(data)),
    }, json={"name": name, "parents": [folder]})
    location = session.headers.get("location", "")
    target = urlsplit(location)
    if not session.is_success or target.scheme != "https" or target.netloc != "www.googleapis.com":
        raise SystemExit(f"Drive did not start the upload (HTTP {session.status_code}).")
    result = drive_json(client.put(location, headers={"Content-Type": mime_type}, content=data))
    if (
        result.get("name") != name or result.get("parents") != [folder]
        or result.get("size") != str(len(data))
        or result.get("sha256Checksum") != hashlib.sha256(data).hexdigest()
    ):
        raise SystemExit("Drive did not confirm the destination and checksum of an uploaded file.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path, nargs="?", help="Omit to check Drive access without uploading.")
    args = parser.parse_args()
    folder = os.environ.get("SCOUT_BACKUP_DRIVE_FOLDER_ID", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{10,}", folder):
        raise SystemExit("Set the approved Drive folder ID before running the backup.")
    try:
        info = json.loads(os.environ.get("SCOUT_BACKUP_DRIVE_OAUTH", ""))
        credentials = Credentials.from_authorized_user_info(info, scopes=[DRIVE_SCOPE])
        credentials.refresh(Request())
    except (TypeError, ValueError, RefreshError):
        raise SystemExit("Drive authorization is missing or expired. Reauthorize the approved folder.") from None
    if not credentials.has_scopes([DRIVE_SCOPE]) or (
        credentials.granted_scopes is not None and set(credentials.granted_scopes) != {DRIVE_SCOPE}
    ):
        raise SystemExit("Use a Drive credential issued with the drive.file scope only.")
    with httpx.Client(timeout=120, headers={"Authorization": f"Bearer {credentials.token}"}) as client:
        check_folder(client, folder)
        if args.snapshot:
            _, checksum = verify_snapshot(args.snapshot)
            data = args.snapshot.read_bytes()
            if hashlib.sha256(data).hexdigest() != checksum:
                raise SystemExit("The snapshot changed after verification.")
            name = args.snapshot.name
            upload(client, folder, name, "application/gzip", data)
            upload(client, folder, name + ".sha256", "text/plain", f"{checksum}  {name}\n".encode())
            print("Drive verified the snapshot and checksum uploads.")
        else:
            print("Drive verified access to the restricted backup folder.")


if __name__ == "__main__":
    main()
