"""Seed synthetic AINewsScout records into a new staging project or local emulators."""
import argparse
from datetime import datetime, timedelta, timezone

from migration.admin import ROLES, initialize, role_token_hash
from migration.import_sqlite import build_documents, write_documents


def fixtures():
    today = datetime.now(timezone.utc).date()
    tables = {
        "emails": [], "candidates": [], "categories": [], "idea_searches": [], "idea_search_hits": [],
        "research_probes": [], "research_artifacts": [], "research_priorities": [],
        "research_not_useful": [], "llm_call_logs": [],
    }
    tables["categories"].extend([
        {"id": 1, "name": "Agent evaluation", "is_default": 1, "sort_order": 1, "deprecated": 0},
        {"id": 2, "name": "Earlier research", "is_default": 0, "sort_order": 2, "deprecated": 1},
    ])
    for index in range(1, 55):
        day = today - timedelta(days=(index - 1) % 20)
        title = f"Fixture newsletter {index:02d}"
        body = "An evaluation dataset compares retrieval quality for code agents [dataset guide](https://example.com/dataset)."
        tables["emails"].append({
            "id": index, "subject": title, "from_addr": "newsletter@example.test", "date_raw": str(day),
            "sent_at": day.isoformat(), "body_md": body, "gmail_id": f"fixture:{index}",
            "rfc822_message_id": f"<fixture-{index}@example.test>", "source_path": None,
            "extraction_status": "pending" if index == 54 else "done", "extraction_error": None,
        })
        if index == 54:
            continue
        tables["candidates"].append({
            "id": index, "email_id": index, "tag": "STRONG CANDIDATE", "topic": f"Fixture candidate {index:02d}",
            "main_idea": "Compare retrieval quality across two evaluation datasets.",
            "excerpt": "An evaluation dataset compares retrieval quality for code agents",
            "legacy_hash": None, "important": index in (2, 20), "shortlisted": index == 3, "deleted": index == 4,
            "category_id": 2 if index == 3 else (1 if index % 2 else None),
            "notes": "A shared fixture note." if index == 2 else "",
            "marked_at": day.isoformat() if index in (2, 3, 20) else None, "created_at": day.isoformat(),
        })
    tables["idea_searches"].append({
        "id": 1, "question": "How can we evaluate code retrieval?", "date_from": str(today - timedelta(days=7)),
        "date_to": str(today), "status": "done", "emails_total": 1, "chunks_total": 1,
        "chunks_done": 1, "chunks_failed": 0, "error": None, "created_at": str(today), "finished_at": str(today),
    })
    tables["idea_search_hits"].append({
        "id": 1, "search_id": 1, "email_id": 1, "chunk_index": 0, "relevance": "direct",
        "title": "Fixture search result", "excerpt": tables["candidates"][0]["excerpt"],
        "why_relevant": "The example includes a code retrieval evaluation.", "candidate_id": 1,
    })
    tables["llm_call_logs"].append({
        "id": 1, "kind": "extract", "model": "fixture", "email_id": 1,
        "instructions_text": "Example prompt for the admin access check.", "input_text": "Synthetic newsletter",
        "output_text": "Synthetic extraction result", "created_at": str(today), "meta_json": "{}",
    })
    return tables


def main():
    from firebase_admin import firestore

    parser = argparse.ArgumentParser()
    parser.add_argument("--project", required=True)
    args = parser.parse_args()
    db = firestore.client(initialize(args.project))
    if db.collection("emails").limit(1).get():
        raise SystemExit("Fixture seeding requires an empty staging database.")
    write_documents(db, list(build_documents(fixtures(), include_logs=True)))
    if args.project.startswith("demo-"):
        batch = db.batch()
        for role in ROLES:
            digest = role_token_hash(f"{role}.{role[0] * 43}")
            batch.set(db.collection("roleTokens").document(digest), {"role": role})
        batch.commit()
    print(f"Seeded 54 newsletters, 53 candidates and one completed search in {args.project}.")


if __name__ == "__main__":
    main()
