from datetime import datetime

import pytest

from backend.services.mailparse import forwarded_newsletter_date


@pytest.mark.parametrize(
    ("separator", "date_line", "day"),
    [
        ("---------- Forwarded message ---------", "Date: Wed, Dec 9, 2026 at 5:11\u202fPM", 9),
        ("-----Original Message-----", "Sent: Saturday, December 12, 2026 9:31 AM", 12),
        ("Begin forwarded message:", "Date: Sat, 12 Dec 2026 09:31:00 +0500", 12),
    ],
)
def test_forwarded_newsletter_date_reads_original_header(separator, date_line, day):
    message = f"""{separator}
From: Example Newsletter
{date_line}
Subject: [AINews] New issue
To: reader@example.com

Issue body.
"""
    assert forwarded_newsletter_date("Fwd: [AINews] New issue", message, datetime(2026, 12, 13))[1].day == day


@pytest.mark.parametrize(
    ("subject", "date_line", "forwarded_subject"),
    [
        ("[AINews] New issue", "Date: Sat, Dec 12, 2026", "[AINews] New issue"),
        ("Fwd: [AINews] New issue", "Date: Mon, Dec 14, 2026", "[AINews] New issue"),
        ("Fwd: [AINews] New issue", "Date: Sat, Dec 12, 2026", "[AINews] Different issue"),
        ("Fwd: [AINews] New issue", "Date: unknown", "[AINews] New issue"),
    ],
)
def test_forwarded_newsletter_date_ignores_unrelated_or_invalid_dates(subject, date_line, forwarded_subject):
    message = f"""---------- Forwarded message ---------
From: Example Newsletter
{date_line}
Subject: {forwarded_subject}
"""
    assert forwarded_newsletter_date(subject, message, datetime(2026, 12, 13)) is None
