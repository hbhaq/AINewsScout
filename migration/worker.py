"""Claim and run Firestore jobs using Application Default Credentials."""
import argparse
from datetime import date, timedelta
import logging
import re
from time import monotonic, sleep
from uuid import uuid4
from zoneinfo import ZoneInfo

from firebase_admin import auth, firestore
from google.api_core.exceptions import DeadlineExceeded, ResourceExhausted, ServiceUnavailable
from google.cloud.firestore_v1.base_query import FieldFilter

from backend import config
from backend.schemas import ALLOWED_TAGS
from migration.admin import initialize
from migration.processing import process, imap_configured
from migration.worker_common import InvalidRequest, now, stable_id

LOG = logging.getLogger(__name__)
LEASE = timedelta(minutes=16)
RETRY_WAIT = timedelta(minutes=2)
MAX_ATTEMPTS = 3
QUEUE_POLL_SECONDS = 15
WORK_SECONDS = 35 * 60
VIEW_ROLES = {"viewer", "analyst", "admin"}
REVIEW_ROLES = {"analyst", "admin"}
SYSTEM = "scheduled-sync"
SYNC_TIMEZONE = ZoneInfo("Asia/Karachi")


def authorize(db, request):
    owner = request["owner"]
    kind = request["kind"]
    payload = request["payload"]
    if not isinstance(owner, str) or not isinstance(payload, dict):
        raise InvalidRequest("Invalid request.")
    if owner == SYSTEM and kind == "sync" and request.get("scheduled") is True:
        return
    try:
        user = auth.get_user(owner)
    except auth.UserNotFoundError as exc:
        raise InvalidRequest("This account no longer has access.") from exc
    auth_time = request.get("auth_time")
    if (
        user.disabled or not user.email_verified
        or not any(provider.provider_id == "google.com" for provider in user.provider_data)
        or type(auth_time) is not int or auth_time * 1000 < (user.tokens_valid_after_timestamp or 0)
    ):
        raise InvalidRequest("This Google account does not have access.")
    # Firestore Rules match these request fields to the active session
    # grant when the job is submitted. Recheck the verifier for revocation.
    token_hash = request.get("token_hash")
    if not isinstance(token_hash, str) or not re.fullmatch(r"[a-f0-9]{64}", token_hash):
        raise InvalidRequest("A valid role token is required.")
    token = db.collection("roleTokens").document(token_hash).get().to_dict() or {}
    role = request.get("role")
    if role not in VIEW_ROLES or token.get("role") != role:
        raise InvalidRequest("This role token is no longer valid.")
    email = (user.email or "").lower()
    if not email or "/" in email or request.get("email", email) != email:
        raise InvalidRequest("This Google account has changed. Sign in and try again.")
    assignment = db.collection("roleAssignments").document(email).get()
    if assignment.exists and assignment.get("role") != role:
        raise InvalidRequest("This account's role has changed. Sign in and try again.")
    if kind in {"sync", "extract"} and not payload and role in REVIEW_ROLES:
        return
    if kind == "ingest" and role == "admin":
        target, source, value = (payload.get(key) for key in ("target", "source", "value"))
        limits = {"text": 40000, "url": 2000, "pdf": 533336}
        if (
            set(payload) == {"target", "source", "value", "probe_date"}
            and target in ("probe", "artifact") and isinstance(source, str) and source in limits
            and (target == "probe" or source == "url")
            and isinstance(value, str) and 0 < len(value.strip()) <= limits[source]
        ):
            probe_date = payload["probe_date"]
            try:
                if target == "probe" and isinstance(probe_date, str) and date.fromisoformat(probe_date).isoformat() == probe_date:
                    return
                if target == "artifact" and probe_date is None:
                    return
            except ValueError as exc:
                raise InvalidRequest("Select a valid probe date.") from exc
    if kind == "keep" and role in REVIEW_ROLES:
        ids = [payload.get(key) for key in ("search_id", "hit_id")]
        category = payload.get("category_id")
        notes = payload.get("notes")
        if (
            set(payload) == {"search_id", "hit_id", "category_id", "notes", "tag", "important", "shortlisted"}
            and all(type(value) is int and value > 0 for value in ids)
            and (category is None or (type(category) is int and category > 0))
            and isinstance(notes, str) and len(notes) <= 10000
            and payload["tag"] in ALLOWED_TAGS
            and type(payload["important"]) is bool and type(payload["shortlisted"]) is bool
            and (payload["important"] or payload["shortlisted"])
        ):
            return
    if kind == "search" and set(payload) == {"question", "date_from", "date_to"}:
        question = payload["question"]
        if isinstance(question, str) and 0 < len(question.strip()) <= 2000:
            try:
                bounds = [payload[key] for key in ("date_from", "date_to")]
                if any(not isinstance(day, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day) for day in bounds):
                    raise ValueError
                start, end = map(date.fromisoformat, bounds)
            except ValueError as exc:
                raise InvalidRequest("Select a valid date range.") from exc
            if start <= end <= now().date():
                return
    raise InvalidRequest("The request is invalid or your role cannot perform it.")


@firestore.transactional
def claim(transaction, queue, job, lock, token, search):
    request = queue.get(transaction=transaction).to_dict()
    prior = job.get(transaction=transaction).to_dict()
    locked = lock.get(transaction=transaction).to_dict()
    current = now()
    if not request or request["available_at"] > current or (locked and locked["until"] > current):
        return None
    if prior and prior["status"] in {"done", "failed", "cancelled"}:
        transaction.delete(queue)
        return None
    summary = search.get(transaction=transaction).to_dict() if request["kind"] == "search" and prior else None
    attempts = request.get("attempts", 0) + 1
    expires = current + LEASE
    transaction.set(lock, {"token": token, "until": expires})
    transaction.update(queue, {"available_at": expires, "attempts": attempts})
    if not prior:
        prior = {
            "id": int(queue.id), "kind": request["kind"], "owner": request["owner"], "status": "running",
            "payload": {}, "progress": {}, "created_at": request["created_at"].isoformat(),
            "finished_at": None, "error": None,
        }
    transaction.set(job, {**prior, "status": "running"})
    if summary and summary["status"] == "queued":
        transaction.update(search, {"status": "running", "phase": "searching"})
    return request, attempts


class Run:
    def __init__(self, db, queue, *, search_batch_limit=None):
        self.db, self.queue = db, queue
        self.job = db.collection("jobs").document(queue.id)
        self.search = db.document(f"searches/{queue.id}")
        self.lock = db.document("workerState/lock")
        self.token = uuid4().hex
        self.id = int(queue.id)
        self.search_batch_limit = search_batch_limit

    def _save(self, transaction, write, complete, retry, release):
        current = now()
        lock = self.lock.get(transaction=transaction).to_dict() or {}
        if lock.get("token") != self.token or lock["until"] <= current:
            raise ServiceUnavailable("Worker lease expired.")
        write(transaction)
        if complete:
            transaction.delete(self.queue)
            transaction.delete(self.lock)
        elif retry:
            transaction.update(self.queue, {"available_at": current + RETRY_WAIT})
            transaction.delete(self.lock)
        elif release:
            transaction.update(self.queue, {"available_at": current, "attempts": 0})
            transaction.delete(self.lock)
        else:
            expires = current + LEASE
            transaction.update(self.lock, {"until": expires})
            transaction.update(self.queue, {"available_at": expires})

    def save(self, write, *, complete=False, retry=False, release=False):
        firestore.transactional(self._save)(self.db.transaction(), write, complete, retry, release)

    def progress(self, data):
        self.save(lambda transaction: transaction.update(self.job, {"progress": data}))

    def reserve_model_call(self, owner):
        # Count requests before issuing them, including calls lost on interruption.
        key = now().date().isoformat()
        global_budget = self.db.document(f"workerUsage/{key}")
        user_budget = global_budget.collection("users").document(str(stable_id(owner)))
        per_user = 20 if owner != SYSTEM else 40

        def reserve(transaction):
            total = (global_budget.get(transaction=transaction).to_dict() or {}).get("calls", 0)
            personal = (user_budget.get(transaction=transaction).to_dict() or {}).get("calls", 0)
            if total >= 100 or personal >= per_user:
                raise InvalidRequest("The daily AI request limit has been reached.")
            transaction.set(global_budget, {"calls": total + 1})
            transaction.set(user_budget, {"calls": personal + 1})
        self.save(reserve)

    def execute(self):
        claimed = claim(self.db.transaction(), self.queue, self.job, self.lock, self.token, self.search)
        if claimed is None:
            return
        request, attempts = claimed
        try:
            if attempts > MAX_ATTEMPTS:
                raise InvalidRequest("The worker could not recover the interrupted request.")
            authorize(self.db, request)
            result = {"phase": "cancelled"} if request.get("cancel_requested") else process(self, request)
        except (ServiceUnavailable, DeadlineExceeded):
            if attempts < MAX_ATTEMPTS:
                LOG.warning("Retrying job %s after a transient service failure.", self.id)
                self.requeue(retry=True)
                return False
            self.finish("failed", "A service was temporarily unavailable.")
        except InvalidRequest as exc:
            self.finish("failed", str(exc))
        except ResourceExhausted:
            # Leave the request in the queue. If Firestore is over quota, the lease
            # expires and a later run can resume from the last saved inbox cursor.
            raise
        except Exception as exc:
            LOG.error("Job %s failed (%s).", self.id, type(exc).__name__)
            self.finish("failed", "The worker could not complete this request.")
        else:
            if result.get("continue"):
                self.requeue()
                return True
            status = "cancelled" if result.get("phase") == "cancelled" else "done"
            self.finish(status, result.get("error"), result)
        return False

    def requeue(self, *, retry=False):
        def write(transaction):
            summary = self.search.get(transaction=transaction).to_dict()
            if summary and summary["status"] == "running":
                transaction.update(self.search, {"status": "queued", "phase": "queued"})
            transaction.update(self.job, {"status": "queued"})
        self.save(write, retry=retry, release=not retry)

    def finish(self, status, error, result=None):
        def write(transaction):
            data = {"status": status, "error": error, "finished_at": now().isoformat()}
            if result is not None:
                data["progress"] = result
            snapshot = self.search.get(transaction=transaction)
            if snapshot.exists and snapshot.get("status") not in {"cancelled", "done"}:
                transaction.update(self.search, data_without_progress(data))
            transaction.update(self.job, data)
        self.save(write, complete=True)


def data_without_progress(data):
    return {key: value for key, value in data.items() if key != "progress"}


@firestore.transactional
def schedule(transaction, queue, job, current):
    if queue.get(transaction=transaction).exists or job.get(transaction=transaction).exists:
        return
    transaction.create(queue, {
        "owner": SYSTEM, "kind": "sync", "payload": {}, "scheduled": True,
        "created_at": current, "available_at": current,
    })


def publish_settings(db):
    ref = db.document("settings/public")
    settings = {
        "inbox_configured": imap_configured(), "inbox_enabled": config.IMAP_SYNC_ENABLED and imap_configured(),
        "sync_hour": config.IMAP_SYNC_HOUR, "sync_timezone": SYNC_TIMEZONE.key,
        "openai_configured": bool(config.OPENAI_API_KEY),
        "worker_available": True, "openai_model": config.OPENAI_MODEL,
        "openai_reasoning_effort": config.OPENAI_REASONING_EFFORT,
    }
    current = ref.get().to_dict() or {}
    if "last_successful_sync" not in current:
        inbox = db.document("workerState/inbox").get().to_dict() or {}
        if inbox.get("last_success"):
            settings["last_successful_sync"] = inbox["last_success"].isoformat()
    if any(current.get(key) != value for key, value in settings.items()):
        ref.set(settings, merge=True)


def queue_daily_sync(db, current):
    local = current.astimezone(SYNC_TIMEZONE)
    if config.IMAP_SYNC_ENABLED and imap_configured() and local.hour >= config.IMAP_SYNC_HOUR:
        doc_id = str(stable_id(SYSTEM, local.date().isoformat()))
        schedule(db.transaction(), db.document(f"jobRequests/{doc_id}"), db.document(f"jobs/{doc_id}"), current)


def due_requests(db, current):
    return db.collection("jobRequests").where(filter=FieldFilter("available_at", "<=", current)).order_by("available_at")


def drain_requests(db, idle_seconds):
    deadline = monotonic() + WORK_SECONDS
    idle_until = monotonic() + idle_seconds
    while monotonic() < deadline:
        worked = False
        for snapshot in due_requests(db, now()).limit(10).get():
            if monotonic() >= deadline:
                return
            claimed = Run(db, snapshot.reference, search_batch_limit=1).execute()
            worked = worked or claimed is not None
        if worked:
            idle_until = monotonic() + idle_seconds
            continue
        remaining = min(idle_until, deadline) - monotonic()
        if remaining <= 0:
            return
        sleep(min(QUEUE_POLL_SECONDS, remaining))


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    parser = argparse.ArgumentParser()
    parser.add_argument("--project", required=True)
    parser.add_argument("--schedule-sync", action="store_true", help="Queue today's sync once, at or after the configured Islamabad hour.")
    parser.add_argument("--poll-for", type=int, default=0, help="Seconds to wait for further requests when the queue is empty.")
    args = parser.parse_args()
    if not 0 <= args.poll_for <= 300:
        parser.error("--poll-for must be between 0 and 300 seconds")
    db = firestore.client(initialize(args.project))
    current = now()
    try:
        if args.schedule_sync:
            queue_daily_sync(db, current)
        publish_settings(db)
        drain_requests(db, args.poll_for)
    except ResourceExhausted:
        LOG.error("Firestore quota exhausted. The next scheduled run can retry pending work.")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
