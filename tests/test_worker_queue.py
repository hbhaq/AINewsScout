from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
from openai import APITimeoutError

from migration import processing, worker


def test_daily_inbox_sync_waits_until_six_utc(monkeypatch):
    monkeypatch.setattr(worker.config, "IMAP_SYNC_ENABLED", True)
    monkeypatch.setattr(worker.config, "IMAP_SYNC_HOUR", 6)
    monkeypatch.setattr(worker, "imap_configured", lambda: True)
    schedule = Mock()
    monkeypatch.setattr(worker, "schedule", schedule)
    db = Mock()
    due = datetime(2026, 12, 8, 6, tzinfo=timezone.utc)

    worker.queue_daily_sync(db, due.replace(hour=5, minute=59))
    schedule.assert_not_called()

    worker.queue_daily_sync(db, due)
    job_id = worker.stable_id(worker.SYSTEM, "2026-12-08")
    db.document.assert_any_call(f"jobRequests/{job_id}")
    db.document.assert_any_call(f"jobs/{job_id}")
    schedule.assert_called_once_with(db.transaction.return_value, db.document.return_value, db.document.return_value, due)


def test_worker_keeps_draining_search_batches_in_one_run(monkeypatch):
    db = Mock()
    snapshots = db.collection.return_value.where.return_value.order_by.return_value.limit.return_value
    job = SimpleNamespace(reference="test-search")
    snapshots.get.side_effect = [[job], [job], [job], []]
    run = Mock()
    run.return_value.execute.side_effect = [True, True, False]
    monkeypatch.setattr(worker, "Run", run)

    worker.drain_requests(db, idle_seconds=0)

    assert run.call_count == 3
    assert run.return_value.execute.call_count == 3
    assert all(call.args == (db, "test-search") for call in run.call_args_list)
    assert snapshots.get.call_count == 4


def test_worker_polls_for_requests_added_after_it_starts(monkeypatch):
    db = Mock()
    snapshots = db.collection.return_value.where.return_value.order_by.return_value.limit.return_value
    job = SimpleNamespace(reference="late-search")
    snapshots.get.side_effect = [[], [job], [], []]
    run = Mock()
    run.return_value.execute.return_value = False
    monkeypatch.setattr(worker, "Run", run)
    time = 0

    def advance(seconds):
        nonlocal time
        time += seconds

    monkeypatch.setattr(worker, "monotonic", lambda: time)
    monkeypatch.setattr(worker, "sleep", advance)

    worker.drain_requests(db, idle_seconds=10)

    run.assert_called_once_with(db, "late-search", search_batch_limit=1)
    assert time == 20


def test_search_timeout_retries_with_medium_reasoning(monkeypatch):
    monkeypatch.setattr(processing.config, "OPENAI_API_KEY", "test-key")
    monkeypatch.setattr(processing.config, "OPENAI_REASONING_EFFORT", "high")
    client = Mock()
    parsed = SimpleNamespace(findings=[])
    client.responses.parse.side_effect = [
        APITimeoutError(httpx.Request("POST", "https://api.openai.com/v1/responses")),
        SimpleNamespace(output_parsed=parsed, usage=None),
    ]
    monkeypatch.setattr(processing, "OpenAI", Mock(return_value=client))
    run = Mock()

    result, usage = processing.model_call(
        run, "test-owner", "instructions", "batch", processing.SearchFindings, reduce_effort_on_timeout=True,
    )

    assert result is parsed
    assert usage == {}
    assert [call.kwargs["reasoning"]["effort"] for call in client.responses.parse.call_args_list] == ["high", "medium"]
    assert run.reserve_model_call.call_count == 2


def test_pending_newsletter_retries_timeout_with_medium_reasoning(monkeypatch):
    monkeypatch.setattr(processing.config, "OPENAI_API_KEY", "test-key")
    monkeypatch.setattr(processing.config, "OPENAI_REASONING_EFFORT", "high")
    client = Mock()
    parsed = processing.ExtractionResult(candidates=[{
        "tag": "STRONG CANDIDATE",
        "topic": "Test topic",
        "main_idea": "Test idea",
        "excerpt": "Newsletter text",
    }])
    client.responses.parse.side_effect = [
        APITimeoutError(httpx.Request("POST", "https://api.openai.com/v1/responses")),
        SimpleNamespace(output_parsed=parsed, usage=None),
    ]
    monkeypatch.setattr(processing, "OpenAI", Mock(return_value=client))

    snapshot = Mock()
    snapshot.to_dict.return_value = {
        "id": 42, "has_candidates": False, "extraction_status": "failed",
        "subject": "Test newsletter", "date_raw": "Wed, 23 Dec 2026 00:00:00 +0000",
        "date_iso": "2026-12-23", "from_addr": "news@example.test",
    }
    query = Mock()
    query.limit.return_value.get.return_value = [snapshot]
    query.stream.return_value = []
    monkeypatch.setattr(processing, "field", lambda *args: query)
    monkeypatch.setattr(processing, "read_body", lambda row: "Newsletter text")
    run, transaction = Mock(), Mock()
    run.db.collection.return_value.order_by.return_value.stream.return_value = []
    run.save.side_effect = lambda action: action(transaction)

    counts = processing.extract_pending(run, "test-owner")

    assert counts == {"extracted": 1, "failed": 0, "empty": 0, "extract_skipped": 0}
    assert [call.kwargs["reasoning"]["effort"] for call in client.responses.parse.call_args_list] == ["high", "medium"]
    assert [call.kwargs["timeout"] for call in client.responses.parse.call_args_list] == [120, 180]
    transaction.create.assert_called_once()
    transaction.update.assert_any_call(snapshot.reference, {
        "has_candidates": True, "extraction_status": "done", "extraction_error": None,
    })


def test_search_coverage_survives_resume_and_excludes_failed_batches(monkeypatch):
    records = {
        "emails/1": {"id": 1, "subject": "Newer", "date_iso": "2026-12-12"},
        "emails/2": {"id": 2, "subject": "Older", "date_iso": "2026-12-01"},
    }

    def snapshot(path):
        data = records.get(path)
        return SimpleNamespace(exists=data is not None, get=(data or {}).get, to_dict=lambda: data)

    db = Mock()
    db.document.side_effect = lambda path: SimpleNamespace(path=path, get=lambda **_kwargs: snapshot(path))
    query = Mock()
    query.order_by.return_value.limit.return_value.get.return_value = [
        snapshot("emails/1"), snapshot("emails/2"),
    ]
    monkeypatch.setattr(processing, "field", lambda *args: query)
    monkeypatch.setattr(processing, "read_body", lambda row: "Newsletter text")
    monkeypatch.setattr(processing, "chunk_emails", lambda emails: [[email] for email in emails])
    model = Mock(side_effect=[
        (SimpleNamespace(findings=[]), {}),
        APITimeoutError(httpx.Request("POST", "https://api.openai.com/v1/responses")),
    ])
    monkeypatch.setattr(processing, "model_call", model)
    tx = Mock()
    tx.create.side_effect = tx.set.side_effect = lambda doc, data: records.update({doc.path: data})
    tx.update.side_effect = lambda doc, data: records.setdefault(doc.path, {}).update(data)
    run = Mock(id=123, db=db, queue=db.document("jobRequests/123"), job=db.document("jobs/123"), search_batch_limit=1)
    run.save.side_effect = lambda action: action(tx)
    request = {
        "owner": "fixture",
        "created_at": datetime(2026, 12, 13, tzinfo=timezone.utc),
        "payload": {"question": "Find useful research", "date_from": "2026-12-01", "date_to": "2026-12-12"},
    }

    assert processing.run_search(run, request)["continue"] is True
    assert processing.run_search(run, request)["phase"] == "done"
    search = records["searches/123"]
    assert (search["emails_read"], search["emails_total"], search["chunks_failed"]) == (1, 2, 1)
    assert (search["source_date_from"], search["source_date_to"]) == ("2026-12-01", "2026-12-12")
