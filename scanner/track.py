"""Live track record: what would have happened to every signal the scanner has given.

A signal is the first time a stock turns Breaking out or Buy-ready (again only after 30 days).
Rules, the same for every signal, so nothing is picked with hindsight:
  - Breaking out: buy the next session's open, unless it opens above the "don't pay more than" price.
  - Buy-ready: buy the first time it trades above the trigger within 10 sessions, same price limit.
  - Sell at a stop 7% under the entry (or the open, if it gaps below). Otherwise sell after 60 sessions.
  - Still open: marked at the latest close. Before brokerage."""
from __future__ import annotations

import numpy as np
import pandas as pd

STOP, HOLD, WAIT, REPEAT_DAYS = 0.07, 60, 10, 30


def add_signals(log: list[dict], market: str, stocks: list[dict], as_of: str) -> list[dict]:
    last = {}
    for s in log:
        if s["m"] == market:
            last[s["c"]] = max(s["d"], last.get(s["c"], ""))
    for s in stocks:
        b = s.get("buy")
        if not b or not b.get("trigger"):
            continue
        prev = last.get(s["code"])
        if prev and (pd.Timestamp(as_of) - pd.Timestamp(prev)).days < REPEAT_DAYS:
            continue
        log.append({"m": market, "c": s["code"], "d": as_of, "s": "BO" if s["status"] == "Breaking out" else "BR",
                    "g": b.get("grade"), "v": (s.get("checks") or {}).get("verdict"),
                    "t": round(float(b["trigger"]), 4), "x": round(float(b["max"]), 4), "p": round(float(s["price"]), 4)})
    return log


def outcome(sig: dict, o, h, l, c, idx, dates: pd.DatetimeIndex) -> dict | None:
    i0 = int(dates.searchsorted(pd.Timestamp(sig["d"])))
    if i0 >= len(dates) or dates[i0] != pd.Timestamp(sig["d"]) or not np.isfinite(c[i0]) or not sig["p"]:
        return None
    k = c[i0] / sig["p"]                       # prices are re-adjusted for later dividends and splits
    if not 0.05 < k < 20:
        return None
    trig, cap = sig["t"] * k, sig["x"] * k
    e = None
    for i in range(i0 + 1, min(len(c), i0 + 1 + (1 if sig["s"] == "BO" else WAIT))):
        if not np.isfinite(o[i]):
            continue
        if sig["s"] == "BO" or h[i] >= trig:
            px = o[i] if sig["s"] == "BO" else max(o[i], trig)
            if px > cap:
                return {"r": "missed"}
            e = (i, float(px))
            break
    if e is None:
        waiting = len(c) <= i0 + (1 if sig["s"] == "BO" else WAIT)
        return {"r": "waiting" if waiting else "never"}
    i, px = e
    stop, end, out, res = px * (1 - STOP), None, None, "open"
    for j in range(i, len(c)):
        if not np.isfinite(c[j]):
            continue
        if l[j] <= stop:
            out, end, res = float(min(o[j], stop) if j > i else stop), j, "stopped"
            break
        if j - i >= HOLD:
            out, end, res = float(c[j]), j, "time"
            break
        out, end = float(c[j]), j
    if end is None:
        return None
    ix0 = idx[i - 1]
    return {"r": res, "e": round(px / k, 4), "ret": round((out / px - 1) * 100, 1), "days": int(end - i),
            "ix": round((idx[end] / ix0 - 1) * 100, 1) if ix0 else None}


def evaluate(log: list[dict], market: str, px: dict, sfx: str, idx: np.ndarray, risk_on: pd.Series) -> list[dict]:
    out = []
    dates = px["Close"].index
    cols = set(px["Close"].columns)
    for s in log:
        if s["m"] != market or s["c"] + sfx not in cols:
            continue
        a = [px[f][s["c"] + sfx].to_numpy(dtype=float) for f in ("Open", "High", "Low", "Close")]
        r = outcome(s, *a, idx, dates)
        if r:
            on = risk_on.get(pd.Timestamp(s["d"]))
            out.append({**{k: s[k] for k in ("c", "d", "s", "g", "v")}, **r, "on": None if on is None else bool(on)})
    out.sort(key=lambda r: r["d"], reverse=True)
    return out
