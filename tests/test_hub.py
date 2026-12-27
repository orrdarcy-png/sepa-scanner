import datetime as dt

import numpy as np
import pandas as pd

from scanner import allstocks, gate, technical, track, universe

UTC = dt.timezone.utc


def test_gate_waits_for_close_and_handles_holidays():
    # Mon 28 Dec 2026, 07:31 Brisbane: Friday (Christmas Day) is the last weekday session for both
    now = dt.datetime(2026, 12, 27, 21, 31, tzinfo=UTC)
    assert gate.last_session("ASX", now) == gate.last_session("US", now) == "2026-12-25"
    d = {"markets": {"US": {"as_of": "2026-12-24"}}, "attempts": {}}
    assert gate.due("US", d, now)
    gate.record(d, "US", now)
    assert not gate.due("US", d, now + dt.timedelta(minutes=30))      # just tried
    assert gate.due("US", d, now + dt.timedelta(hours=2))              # one more go
    for h in (2, 4):
        gate.record(d, "US", now + dt.timedelta(hours=h))
    assert not gate.due("US", d, now + dt.timedelta(hours=12))         # holiday: stop trying
    assert gate.due("US", d, dt.datetime(2026, 12, 28, 21, 50, tzinfo=UTC))   # Monday's close
    d["markets"]["US"]["as_of"] = "2026-12-28"
    assert not gate.due("US", d, dt.datetime(2026, 12, 28, 21, 50, tzinfo=UTC))
    assert not gate.due("US", {"markets": {"US": {"as_of": "2026-12-24"}}}, dt.datetime(2026, 12, 25, 21, 40, tzinfo=UTC))


def _sig(**k):
    return {"m": "US", "c": "X", "d": "2026-01-05", "s": "BR", "g": "A", "v": "Pass", "t": 10.0, "x": 10.5, "p": 9.8, **k}


def _run(sig, bars):
    a = np.array(bars, float).T
    return track.outcome(sig, *a, np.linspace(100, 110, len(bars)), pd.bdate_range("2026-01-05", periods=len(bars)))


def test_track_outcomes():
    d0 = (9.7, 9.9, 9.6, 9.8)
    r = _run(_sig(), [d0, (9.8, 10.2, 9.7, 10.1), (10.1, 11.2, 10, 11)])
    assert r["r"] == "open" and r["e"] == 10 and r["ret"] == 10.0
    assert _run(_sig(), [d0, (9.8, 10.2, 9.7, 10.1), (9.0, 9.1, 8.8, 9)])["ret"] == -10.0      # gapped through the stop
    assert _run(_sig(), [d0, (9.8, 10.2, 9.2, 10.1)])["ret"] == -7.0
    assert _run(_sig(), [d0, (11, 11.2, 10.9, 11)])["r"] == "missed"
    assert _run(_sig(), [d0] * 12)["r"] == "never"
    assert _run(_sig(), [d0] * 3)["r"] == "waiting"
    assert _run(_sig(s="BO"), [d0, (10.1, 10.3, 10, 10.2)])["e"] == 10.1
    half = [tuple(x / 2 for x in b) for b in (d0, (9.8, 10.2, 9.7, 10.1), (10.1, 11.2, 10, 11))]   # later 2-for-1 split
    assert _run(_sig(), half)["ret"] == 10.0


def test_signals_not_repeated_within_30_days():
    s = [{"code": "X", "status": "Buy-ready", "price": 9.8, "buy": {"trigger": 10, "max": 10.5, "grade": "A"}}]
    log = track.add_signals([], "US", s, "2026-01-05")
    assert len(track.add_signals(log, "US", s, "2026-01-20")) == 1
    assert len(track.add_signals(log, "US", s, "2026-02-10")) == 2


def test_takeover_pinned():
    c = np.r_[np.full(100, 7.5), np.full(40, 10.0)]
    assert technical.takeover_pinned(c * 1.002, c * 0.998, c)["jump"] > 30
    assert technical.takeover_pinned(c * 1.02, c * 0.98, c) is None            # still trading normally
    flat = np.full(140, 10.0)
    assert technical.takeover_pinned(flat * 1.002, flat * 0.998, flat) is None  # quiet, but never jumped


def test_us_list_keeps_companies_only():
    names = {"UNH": "UnitedHealth Group Incorporated Common Stock", "TSM": "Taiwan Semiconductor American Depositary Shares",
             "NTRS": "Northern Trust Corporation - Common Stock", "BFAM": "Bright Horizons Common Stock",
             "ABCW": "Abc Corp - Warrant", "ABCU": "Abc Acquisition Corp - Units", "XYZR": "Xyz Inc - Rights"}
    t = universe._companies(pd.DataFrame({"code": names, "name": names}).assign(code=list(names), industry=""))
    assert set(t["code"]) == {"UNH", "TSM", "NTRS", "BFAM"}
    assert universe._asx_name("EMERALD RESOURCES NL") == "Emerald Resources NL"
    assert universe._asx_name("BANK OF QUEENSLAND LIMITED.") == "Bank of Queensland"


def test_every_stock_gets_a_reason():
    n, idx = 260, pd.bdate_range("2025-01-01", periods=260)
    up = pd.DataFrame({"UP.AX": np.linspace(1, 3, n), "DN.AX": np.linspace(3, 1, n), "THIN.AX": np.linspace(1, 3, n)}, index=idx)
    vol = pd.DataFrame(1e6, index=idx, columns=up.columns)
    meta = pd.DataFrame({"name": "x", "industry": "y", "core": True}, index=up.columns)
    r = allstocks.build(up, up, up, up, vol, meta, pd.Series({"UP.AX": 99, "DN.AX": 1}), ["UP.AX", "DN.AX"], {},
                        {"min_above_52w_low_pct": 25, "max_below_52w_high_pct": 25, "min_rs_rating": 70})
    by = {x[0]: x for x in r["rows"]}
    assert allstocks.missing(by["UP"]) == [] and len(allstocks.missing(by["DN"])) == 8
    assert r["status"][by["THIN"][5]] == "Too thin"
