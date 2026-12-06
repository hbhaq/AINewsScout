"""Bounded public URL and PDF ingestion for the external worker."""
import base64
import http.client
import ipaddress
import re
import socket
import ssl
import time
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup

from backend import config
from backend.services.content_ingest import INGEST_INSTRUCTIONS, IngestSummary, MAX_CHARS, extract_text_from_pdf
from migration.worker_common import InvalidRequest, now, stable_id

MAX_PDF_BYTES = 400_000
MAX_RESPONSE_BYTES = 1_000_000
REDIRECTS = {301, 302, 303, 307, 308}


def bounded_public_page(url):
    start = time.monotonic()
    for _ in range(5):
        try:
            parsed = urlsplit(url)
            port = {"http": 80, "https": 443}.get(parsed.scheme)
            if not port or not parsed.hostname or parsed.username is not None or parsed.port not in {None, port}:
                raise ValueError
            resolved = socket.getaddrinfo(parsed.hostname, port, type=socket.SOCK_STREAM)
            addresses = [entry[4][0] for entry in resolved]
            if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
                raise ValueError
        except (OSError, ValueError) as exc:
            raise InvalidRequest("Enter a public HTTP or HTTPS URL.") from exc

        remaining = 20 - (time.monotonic() - start)
        if remaining <= 0:
            raise InvalidRequest("The URL took too long to load.")
        if parsed.scheme == "https":
            connection = http.client.HTTPSConnection(parsed.hostname, port, context=ssl.create_default_context(), timeout=remaining)
        else:
            connection = http.client.HTTPConnection(parsed.hostname, port, timeout=remaining)
        target = parsed.path or "/"
        if parsed.query:
            target += "?" + parsed.query
        # Connect to a validated address, retaining the original hostname for TLS and HTTP.
        connection._create_connection = lambda _address, timeout, source: socket.create_connection(
            (addresses[0], port), timeout, source
        )
        try:
            connection.request("GET", target, headers={"Accept-Encoding": "identity", "User-Agent": "AINewsScout/1.0"})
            response = connection.getresponse()
            if response.status in REDIRECTS:
                location = response.getheader("Location")
                if not location:
                    raise ValueError
                url = urljoin(url, location)
                continue
            content_type = response.headers.get_content_type()
            if response.status != 200 or not (content_type.startswith("text/") or content_type == "application/json"):
                raise ValueError
            body = bytearray()
            while time.monotonic() - start < 20:
                data = response.read1(64 * 1024)
                if not data:
                    break
                body.extend(data)
                if len(body) > MAX_RESPONSE_BYTES:
                    raise ValueError
            else:
                raise TimeoutError
            soup = BeautifulSoup(bytes(body), "lxml")
            for element in soup(["script", "style", "noscript", "svg", "iframe"]):
                element.decompose()
            text = re.sub(r"\n{3,}", "\n\n", soup.get_text("\n")).strip()
            if len(text) < 80:
                raise ValueError
            return text[:MAX_CHARS]
        except (OSError, http.client.HTTPException, ValueError) as exc:
            raise InvalidRequest("Could not read a text page within the URL size and time limits.") from exc
        finally:
            connection.close()
    raise InvalidRequest("The URL exceeded the redirect limit.")


def ingest(run, owner, payload, model_call):
    kind, source, value = payload["target"], payload["source"], payload["value"]
    target = run.db.document(f"researchContext/{kind}s/items/{run.id}")
    if target.get().exists:
        return {"phase": "done", "id": run.id}
    label = source
    url = None
    if source == "url":
        url = label = value
        text = bounded_public_page(value)
    elif source == "pdf":
        try:
            raw = base64.b64decode(value, validate=True)
            if not raw.startswith(b"%PDF-") or len(raw) > MAX_PDF_BYTES:
                raise ValueError
            text = extract_text_from_pdf(raw, page_limit=40)
        except Exception as exc:
            raise InvalidRequest("Provide a text PDF of up to 400 KB and 40 pages.") from exc
    else:
        text = value.strip()

    message = f"Summarise this source as a {kind}.\nSource label: {label}\n\n----- SOURCE TEXT -----\n{text}"
    summary, usage = model_call(run, owner, INGEST_INSTRUCTIONS, message, IngestSummary)
    record = {
        **summary.model_dump(), "id": run.id, "source_url": url, "source_kind": source,
        "sort_order": int(now().timestamp() * 1000),
    }
    if kind == "probe":
        record["probe_date"] = payload["probe_date"]
    log_id = stable_id("ingestion-log", run.id)
    output = summary.model_dump_json()

    def write(transaction):
        transaction.create(target, record)
        transaction.set(run.db.document(f"llmLogs/{log_id}"), {
            "id": log_id, "email_id": None, "kind": f"{kind}_ingest", "created_at": now().isoformat(),
            "model": config.OPENAI_MODEL, "instructions_text": INGEST_INSTRUCTIONS,
            "input_text": message, "output_text": output, "input_preview": message[:500],
            "output_preview": output[:500], "meta": {"usage": usage},
        })
    run.save(write)
    return {"phase": "done", "id": run.id}
