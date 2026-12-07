"""Back up and restore Firestore documents using the standard API on Spark."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
import os
from pathlib import Path
import sys
from urllib.parse import quote

import google.auth
from google.auth.transport.requests import Request
import httpx


SCOPE = "https://www.googleapis.com/auth/datastore"
FORMAT = "ainewsscout-firestore-v1"


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def request(client, method, path, **kwargs):
    response = client.request(method, quote(path, safe="/:()"), **kwargs)
    if response.is_error:
        # Some API errors include full document paths. Keep those out of logs.
        raise SystemExit(f"Firestore {method} request failed with HTTP {response.status_code}.")
    return response.json()


def list_pages(client, parent, read_time, *, collection=None):
    options = {"pageSize": 100, "readTime": read_time}
    while True:
        if collection is None:
            page = request(client, "POST", f"{parent}:listCollectionIds", json=options)
            yield from page.get("collectionIds", [])
        else:
            page = request(client, "GET", f"{parent}/{collection}", params={**options, "showMissing": "true"})
            yield from page.get("documents", [])
        token = page.get("nextPageToken")
        if not token:
            return
        options["pageToken"] = token


def read_snapshot(client, database):
    root = f"{database}/documents"
    stamp = request(client, "POST", f"{root}:batchGet", json={"documents": [f"{root}/settings/public"]})
    read_time = stamp[0]["readTime"]

    def children(parent):
        return [
            document
            for collection in list_pages(client, parent, read_time)
            for document in list_pages(client, parent, read_time, collection=collection)
        ]

    documents = []
    parents = [root]
    with ThreadPoolExecutor(max_workers=16) as workers:
        while parents:
            next_parents = []
            for items in workers.map(children, parents):
                for document in items:
                    # Missing parents may still have subcollections.
                    next_parents.append(document["name"])
                    if "updateTime" in document:
                        documents.append(document)
            parents = next_parents
    return {
        "format": FORMAT,
        "database": database,
        "readTime": read_time,
        "documents": sorted(documents, key=lambda document: document["name"]),
    }


def write_snapshot(snapshot, path):
    if path.parent.stat().st_mode & 0o077:
        raise SystemExit("Use a private output directory with permissions 0700.")
    data = encode(snapshot)
    created = False
    try:
        with open(path, "xb", opener=lambda name, flags: os.open(name, flags, 0o600)) as output:
            created = True
            with gzip.GzipFile(fileobj=output, mode="wb", mtime=0) as compressed:
                compressed.write(data)
            output.flush()
            os.fsync(output.fileno())
        if gzip.decompress(path.read_bytes()) != data:
            raise ValueError("Snapshot failed verification after writing.")
    except BaseException:
        if created:
            path.unlink()
        raise


def verify_snapshot(path):
    if path.is_symlink() or path.stat().st_mode & 0o077:
        raise SystemExit("Use a private snapshot file with permissions 0600.")
    compressed = path.read_bytes()
    snapshot = json.loads(gzip.decompress(compressed))
    if snapshot["format"] != FORMAT:
        raise ValueError("Unknown snapshot format.")
    prefix = f"{snapshot['database']}/documents/"
    seen = set()
    for document in snapshot["documents"]:
        name = document["name"]
        parts = name[len(prefix):].split("/")
        if not name.startswith(prefix) or len(parts) % 2 or not all(parts) or name in seen:
            raise ValueError("Snapshot contains an invalid or duplicate document path.")
        if not isinstance(document.get("fields", {}), dict) or "updateTime" not in document:
            raise ValueError("Snapshot contains an invalid Firestore document.")
        seen.add(name)
    return snapshot, hashlib.sha256(compressed).hexdigest()


def restore(client, database, documents, start):
    writes = []
    size = 0
    for index, document in enumerate(documents[start:], start=start):
        write = {"update": {"name": document["name"], "fields": document.get("fields", {})}}
        write_size = len(encode(write))
        if writes and (len(writes) >= 100 or size + write_size > 6_000_000):
            request(client, "POST", f"{database}/documents:commit", json={"writes": writes})
            print(f"Restore checkpoint --start {index}", flush=True)
            writes = []
            size = 0
        writes.append(write)
        size += write_size
    if writes:
        request(client, "POST", f"{database}/documents:commit", json={"writes": writes})
    print(f"Restore complete through document {len(documents)}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["backup", "verify", "restore"])
    parser.add_argument("file", type=Path)
    parser.add_argument("--project")
    parser.add_argument("--apply", action="store_true", help="Write snapshot documents to the source project.")
    parser.add_argument("--start", type=int, default=0, help="Resume a restore from its last printed checkpoint.")
    parser.add_argument("--token-stdin", action="store_true", help="Read an operator OAuth token from stdin.")
    args = parser.parse_args()
    if args.action == "verify":
        snapshot, digest = verify_snapshot(args.file)
    else:
        if not args.project:
            parser.error("--project is required")
        database = f"projects/{args.project}/databases/(default)"
        if args.action == "restore":
            snapshot, digest = verify_snapshot(args.file)
            if snapshot["database"] != database:
                parser.error("restore requires the snapshot's source project")
            if not 0 <= args.start <= len(snapshot["documents"]):
                parser.error("--start is outside the snapshot")
        if args.action == "backup" or args.apply:
            if args.token_stdin:
                token = sys.stdin.readline().strip()
            else:
                credentials, _ = google.auth.default(scopes=[SCOPE])
                credentials.refresh(Request())
                token = credentials.token
            with httpx.Client(base_url="https://firestore.googleapis.com/v1/", timeout=45, headers={
                "Authorization": f"Bearer {token}",
            }) as client:
                if args.action == "backup":
                    write_snapshot(read_snapshot(client, database), args.file)
                    snapshot, digest = verify_snapshot(args.file)
                else:
                    restore(client, database, snapshot["documents"], args.start)
        else:
            print("Restore preview. To write documents, add --apply.")
    prefix = f"{snapshot['database']}/documents/"
    paths = [document["name"][len(prefix):].split("/") for document in snapshot["documents"]]
    print(f"Snapshot time: {snapshot['readTime']}")
    print(f"Documents: {len(paths)} ({sum(len(parts) > 2 for parts in paths)} nested)")
    print(f"Top-level collections: {len({parts[0] for parts in paths})}")
    print(f"SHA-256: {digest}")


if __name__ == "__main__":
    main()
