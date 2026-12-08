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
