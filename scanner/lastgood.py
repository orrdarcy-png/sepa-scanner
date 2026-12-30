"""Keep the last good Yahoo figures, so a scan where Yahoo sends blanks doesn't downgrade a stock.

The store is fundamentals.json on the "data" branch: {symbol: {group: {"d": day received, "ne": the next results
date known that day, ...figures}}}. Each group of figures comes from one Yahoo request, and is reused only when
that whole request came back blank. If Yahoo answered but left one figure out (it does this after a loss, for
example), that figure stays missing.

Saved figures are dropped once they are too old, or once a results date has passed since they were saved,
because a newer report has probably replaced them."""
from __future__ import annotations

import datetime as dt

# group: (figures that show the request worked, everything saved with them)
GROUPS = {
    "info": (("mcap", "eps_q_growth", "rev_growth", "inst_pct"),
             ("mcap", "float", "shares", "inst_pct", "insider_pct", "pe", "fwd_pe", "eps_q_growth", "rev_growth",
              "gross_margin", "op_margin", "net_margin", "roe", "debt", "cash", "analysts", "rec", "next_earnings")),
    "eps": (("eps_yoy",), ("eps_yoy", "eps_accel", "freq")),
    "rev": (("rev_yoy",), ("rev_yoy", "rev_accel")),
    "margin": (("net_margin_trend",), ("net_margin_trend", "margin_expanding")),
    "annual": (("eps_annual_yoy", "rev_annual_yoy"), ("eps_annual_yoy", "rev_annual_yoy", "eps_breakout_year")),
    "surprises": (("surprises",), ("surprises",)),
}


def has(f: dict, group: str) -> bool:
    return any(f.get(k) not in (None, [], "") for k in GROUPS[group][0])


def usable(saved: dict, today: str, max_days: int) -> bool:
    age = (dt.date.fromisoformat(today) - dt.date.fromisoformat(saved["d"])).days
    ne = saved.get("ne")
    return age <= max_days and not (ne and saved["d"] < ne <= today)


def fill(store: dict, fund: dict[str, dict], today: str, max_days: int = 45) -> None:
    """Save what Yahoo sent today and fill blank groups from the store. Changes both arguments.
    f["reused"] records the day each reused group was received."""
    for sym, f in fund.items():
        mine = store.setdefault(sym, {})
        for group in [g for g, s in mine.items() if not usable(s, today, max_days)]:
            del mine[group]
        fresh = [g for g in GROUPS if has(f, g)]
        reused = {}
        for group, saved in mine.items():
            if group not in fresh:
                for k in GROUPS[group][1]:
                    if f.get(k) in (None, [], "") and k in saved:
                        f[k] = saved[k]
                reused[group] = saved["d"]
        if reused:
            f["reused"] = reused
        for group in fresh:
            mine[group] = {"d": today, "ne": f.get("next_earnings"),
                           **{k: f[k] for k in GROUPS[group][1] if f.get(k) not in (None, [], "")}}


def prune(store: dict, today: str, max_days: int = 45) -> dict:
    out = {s: {g: x for g, x in groups.items() if usable(x, today, max_days)} for s, groups in store.items()}
    return {s: g for s, g in out.items() if g}


def growth_from(f: dict) -> tuple[str | None, str | None]:
    """The days the EPS growth and the sales growth in use were received, each None if it came in today."""
    r = f.get("reused") or {}

    def day(series, summary, group):
        return r.get(group) if f.get(series) else r.get("info") if f.get(summary) is not None else None
    return day("eps_yoy", "eps_q_growth", "eps"), day("rev_yoy", "rev_growth", "rev")
