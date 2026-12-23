"""Newsletter processing against Firestore, using the existing parsers and prompts."""
import email as email_lib
import imaplib
import logging
import ssl
from contextlib import suppress

from google.cloud.firestore_v1.base_query import FieldFilter
from openai import APIConnectionError, APIStatusError, APITimeoutError, OpenAI

from backend import config
from backend.prompts import extractor_instructions, idea_search_instructions
from backend.schemas import ALLOWED_TAGS, ExtractionResult, SearchFindings, tag_slug
from backend.services.idea_search import SearchEmail, build_chunk_input, chunk_emails, clean_findings, excerpts_match
from backend.services.imap_sync import _fetch_bytes, _imap_id, _message_allowed, imap_configured
from backend.services.links import hydrate_excerpt_links, normalize_inline_links
from backend.services.mailparse import (
    _decode_header_value, forwarded_newsletter_date, parse_date, rfc822_message_markdown,
)
from backend.services.research_context import research_context_markdown
from migration.ingest import ingest
from migration.worker_common import InvalidRequest, TEXT_CHUNK_CHARACTERS, email_fields, now, stable_id

LOG = logging.getLogger(__name__)
MAX_MAIL_BYTES = 5_000_000
MAX_BODY_CHARS = 640_000
MAX_SEARCH_EMAILS = 60
MAX_EXTRACTIONS = 20
MAX_MAIL_PER_RUN = 150
MODEL_TIMEOUT_SECONDS = 120
EXTRACTION_RETRY_TIMEOUT_SECONDS = 180


def field(query, name, operator, value):
    return query.where(filter=FieldFilter(name, operator, value))


def model_call(
    run, owner, instructions, message, schema, *,
    reduce_effort_on_timeout=False, retry_timeout=MODEL_TIMEOUT_SECONDS,
):
    if not config.OPENAI_API_KEY:
        raise InvalidRequest("The worker has no OpenAI credentials.")
    client = OpenAI(api_key=config.OPENAI_API_KEY, max_retries=0)
    effort = config.OPENAI_REASONING_EFFORT
    for attempt, output_budget in enumerate((10000, 16000)):
        run.reserve_model_call(owner)
        try:
            response = client.responses.parse(
                model=config.OPENAI_MODEL, instructions=instructions, input=message, text_format=schema,
                reasoning={"effort": effort}, max_output_tokens=output_budget, store=False,
                timeout=retry_timeout if attempt else MODEL_TIMEOUT_SECONDS,
            )
            if response.output_parsed is None:
                raise ValueError("No structured response.")
            return response.output_parsed, response.usage.model_dump() if response.usage else {}
        except APIConnectionError as exc:
            if attempt:
                raise
            if reduce_effort_on_timeout and isinstance(exc, APITimeoutError) and effort in {"high", "xhigh"}:
                effort = "medium"
                LOG.info("Retrying a timed-out %s response with medium reasoning effort.", schema.__name__)
        except APIStatusError as exc:
            if attempt or (exc.status_code not in {408, 409, 429} and exc.status_code < 500):
                raise
        except ValueError:
            if attempt:
                raise
            # A truncated answer can leave invalid JSON or no answer at all.
            if effort in {"high", "xhigh"}:
                effort = "medium"
            LOG.info("Retrying an unreadable model response with a larger output budget.")


def store_email(run, gid, message_id, msg):
    collection = run.db.collection("emails")
    for name, value in (("gmail_id", gid), ("rfc822_message_id", message_id)):
        if value and field(collection, name, "==", value).limit(1).get():
            return False
    eid = stable_id("email", gid)
    date_raw = msg.get("Date") or ""
    sent_at = parse_date(date_raw)
    body = normalize_inline_links(rfc822_message_markdown(msg, f"imap:{config.IMAP_FOLDER}"))
    if len(body) > MAX_BODY_CHARS:
        raise InvalidRequest("A newsletter exceeds the worker body limit. Review the inbox before retrying.")
    subject = _decode_header_value(msg.get("Subject")) or "(no subject)"
    original = forwarded_newsletter_date(subject, body, sent_at)
    newsletter_day = original[1] if original else sent_at
    record = {
        "id": eid, "subject": subject,
        "date_raw": date_raw, "date_iso": newsletter_day.date().isoformat() if newsletter_day else "",
        "original_date_raw": original[0] if original else None,
        "from_addr": _decode_header_value(msg.get("From")), "gmail_id": gid,
        "rfc822_message_id": message_id or None, "source_path": None, "has_candidates": False,
        "extraction_status": "pending", "extraction_error": None,
    }
    target = collection.document(str(eid))

    def write(transaction):
        for part, start in enumerate(range(0, len(body), TEXT_CHUNK_CHARACTERS)):
            transaction.set(target.collection("bodyChunks").document(str(part)), {
                "part": part, "text": body[start:start + TEXT_CHUNK_CHARACTERS],
            })
        transaction.create(target, record)
    run.save(write)
    return True


def sync_inbox(run):
    if not imap_configured():
        raise InvalidRequest("The dedicated inbox is not configured on the worker.")
    counts = {"new_emails": 0, "listed": 0, "skipped": 0, "rejected_from": 0}
    cursor = run.db.document("workerState/inbox")
    run.progress({"phase": "connecting"})
    client = imaplib.IMAP4_SSL(config.IMAP_HOST, config.IMAP_PORT, ssl_context=ssl.create_default_context(), timeout=30)
    try:
        client.login(config.IMAP_USER, config.IMAP_PASSWORD)
        if client.select(config.IMAP_FOLDER, readonly=True)[0] != "OK":
            raise InvalidRequest("The worker could not select the configured inbox.")
        _, validity = client.response("UIDVALIDITY")
        if not validity or not validity[0]:
            raise InvalidRequest("The inbox did not report UID validity.")
        identity = f"{config.IMAP_HOST}:{config.IMAP_USER}:{config.IMAP_FOLDER}:{validity[0].decode('ascii')}"
        latest = cursor.get().to_dict() or {}
        last_uid = latest.get("last_uid", 0) if latest.get("identity") == identity else 0
        run.progress({"phase": "listing"})
        status, data = client.uid("SEARCH", None, f"UID {last_uid + 1}:*")
        if status != "OK" or not data:
            raise InvalidRequest("The inbox did not return a message list.")
        uids = sorted(uid for uid in map(int, (data[0] or b"").split()) if uid > last_uid)
        counts["listed"] = len(uids)
        for current, uid in enumerate(uids[:MAX_MAIL_PER_RUN], start=1):
            status, header_parts = client.uid(
                "FETCH", str(uid), "(BODY.PEEK[HEADER.FIELDS (MESSAGE-ID FROM TO CC SENDER DELIVERED-TO RESENT-FROM X-FORWARDED-FOR X-FORWARDED-TO)])",
            )
            headers = _fetch_bytes(header_parts) if status == "OK" else None
            if headers is None:
                raise InvalidRequest("Could not fetch the next message header. Try syncing again.")
            msg = email_lib.message_from_bytes(headers)
            if not _message_allowed(msg):
                counts["rejected_from"] += 1
            else:
                message_id = (msg.get("Message-ID") or "").strip()
                gid = _imap_id(message_id, str(uid).encode("ascii"))
                if not message_id and last_uid == 0 and latest and identity != latest.get("identity"):
                    raise InvalidRequest("The inbox changed UID validity. Review messages with no Message-ID before syncing.")
                status, raw_parts = client.uid("FETCH", str(uid), f"(BODY.PEEK[]<0.{MAX_MAIL_BYTES + 1}>)")
                raw = _fetch_bytes(raw_parts) if status == "OK" else None
                if raw is None or len(raw) > MAX_MAIL_BYTES:
                    raise InvalidRequest("Could not fetch the next message within the worker size limit.")
                stored = store_email(run, gid, message_id, email_lib.message_from_bytes(raw))
                counts["new_emails" if stored else "skipped"] += 1

            def checkpoint(transaction):
                transaction.set(cursor, {"identity": identity, "last_uid": uid}, merge=True)
                transaction.update(run.job, {"progress": {"phase": "fetching", "current": current, **counts}})
            run.save(checkpoint)
    finally:
        with suppress(imaplib.IMAP4.error, OSError):
            client.logout()

    if len(uids) <= MAX_MAIL_PER_RUN:
        completed_at = now()
        def record_success(transaction):
            transaction.set(cursor, {"last_success": completed_at}, merge=True)
            transaction.set(run.db.document("settings/public"), {
                "last_successful_sync": completed_at.isoformat(),
            }, merge=True)
        run.save(record_success)
    return counts


def read_body(snapshot):
    body = "".join(part.get("text") for part in snapshot.reference.collection("bodyChunks").order_by("part").stream())
    if len(body) > MAX_BODY_CHARS:
        raise ValueError("Stored body exceeds the worker input limit.")
    return body


def scope_fields(record):
    return {
        **email_fields({
            **record,
            "date_raw": record.get("original_date_raw") or record["date_raw"],
            "sent_at": record["date_iso"],
        }),
        "from_addr": record["from_addr"],
    }


def extract_pending(run, owner):
    collection = run.db.collection("emails")
    pending = field(collection, "extraction_status", "in", ["pending", "failed"]).limit(MAX_EXTRACTIONS).get()
    counts = {"extracted": 0, "failed": 0, "empty": 0, "extract_skipped": 0}
    for current, snapshot in enumerate(pending, start=1):
        email = snapshot.to_dict()
        if email["has_candidates"]:
            counts["extract_skipped"] += 1
            run.save(lambda tx: tx.update(snapshot.reference, {"extraction_status": "done", "extraction_error": None}))
            continue
        run.progress({"phase": "extracting", "current": current, "total": len(pending), **counts})
        categories = {
            row.get("name"): row.get("id") for row in field(run.db.collection("categories"), "deprecated", "==", False).stream()
        }
        context = {
            kind: [item.to_dict() for item in run.db.collection(f"researchContext/{kind}/items").order_by("sort_order").stream()]
            for kind in ("probes", "artifacts", "priority_areas", "not_useful")
        }
        instructions = extractor_instructions(list(categories), context=research_context_markdown(context))
        result = []
        try:
            body = read_body(snapshot)
            email_date = email.get("original_date_raw") or email["date_raw"]
            message = f"Email title: {email['subject']}\nEmail date: {email_date}\n\n{body}"
            parsed, usage = model_call(
                run, owner, instructions, message, ExtractionResult,
                reduce_effort_on_timeout=True, retry_timeout=EXTRACTION_RETRY_TIMEOUT_SECONDS,
            )
            result = parsed.candidates[:100]
            status = "done" if result else "no_candidates"
        except InvalidRequest:
            raise
        except (APIConnectionError, APIStatusError, ValueError) as exc:
            LOG.warning("Extraction failed for email %s (%s).", email["id"], type(exc).__name__)
            status = "failed"
        counts[{"failed": "failed", "done": "extracted", "no_candidates": "empty"}[status]] += 1

        def write(transaction):
            for index, item in enumerate(result):
                candidate_id = stable_id("extract", email["id"], index)
                transaction.create(run.db.document(f"candidates/{candidate_id}"), {
                    "id": candidate_id, "email_id": email["id"], "tag": item.tag.value,
                    "tag_slug": tag_slug(item.tag.value), "tag_rank": ALLOWED_TAGS.index(item.tag.value),
                    "topic": item.topic.strip(), "main_idea": item.main_idea.strip(), "excerpt": hydrate_excerpt_links(item.excerpt, body),
                    "category_id": categories.get(item.category), "important": False, "shortlisted": False,
                    "deleted": False, "processed": False, "notes": "", "marked_at": None, **scope_fields(email),
                })
            if status != "failed":
                output = parsed.model_dump_json()
                log_id = stable_id("extract-log", email["id"])
                transaction.set(run.db.document(f"llmLogs/{log_id}"), {
                    "id": log_id, "email_id": email["id"], "kind": "extract", "model": config.OPENAI_MODEL,
                    "created_at": now().isoformat(), "instructions_text": instructions[:35000],
                    "input_text": message[:100000], "output_text": output[:50000],
                    "input_preview": message[:500], "output_preview": output[:500], "meta": {"usage": usage},
                })
            transaction.update(snapshot.reference, {
                "has_candidates": bool(result), "extraction_status": status,
                "extraction_error": "Extraction failed." if status == "failed" else None,
            })
            transaction.update(run.job, {"progress": {"phase": "extracting", "current": current, "total": len(pending), **counts}})
        run.save(write)
    return counts


def run_search(run, request):
    payload = request["payload"]
    target = run.db.document(f"searches/{run.id}")
    snapshot = target.get()
    if not snapshot.exists:
        emails = field(run.db.collection("emails"), "date_iso", ">=", payload["date_from"])
        emails = field(emails, "date_iso", "<=", payload["date_to"]).order_by("date_iso", direction="DESCENDING")
        summaries = emails.limit(MAX_SEARCH_EMAILS + 1).get()
        if len(summaries) > MAX_SEARCH_EMAILS:
            raise InvalidRequest(f"Select a range with at most {MAX_SEARCH_EMAILS} newsletters.")
        chunks = chunk_emails([
            SearchEmail(row.get("id"), row.get("subject"), row.get("date_iso"), read_body(row)) for row in summaries
        ])
        manifest = [[item.id for item in chunk] for chunk in chunks]

        def start(transaction):
            transaction.create(target, {
                **payload, "id": run.id, "status": "running", "created_at": request["created_at"].isoformat(),
                "finished_at": None, "error": None, "emails_total": len(summaries), "chunks_total": len(chunks),
                "emails_read": 0,
                "source_date_from": summaries[-1].get("date_iso") if summaries else None,
                "source_date_to": summaries[0].get("date_iso") if summaries else None,
                "chunks_done": 0, "chunks_failed": 0, "hits_total": 0, "phase": "searching",
                "listed": len(summaries), "current": 0, "new_emails": 0, "skipped": 0,
            })
            transaction.set(run.db.document(f"workerState/search-{run.id}"), {"manifest": {str(i): chunk for i, chunk in enumerate(manifest)}})
        run.save(start)
    state = run.db.document(f"workerState/search-{run.id}")
    manifest = state.get().get("manifest")
    summary = target.get().to_dict()
    start_index = summary["chunks_done"] + summary["chunks_failed"]
    stop_index = min(start_index + run.search_batch_limit, len(manifest)) if run.search_batch_limit else len(manifest)
    for index in range(start_index, stop_index):
        if target.get().get("status") == "cancelled" or (run.queue.get().to_dict() or {}).get("cancel_requested"):
            return {"phase": "cancelled"}
        chunk = []
        meta = {}
        for email_id in manifest[str(index)]:
            row = run.db.document(f"emails/{email_id}").get()
            meta[email_id] = row.to_dict()
            chunk.append(SearchEmail(email_id, row.get("subject"), row.get("date_iso"), read_body(row)))
        findings, failed = [], False
        try:
            result, _usage = model_call(
                run, request["owner"], idea_search_instructions(), build_chunk_input(payload["question"], chunk),
                SearchFindings, reduce_effort_on_timeout=True,
            )
            findings = clean_findings(result.findings[:100], chunk)
        except InvalidRequest:
            raise
        except (APIConnectionError, APIStatusError, ValueError) as exc:
            failed = True
            LOG.warning("Search %s chunk %s failed (%s).", run.id, index, type(exc).__name__)

        def write(transaction):
            current = target.get(transaction=transaction).to_dict()
            queued = run.queue.get(transaction=transaction).to_dict() or {}
            if current["status"] == "cancelled" or queued.get("cancel_requested") is True:
                return
            for offset, finding in enumerate(findings):
                hit_id = stable_id("hit", run.id, index, offset)
                transaction.create(target.collection("hits").document(str(hit_id)), {
                    **finding.model_dump(mode="json"), **scope_fields(meta[finding.email_id]),
                    "id": hit_id, "chunk_index": index, "candidate_id": None,
                })
            progress = {
                "chunks_done": current["chunks_done"] + int(not failed),
                "chunks_failed": current["chunks_failed"] + int(failed),
                "hits_total": current["hits_total"] + len(findings),
                "current": index + 1,
            }
            emails_read = current.get("emails_read")
            if emails_read is None and not current["chunks_failed"]:
                emails_read = sum(len(manifest[str(previous)]) for previous in range(index))
            if emails_read is not None:
                progress["emails_read"] = emails_read + (0 if failed else len(chunk))
            transaction.update(target, {**progress, "error": "One or more search batches failed." if progress["chunks_failed"] else None})
            transaction.update(run.job, {"progress": {"phase": "searching", **progress}})
        run.save(write)
    result = target.get().to_dict()
    if result["status"] == "cancelled" or (run.queue.get().to_dict() or {}).get("cancel_requested"):
        return {"phase": "cancelled"}
    if stop_index < len(manifest):
        return {"phase": "searching", "continue": True}
    if result["chunks_failed"] and not result["chunks_done"]:
        raise InvalidRequest("Every search batch failed.")
    return {"phase": "done", "error": result["error"]}


def keep_hit(run, payload):
    search_id, hit_id = payload["search_id"], payload["hit_id"]
    hit_ref = run.db.document(f"searches/{search_id}/hits/{hit_id}")
    candidate_id = stable_id("kept-hit", search_id, hit_id)
    result = {}

    def write(transaction):
        hit = hit_ref.get(transaction=transaction).to_dict()
        if not hit:
            raise InvalidRequest("Finding not found.")
        email_ref = run.db.document(f"emails/{hit['email_id']}")
        email = email_ref.get(transaction=transaction).to_dict()
        if not email:
            raise InvalidRequest("Newsletter not found.")
        category = payload["category_id"]
        if category is not None and not run.db.document(f"categories/{category}").get(transaction=transaction).exists:
            raise InvalidRequest("Unknown category.")
        candidates = run.db.collection("candidates")
        if hit.get("candidate_id"):
            match = candidates.document(str(hit["candidate_id"])).get(transaction=transaction)
            match = match if match.exists else None
        else:
            match = None
        if match is None:
            choices = field(candidates, "email_id", "==", hit["email_id"]).get(transaction=transaction)
            match = next((row for row in choices if excerpts_match(row.get("excerpt"), hit["excerpt"])), None)
        before = match.to_dict() if match else {}
        target = match.reference if match else candidates.document(str(candidate_id))
        identifier = int(target.id)
        tag = payload["tag"]
        record = {
            **before, **scope_fields(email), "id": identifier, "email_id": hit["email_id"],
            "topic": before.get("topic") or hit["title"] or "Search finding",
            "main_idea": before.get("main_idea") or hit["why_relevant"],
            "excerpt": max((before.get("excerpt", ""), hit["excerpt"]), key=len),
            "tag": tag, "tag_slug": tag_slug(tag), "tag_rank": ALLOWED_TAGS.index(tag),
            "important": payload["important"], "shortlisted": payload["shortlisted"],
            "notes": payload["notes"].strip(), "category_id": category,
            "deleted": False, "processed": True, "marked_at": before.get("marked_at") or now(),
        }
        transaction.set(target, record)
        transaction.update(hit_ref, {"candidate_id": identifier})
        transaction.update(email_ref, {"has_candidates": True})
        result.update({"candidate_id": identifier, "phase": "done"})
    run.save(write)
    return result


def process(run, request):
    kind, owner = request["kind"], request["owner"]
    if kind == "search":
        return run_search(run, request)
    if kind == "ingest":
        return ingest(run, owner, request["payload"], model_call)
    if kind == "keep":
        return keep_hit(run, request["payload"])
    progress = sync_inbox(run) if kind == "sync" else {}
    if config.OPENAI_API_KEY:
        progress.update(extract_pending(run, owner))
    elif kind == "extract":
        raise InvalidRequest("The worker has no OpenAI credentials.")
    return {**progress, "phase": "done"}
