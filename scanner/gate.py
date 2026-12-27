"""Decide which markets need scanning right now.

GitHub starts scheduled jobs hours late when it's busy, so the workflow wakes up often and this check
(a few seconds) only starts a scan when a market has closed since the last one.

    python -m scanner.gate site/data.json     -> prints ASX, US, both or none"""
from __future__ import annotations

import datetime as dt
import json
import sys
from zoneinfo import ZoneInfo

# local time by which the day's final prices are normally on Yahoo
READY = {"ASX": ("Australia/Sydney", dt.time(16, 50)), "US": ("America/New_York", dt.time(16, 45))}
MAX_TRIES, RETRY_AFTER = 3, dt.timedelta(minutes=80)


def last_session(market: str, now: dt.datetime) -> str:
    tz, ready = READY[market]
    t = now.astimezone(ZoneInfo(tz))
    d = t.date() if t.time() >= ready else t.date() - dt.timedelta(days=1)
    while d.weekday() > 4:
        d -= dt.timedelta(days=1)
    return d.isoformat()


def due(market: str, data: dict, now: dt.datetime) -> bool:
    want = last_session(market, now)
    if ((data.get("markets") or {}).get(market) or {}).get("as_of", "") >= want:
        return False
    a = (data.get("attempts") or {}).get(market) or {}
    if a.get("session", "") < want:
        return True
    # Already tried for this session: prices weren't in yet, the scan failed, or it was a public holiday.
    at = dt.datetime.fromisoformat(a["at"].replace("Z", "+00:00"))
    return a.get("n", 1) < MAX_TRIES and now - at >= RETRY_AFTER


def record(data: dict, market: str, now: dt.datetime) -> None:
    want = last_session(market, now)
    a = data.setdefault("attempts", {}).get(market) or {}
    n = a.get("n", 0) + 1 if a.get("session") == want else 1
    data["attempts"][market] = {"session": want, "n": n, "at": now.strftime("%Y-%m-%dT%H:%M:%SZ")}


if __name__ == "__main__":
    try:
        d = json.load(open(sys.argv[1]))
    except Exception:  # noqa: BLE001
        d = {}
    todo = [m for m in READY if due(m, d, dt.datetime.now(dt.timezone.utc))]
    print("both" if len(todo) == 2 else todo[0] if todo else "none")
