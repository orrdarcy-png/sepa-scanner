"""One compact row for every listed stock in a market, including the ones the main scan drops.

The deep scan (technical.py) only covers liquid stocks. This gives everything else a price, returns,
a Trend Template tally and the reason it isn't on the list, so the hub can answer "what about X?"."""
from __future__ import annotations

import numpy as np
import pandas as pd

COLS = ["code", "name", "sector", "price", "chg", "status", "rs", "flags", "na", "hi", "lo", "r1", "r3", "r6", "r12",
        "vr", "turn", "adr", "gap", "gapd", "m50", "edge", "nc", "core"]
STATUS = ["Breaking out", "Buy-ready", "Setting up", "Trend only", "Extended", "Takeover price", "Fails trend",
          "Too thin", "New listing"]
FLAGS = ["above_150_200", "ma150_above_200", "ma200_rising", "ma50_above_150_200", "above_50", "above_52w_low",
         "near_52w_high", "rs_70"]


def _bits(crit: dict) -> tuple[int, int]:
    on = sum(1 << i for i, k in enumerate(FLAGS) if crit.get(k))
    na = sum(1 << i for i, k in enumerate(FLAGS) if crit.get(k) is None)
    return on, na


def build(close, high, low, opn, vol, meta: pd.DataFrame, rs: pd.Series, liquid: list[str], deep: dict[str, dict],
          cfg_tt: dict) -> dict:
    """deep: symbol -> analysed row from the main scan (exact flags and status win over the quick version here)."""
    c = close.ffill()
    last, n = c.iloc[-1], close.notna().sum()
    fresh = close.iloc[-5:].notna().any() & (last > 0)
    m50, m150, m200 = (c.iloc[-k:].mean().where(n >= k) for k in (50, 150, 200))
    m200p = c.iloc[-221:-21].mean().where(n >= 221)
    hi, lo = c.iloc[-252:].max(), c.iloc[-252:].min()
    ret = {k: (last / c.iloc[-1 - d] - 1) * 100 if len(c) > d else last * np.nan
           for k, d in (("r1", 21), ("r3", 63), ("r6", 126), ("r12", 251))}
    v50 = vol.iloc[-51:-1].mean()
    vr = vol.iloc[-1] / v50.where(v50 > 0)
    turn = (close * vol).iloc[-50:].mean() / 1e6
    adr = ((high / low.where(low > 0) - 1).iloc[-20:].mean()) * 100
    chg = (last / c.iloc[-2] - 1) * 100
    # most recent gap up of 4%+ on 2x volume in the last 21 sessions
    g = (opn / c.shift(1) - 1) * 100
    va = vol.shift(1).rolling(50, min_periods=30).mean()
    hit = ((g >= 4) & (vol >= 2 * va)).iloc[-21:].to_numpy()
    gv = g.iloc[-21:].to_numpy()
    liq = set(liquid)
    sectors: dict[str, int] = {}
    info = {s: (str(a or ""), str(b or ""), bool(k)) for s, a, b, k in
            zip(meta.index, meta["name"].fillna(""), meta["industry"].fillna(""), meta["core"])}

    def r(x, k=1):
        return None if x is None or not np.isfinite(x) else round(float(x), k)

    rows = []
    for j, s in enumerate(close.columns):
        if not fresh.get(s, False):
            continue
        p, d = float(last[s]), deep.get(s)
        nm, sec, core = info.get(s, ("", "", False))
        if d is not None:
            nm, sec = d.get("name") or nm, d.get("industry") or sec
            on, na = _bits(d["tt"]["criteria"])
            st = d["status"] if d["status"] == "Takeover price" or d["tt"]["pass"] or d.get("power_play") else "Fails trend"
        else:
            q = rs.get(s)
            have = np.isfinite(m200[s]) and np.isfinite(m150[s])
            crit = {"above_150_200": p > max(m150[s], m200[s]) if have else None,
                    "ma150_above_200": m150[s] > m200[s] if have else None,
                    "ma200_rising": m200[s] > m200p[s] if have and np.isfinite(m200p[s]) else None,
                    "ma50_above_150_200": m50[s] > max(m150[s], m200[s]) if have else None,
                    "above_50": p > m50[s] if np.isfinite(m50[s]) else None,
                    "above_52w_low": p >= lo[s] * (1 + cfg_tt["min_above_52w_low_pct"] / 100),
                    "near_52w_high": p >= hi[s] * (1 - cfg_tt["max_below_52w_high_pct"] / 100),
                    "rs_70": None if q is None or not np.isfinite(q) else q >= cfg_tt["min_rs_rating"]}
            on, na = _bits(crit)
            st = "New listing" if n[s] < 60 else "Too thin" if s not in liq else "Fails trend"
        k = np.flatnonzero(hit[:, j])
        gi = int(k[-1]) if len(k) else None
        ff = (d or {}).get("ff") or {}
        chk = ((d or {}).get("checks") or {}).get("verdict")
        rows.append([s.replace(".AX", ""), nm[:44], sectors.setdefault(sec, len(sectors)), r(p, 4 if p < 2 else 2), r(chg[s], 2),
                     STATUS.index(st), int(rs[s]) if s in rs.index and np.isfinite(rs[s]) else None, on, na,
                     r((p / hi[s] - 1) * 100), r((p / lo[s] - 1) * 100, 0), *(r(ret[x][s]) for x in ("r1", "r3", "r6", "r12")),
                     r(vr[s], 2), r(turn[s], 2 if turn[s] < 10 else 0), r(adr[s]),
                     r(gv[gi, j]) if gi is not None else None, len(hit) - 1 - gi if gi is not None else None,
                     r(m50[s], 4 if p < 2 else 2), int(bool(ff.get("edge"))),
                     {"Pass": 1, "Mixed": 2, "Fail": 3}.get(chk, 0), int(core)])
    counts = {k: 0 for k in STATUS}
    for x in rows:
        counts[STATUS[x[5]]] += 1
    return {"cols": COLS, "status": STATUS, "sectors": list(sectors), "rows": rows, "counts": counts}


def missing(row: list) -> list[str]:
    """Trend Template rules a stock fails, from its compact row."""
    on, na = row[COLS.index("flags")], row[COLS.index("na")]
    return [k for i, k in enumerate(FLAGS) if not (on >> i) & 1 and not (na >> i) & 1]
