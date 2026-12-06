"""Exercise worker transactions with emulator data and simulated external services."""
from datetime import datetime, timezone
from unittest.mock import patch

from firebase_admin import firestore
from google.cloud.firestore_v1.base_query import FieldFilter

from backend import config
from backend.schemas import ExtractionResult, SearchFindings
from backend.services import imap_sync
from migration.admin import initialize
from migration.worker import SYSTEM, Run, queue_daily_sync
from migration.worker_common import stable_id


def verify_sync(db):
    headers = (
        b"From: news@example.test\r\nTo: forwarder@example.test\r\n"
        b"Message-ID: <worker-smoke@example.test>\r\n"
    )
    raw = headers + (
        b"Subject: Synthetic inbox newsletter\r\nDate: Tue, 01 Dec 2026 12:00:00 +0000\r\n"
        b"Content-Type: text/plain; charset=utf-8\r\n\r\nSynthetic newsletter text."
    )
    extracted = ExtractionResult(candidates=[{
        "tag": "STRONG CANDIDATE", "topic": "Mock extraction result",
        "main_idea": "Evaluate retrieval quality", "excerpt": "Synthetic newsletter text.",
        "category": "Agent evaluation",
    }])
    with (
        patch.multiple(config, IMAP_USER="mailbox@example.test", IMAP_PASSWORD="dummy", OPENAI_API_KEY="dummy"),
        patch.object(imap_sync, "IMAP_ALLOWED_FROM", ["forwarder@example.test"]),
        patch("migration.processing.imap_configured", return_value=True),
        patch("migration.processing.imaplib.IMAP4_SSL") as connect,
        patch("migration.processing.model_call", return_value=(extracted, {})) as model,
    ):
        client = connect.return_value
        client.select.return_value = ("OK", [b"2"])
        client.response.return_value = ("UIDVALIDITY", [b"123"])
        client.uid.side_effect = [
            ("OK", [b"1 2"]),
            ("OK", [(b"header", headers)]),
            ("OK", [(b"body", raw)]),
            ("OK", [(b"header", b"From: unrelated@example.test\r\n")]),
            ("OK", [b"2"]),  # IMAP may echo the latest UID when no newer UIDs exist.
        ]
        Run(db, db.document("jobRequests/8005")).execute()
        Run(db, db.document("jobRequests/8006")).execute()
        assert model.call_count == 2  # One pending fixture and the newly imported newsletter.
        assert client.uid.call_count == 5

    sync = db.document("jobs/8005").get().to_dict()
    assert sync["status"] == "done", sync
    assert sync["progress"]["new_emails"] == 1 and sync["progress"]["rejected_from"] == 1, sync
    assert sync["progress"]["extracted"] == 2, sync
    retry = db.document("jobs/8006").get().to_dict()
    assert retry["status"] == "done" and retry["progress"]["new_emails"] == 0, retry
    cursor = db.document("workerState/inbox").get().to_dict()
    assert cursor["last_uid"] == 2 and cursor["last_success"], cursor
    assert db.document("settings/public").get().get("last_successful_sync") == cursor["last_success"].isoformat()
    ingested = list(db.collection("emails").where(filter=FieldFilter(
        "subject", "==", "Synthetic inbox newsletter",
    )).stream())
    assert len(ingested) == 1 and ingested[0].get("extraction_status") == "done"


def verify_schedule(db):
    morning = datetime(2026, 12, 5, 0, 59, tzinfo=timezone.utc)
    due = morning.replace(hour=1, minute=0)
    request = db.document(f"jobRequests/{stable_id(SYSTEM, due.date().isoformat())}")
    with (
        patch.multiple(config, IMAP_SYNC_ENABLED=True, IMAP_SYNC_HOUR=6),
        patch("migration.worker.imap_configured", return_value=True),
    ):
        queue_daily_sync(db, morning)
        assert not request.get().exists
        queue_daily_sync(db, due)
        first = request.get()
        queue_daily_sync(db, due.replace(hour=21))
        following = db.document(f"jobRequests/{stable_id(SYSTEM, '2026-12-06')}")
        assert not following.get().exists
        queue_daily_sync(db, due.replace(day=6))
        assert following.get().get("scheduled") is True
    assert first.get("scheduled") is True and request.get().update_time == first.update_time


def main():
    db = firestore.client(initialize("demo-ainewsscout"))
    successful = SearchFindings(findings=[{
        "email_id": 1,
        "relevance": "direct",
        "title": "Fixture evaluation",
        "excerpt": "An evaluation dataset compares retrieval quality for code agents",
        "why_relevant": "This newsletter describes an evaluation dataset.",
    }])
    with patch("migration.processing.model_call", side_effect=[(successful, {}), ValueError("simulated batch failure")]):
        queue = db.document("jobRequests/8001")
        assert Run(db, queue, search_batch_limit=1).execute() is True
        Run(db, queue, search_batch_limit=1).execute()

    search = db.document("searches/8001").get().to_dict()
    assert search["status"] == "done", search
    assert search["chunks_done"] == 1 and search["chunks_failed"] >= 1, search
    assert search["hits_total"] == 1 and search["error"], search

    for request_id in (8002, 8003):
        Run(db, db.document(f"jobRequests/{request_id}")).execute()
        job = db.document(f"jobs/{request_id}").get().to_dict()
        assert job["status"] == "done" and job["progress"]["candidate_id"] == 1, job

    hit = db.document("searches/1/hits/1").get()
    assert hit.get("candidate_id") == 1
    assert db.document("candidates/1").get().get("notes") == "Keep fixture finding"
    with patch("migration.processing.model_call") as model:
        Run(db, db.document("jobRequests/8004")).execute()
        model.assert_not_called()
    job = db.document("jobs/8004").get().to_dict()
    assert job["status"] == "cancelled", job
    assert not db.document("searches/8004").get().exists
    with patch("migration.processing.model_call") as model:
        Run(db, db.document("jobRequests/8007")).execute()
        model.assert_not_called()
    blocked = db.document("jobs/8007").get().to_dict()
    assert blocked["status"] == "failed" and "role has changed" in blocked["error"], blocked
    verify_sync(db)
    verify_schedule(db)
    print("Verified worker leases, partial search results, cancellation, deduplication, inbox sync, extraction and scheduling.")


if __name__ == "__main__":
    main()
