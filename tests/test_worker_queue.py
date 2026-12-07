from types import SimpleNamespace
from unittest.mock import Mock

from migration import worker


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
