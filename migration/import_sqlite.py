"""Inventory and import an offline SQLite backup from Railway."""
import argparse
from collections import Counter
from datetime import datetime, timezone
import json
import sqlite3
from pathlib import Path

from backend.services.links import hydrate_excerpt_links, normalize_inline_links
from migration.admin import initialize
from migration.worker_common import TEXT_CHUNK_CHARACTERS, email_fields

RESEARCH_TABLES = {
    "research_probes": "probes",
    "research_artifacts": "artifacts",
    "research_priorities": "priority_areas",
    "research_not_useful": "not_useful",
}
TAG_SLUGS = {
    "HIGH PRIORITY RESEARCH AREA": "high-priority",
    "STRONG CANDIDATE": "strong",
    "POSSIBLE CANDIDATE": "possible",
}
FINISHED_STATUSES = {"done", "failed", "partial", "cancelled"}


def read_table(connection, table):
    exists = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (table,),
    ).fetchone()
    if not exists:
        return []
    return [dict(row) for row in connection.execute(f"SELECT * FROM {table} ORDER BY id")]


def timestamp(value):
    if not value:
        return None
    dt = datetime.fromisoformat(value)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def load_snapshot(path):
    with sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True) as connection:
        connection.row_factory = sqlite3.Row
        connection.execute("BEGIN")
        integrity = connection.execute("PRAGMA quick_check").fetchone()[0]
        if integrity != "ok":
            raise ValueError(f"SQLite integrity check failed: {integrity}")
        return {
            table: read_table(connection, table)
            for table in (
                "emails", "candidates", "categories", "idea_searches",
                "idea_search_hits", "jobs", "llm_call_logs", *RESEARCH_TABLES,
            )
        }


def build_documents(tables, include_logs):
    emails = {row["id"]: row for row in tables["emails"]}
    candidate_ids = {row["id"] for row in tables["candidates"]}
    category_ids = {row["id"] for row in tables["categories"]}
    search_ids = {row["id"] for row in tables["idea_searches"]}
    finished = {row["id"] for row in tables["idea_searches"] if row["status"] in FINISHED_STATUSES}
    with_candidates = {candidate["email_id"] for candidate in tables["candidates"]}
    hits_total = Counter(row["search_id"] for row in tables["idea_search_hits"])
    for row in emails.values():
        path = f"emails/{row['id']}"
        body = normalize_inline_links(row["body_md"])
        for part, start in enumerate(range(0, len(body), TEXT_CHUNK_CHARACTERS)):
            yield f"{path}/bodyChunks/{part}", {"part": part, "text": body[start:start + TEXT_CHUNK_CHARACTERS]}
        yield path, {
            "id": row["id"], "subject": row["subject"], "from_addr": row["from_addr"],
            "date_raw": row["date_raw"], "date_iso": email_fields(row)["date_iso"],
            "gmail_id": row["gmail_id"], "rfc822_message_id": row["rfc822_message_id"],
            "source_path": row["source_path"], "has_candidates": row["id"] in with_candidates,
            "extraction_status": "pending" if row["extraction_status"] == "running" else row["extraction_status"],
            "extraction_error": "Extraction failed." if row["extraction_error"] else None,
        }

    for row in tables["categories"]:
        yield f"categories/{row['id']}", {
            **row, "is_default": bool(row["is_default"]), "deprecated": bool(row.get("deprecated")),
        }

    for row in tables["candidates"]:
        email = emails[row["email_id"]]
        category_id = row["category_id"]
        if category_id is not None and category_id not in category_ids:
            raise ValueError(f"Candidate {row['id']} has an unknown category.")
        marks = {flag: bool(row[flag]) for flag in ("important", "shortlisted", "deleted")}
        slug = TAG_SLUGS.get(row["tag"], row["tag"])
        yield f"candidates/{row['id']}", {
            **row, **marks, **email_fields(email), "from_addr": email["from_addr"],
            "tag_slug": slug, "tag_rank": list(TAG_SLUGS).index(row["tag"]) if row["tag"] in TAG_SLUGS else len(TAG_SLUGS),
            "processed": any(marks.values()), "marked_at": timestamp(row.get("marked_at")),
            "excerpt": hydrate_excerpt_links(row["excerpt"], email["body_md"]),
        }

    for row in tables["idea_searches"]:
        if row["id"] not in finished:
            continue
        summary = {key: value for key, value in row.items() if key not in {"job_id", "error"}}
        yield f"searches/{row['id']}", {
            **summary, "error": "One or more search batches failed." if row["error"] else None,
            "hits_total": hits_total[row["id"]],
            "phase": row["status"], "current": row["emails_total"], "listed": 0, "new_emails": 0, "skipped": 0,
        }

    for row in tables["idea_search_hits"]:
        if row["search_id"] not in search_ids:
            raise ValueError(f"Search hit {row['id']} has an unknown search.")
        if row["search_id"] not in finished:
            continue
        email = emails[row["email_id"]]
        if row["candidate_id"] is not None and row["candidate_id"] not in candidate_ids:
            raise ValueError(f"Search hit {row['id']} has an unknown candidate.")
        yield f"searches/{row['search_id']}/hits/{row['id']}", {
            **row, **email_fields(email), "excerpt": hydrate_excerpt_links(row["excerpt"], email["body_md"]),
        }

    for table, kind in RESEARCH_TABLES.items():
        for row in tables[table]:
            yield f"researchContext/{kind}/items/{row['id']}", row

    if include_logs:
        for row in tables["llm_call_logs"]:
            meta = json.loads(row.get("meta_json") or "{}")
            yield f"llmLogs/{row['id']}", {
                **{key: value for key, value in row.items() if key != "meta_json"},
                "meta": meta, "input_preview": row["input_text"][:500],
                "output_preview": row["output_text"][:500],
            }


def validate_sizes(documents):
    maximum = 0
    for path, record in documents:
        byte_size = len(json.dumps(record, ensure_ascii=False, default=str).encode())
        maximum = max(maximum, byte_size)
        if byte_size > 900_000:
            raise ValueError(f"{path} exceeds the import size threshold ({byte_size} bytes).")
    return maximum


def write_documents(db, documents):
    chunk_counts = Counter(path.split("/")[1] for path, _ in documents if "/bodyChunks/" in path)
    batch = db.batch()
    mutations = 0
    for path, record in documents:
        target = db.document(path)
        if path.startswith("emails/") and path.count("/") == 1:
            for part in target.collection("bodyChunks").stream():
                if int(part.id) >= chunk_counts[target.id]:
                    part.reference.delete()
        batch.set(target, record)
        mutations += 1
        if mutations >= 12:
            batch.commit()
            batch = db.batch()
            mutations = 0
    if mutations:
        batch.commit()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("backup", type=Path)
    parser.add_argument("--project", help="Write to this project. Omit to inventory and validate only.")
    parser.add_argument("--logs", required=True, choices=["omit", "include"])
    args = parser.parse_args()
    tables = load_snapshot(args.backup)
    documents = list(build_documents(tables, args.logs == "include"))
    print(json.dumps({
        "source_counts": {table: len(data) for table, data in tables.items()},
        "target_counts": dict(Counter(path.split("/")[0] for path, _ in documents)),
        "max_serialized_document_bytes": validate_sizes(documents),
        "interrupted_searches": sum(row["status"] not in FINISHED_STATUSES for row in tables["idea_searches"]),
        "interrupted_jobs": sum(row["status"] not in FINISHED_STATUSES for row in tables["jobs"]),
    }, indent=2))
    if args.project:
        from firebase_admin import firestore

        db = firestore.client(initialize(args.project))
        write_documents(db, documents)
        for path, expected in documents:
            actual = db.document(path).get()
            if not actual.exists or actual.to_dict() != expected:
                raise SystemExit(f"Import reconciliation failed at {path}")
        print(f"Verified {len(documents)} imported documents in {args.project}.")


if __name__ == "__main__":
    main()
