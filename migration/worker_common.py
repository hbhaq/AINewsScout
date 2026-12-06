from datetime import datetime, timezone
import hashlib


TEXT_CHUNK_CHARACTERS = 120_000


def email_fields(row):
    day = (row.get("sent_at") or "")[:10]
    return {
        "email_title": row["subject"],
        "email_date": row["date_raw"] or day,
        "date_iso": day,
    }


class InvalidRequest(Exception):
    """The request is malformed, exceeds an operating limit, or lacks access."""


def now():
    return datetime.now(timezone.utc)


def stable_id(*values):
    digest = hashlib.sha256(repr(values).encode()).digest()
    return (int.from_bytes(digest[:8], "big") & ((1 << 52) - 1)) + 1
