"""Run the SEPA scan and build the web page.

    python -m scanner.run                 # real data (Yahoo), all enabled markets
    python -m scanner.run --market ASX    # one market
    python -m scanner.run --demo          # synthetic data, no internet (for testing the page)
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import logging
import math
import os
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import yaml

from . import allstocks, gate, lastgood, track
from . import market as mk
from . import technical as tech
from .build_site import build
from .universe import load_universe

ROOT = Path(__file__).resolve().parent.parent
log = logging.getLogger("scanner")

STATUS_ORDER = {"Breaking out": 0, "Buy-ready": 1, "Setting up": 2, "Trend only": 3, "Extended": 4, "Takeover price": 5}


def clean(o):
    """Make numpy / NaN values JSON-safe."""
    if isinstance(o, dict):
        return {k: clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [clean(v) for v in o]
    if isinstance(o, (np.floating, float)):
        f = float(o)
        return None if math.isnan(f) or math.isinf(f) else round(f, 4)
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.bool_,)):
        return bool(o)
    if o is pd.NaT:
        return None
    if isinstance(o, (pd.Timestamp, dt.date)):
        return o.strftime("%Y-%m-%d")
    return o


def tech_score(r: dict) -> float:
    tt, b = r["tt"], r.get("base")
    s = float(np.clip((r["rs"] - 70) / 29, 0, 1)) * 25
    s += float(np.clip((25 - tt["pct_below_high"]) / 25, 0, 1)) * 10
    s += min(tt["ma200_months_up"], 5)
    if b:
        s += b["quality"] / 100 * 25
    if r.get("power_play"):
        s = max(s, 60)
    ud = r.get("updown_vol") or 1
    s += float(np.clip((ud - 1) / 1, 0, 1)) * 5
    s += {1: 5, 2: 5, 3: 3}.get(r["base_no"], 0)
    return s


def changes(prev: dict | None, stocks: list[dict], every: dict, as_of: str) -> dict | None:
    """What moved on or off the watchlist since the previous session."""
    if not prev or not prev.get("all"):
        return None
    if prev.get("as_of") == as_of:
        return prev.get("changes")
    was, now = {s["code"]: s["status"] for s in prev.get("stocks", [])}, {s["code"]: s["status"] for s in stocks}
    row = {r[0]: r for r in every["rows"]}
    up = lambda st: [c for c, x in now.items() if x == st and was.get(c) != st]  # noqa: E731
    gone = []
    for c, st in was.items():
        if c not in now and c in row:
            gone.append({"code": c, "was": st, "misses": allstocks.missing(row[c])[:3],
                         "status": every["status"][row[c][5]]})
    gone.sort(key=lambda g: STATUS_ORDER.get(g["was"], 9))
    return {"since": prev.get("as_of"), "broke_out": up("Breaking out"), "ready": up("Buy-ready"),
            "added": [c for c in now if c not in was], "dropped": gone[:60], "n_dropped": len(gone)}


def numbers_check(name: str, mcfg: dict, cfg: dict, cands: list[dict], as_of: str, demo: bool) -> None:
    """Free numbers check for every Breaking out and Buy-ready stock: the data-only parts of the full
    SEPA review, plus recent announcements (ASX) or filings (SEC). Saved as r["checks"] and r["news"]."""
    ncfg = cfg.get("numbers_check") or {}
    if not ncfg.get("enabled", True):
        return
    from .checks import run_checks
    todo = [r for r in cands if r["status"] in ("Breaking out", "Buy-ready")][:ncfg.get("max_names_per_market", 150)]
    if not todo:
        return
    ccfg = {**(cfg.get("fundamentals") or {}), **ncfg}
    if demo:
        from .synthetic import demo_deep, demo_news
        deep = {r["symbol"]: demo_deep(r["symbol"]) for r in todo}
        news = {r["code"]: demo_news(r["code"], name, as_of) for r in todo}
    else:
        from .fundamentals import fetch_deep_many
        from . import news as nw
        deep = fetch_deep_many([r["symbol"] for r in todo], as_of, ccfg)
        codes = [r["code"] for r in todo]
        try:
            news = nw.fetch_asx(codes, as_of, ccfg.get("news_days", 30)) if name == "ASX" else \
                nw.fetch_sec(codes, as_of, ccfg.get("news_days", 30))
        except Exception as e:  # noqa: BLE001
            log.warning("%s announcements failed: %s", name, e)
            news = {}
    for r in todo:
        n = news.get(r["code"]) or {"ok": False}
        try:
            r["checks"] = run_checks(r.get("fund"), deep.get(r["symbol"]), n, name, as_of, mcfg.get("currency", ""), ccfg)
        except Exception as e:  # noqa: BLE001
            log.warning("numbers check %s failed: %s", r["symbol"], e)
            continue
        if n.get("ok"):
            r["news"] = {k: n.get(k) for k in ("items", "url", "note")}


def yahoo_gap(cands: list[dict]) -> dict | None:
    """Count the stocks without fresh profit growth, for the page's warning. None unless it's far more than
    the few Yahoo never covers."""
    reused = [r["ff"]["reused"] for r in cands if r["ff"].get("reused")]
    missing = sum(1 for r in cands if r["ff"].get("eps_state") == "missing")
    if len(reused) + missing < max(3, 0.25 * len(cands)):
        return None
    return {"stocks": len(cands), "reused": len(reused), "missing": missing, "oldest": min(reused, default=None)}


def scan_market(name: str, mcfg: dict, cfg: dict, demo: bool, prev: dict | None = None,
                siglog: list | None = None, saved: dict | None = None, today: str | None = None) -> dict:
    if demo:
        from .synthetic import demo_market
        uni, px = demo_market(name, mcfg["index"])
    else:
        from .data import download_index, download_prices
        idx_used, idx_df = download_index([mcfg["index"]] + list(mcfg.get("index_fallbacks", [])))
        uni = load_universe(name, mcfg.get("universe", "auto"))
        if len(uni) < 50:
            raise RuntimeError(f"stock list for {name} came back with only {len(uni)} names")
        px = download_prices(list(uni["symbol"]))
        if not px:
            raise RuntimeError("Yahoo returned no price data (probably rate limiting); the next run should work")
        got = int(px["Close"].iloc[-5:].notna().any().sum())
        if got < 0.5 * len(uni):
            raise RuntimeError(f"Yahoo returned recent prices for only {got} of {len(uni)} stocks")
        idx_df.index = idx_df.index.normalize()
        for f in list(px):
            d = px[f]
            d.index = d.index.normalize()
            d = d[~d.index.duplicated()].reindex(d.index.union(idx_df.index))
            d[mcfg["index"]] = idx_df[f].reindex(d.index)
            px[f] = d
        if idx_used != mcfg["index"]:
            log.warning("%s: using %s instead of %s for the index", name, idx_used, mcfg["index"])
    close, high, low, opn, vol = px["Close"], px["High"], px["Low"], px["Open"], px["Volume"]
    idx_sym = mcfg["index"]
    if idx_sym not in close.columns or close[idx_sym].dropna().empty:
        raise RuntimeError(f"no index data for {idx_sym}")
    # use the index's trading calendar
    cal = close[idx_sym].dropna().index
    close, high, low, opn, vol = (d.reindex(cal) for d in (close, high, low, opn, vol))
    index_c = close[idx_sym].ffill().to_numpy()
    stocks = [s for s in close.columns if s != idx_sym]

    # liquidity filter
    last = close[stocks].ffill().iloc[-1]
    turnover = (close[stocks] * vol[stocks]).iloc[-50:].mean()
    bars = close[stocks].notna().sum()
    fresh = close[stocks].iloc[-5:].notna().any()
    liquid = [s for s in stocks if last.get(s, 0) >= mcfg["min_price"] and turnover.get(s, 0) >= mcfg["min_turnover"]
              and bars.get(s, 0) >= 60 and fresh.get(s, False)]
    log.info("%s: %d symbols, %d liquid", name, len(stocks), len(liquid))

    rs = tech.rs_rating(tech.rs_raw(close[liquid]))
    ecfg = {"gap_min_pct": 4, "gap_vol_mult": 2.0, "gap_lookback_days": 63, "breadth_on_pct": 55,
            **(cfg.get("tested_edge") or {})}
    if "core" not in uni.columns:
        uni["core"] = True
    meta = uni.drop_duplicates("symbol").set_index("symbol")
    tcfg = cfg.get("takeover") or {}
    rows = []
    for s in liquid:
        df = pd.DataFrame({"o": opn[s], "h": high[s], "l": low[s], "c": close[s], "v": vol[s]}).dropna()
        df = df[(df["c"] > 0) & (df["h"] >= df["l"])]
        if len(df) < 60:
            continue
        ic = pd.Series(index_c, index=cal).reindex(df.index).ffill().to_numpy()
        try:
            r = tech.analyze(*(df[k].to_numpy(dtype=float) for k in "ohlcv"), float(rs.get(s, 1)) if pd.notna(rs.get(s)) else 1.0, ic,
                             cfg["trend_template"], cfg["vcp"])
        except Exception as e:  # noqa: BLE001
            log.warning("analyze %s failed: %s", s, e)
            continue
        # RS line vs index
        rsl = df["c"].to_numpy() / ic
        r["rs_line"] = {
            "new_high": bool(rsl[-1] >= np.nanmax(rsl[-252:]) * 0.995),
            "up_6w": bool(len(rsl) > 30 and rsl[-1] > rsl[-31]),
            "up_13w": bool(len(rsl) > 65 and rsl[-1] > rsl[-66]),
            "series": [round(float(x / rsl[-130:][0] * 100), 1) for x in rsl[-130:]] if len(rsl) >= 130 else None,
        }
        m = meta.loc[s] if s in meta.index else {}
        r.update({"symbol": s, "code": s.replace(".AX", ""), "rs": int(rs.get(s, 1)) if pd.notna(rs.get(s)) else 1,
                  "name": (m.get("name") if hasattr(m, "get") else "") or "",
                  "industry": (m.get("industry") if hasattr(m, "get") else "") or "",
                  "listed": m.get("listed") if hasattr(m, "get") else None,
                  "turnover": float(turnover.get(s, 0)), "dates": [d.strftime("%Y-%m-%d") for d in df.index[-130:]]})
        o_, c_, v_ = (df[k].to_numpy(dtype=float) for k in "ocv")
        r["gap"] = tech.earnings_gap(o_, c_, v_, ecfg["gap_min_pct"], ecfg["gap_vol_mult"],
                                     mcfg.get("gap_lookback_days", ecfg["gap_lookback_days"]))
        r["core"] = bool(m.get("core", True)) if hasattr(m, "get") else True
        pin = tech.takeover_pinned(*(df[k].to_numpy(dtype=float) for k in "hlc"), tcfg.get("jump_pct", 8),
                                   tcfg.get("max_daily_range_pct", 0.9), tcfg.get("max_range_pct", 4))
        if pin:
            r["pinned"], r["status"] = pin, "Takeover price"
            r["warnings"].insert(0, f"Jumped {pin['jump']}% {pin['days_ago']} sessions ago and has barely moved since "
                                    f"(all within {pin['band']}%). It looks held at a takeover price, so there's little left to gain")
        r["score_tech"] = tech_score(r)
        rows.append(r)

    ix = mk.index_state(index_c)
    core = [s for s in liquid if bool(meta["core"].get(s, True))]
    br, on50 = mk.breadth(close[core if len(core) >= 100 else liquid])
    cands = [r for r in rows if r["tt"]["pass"] or r.get("power_play")]
    cands.sort(key=lambda r: -r["score_tech"])

    # fundamentals for the strongest names
    fcfg = cfg["fundamentals"]
    if fcfg.get("enabled", True):
        from .fundamentals import fundamental_flags, fundamental_score
        if demo:
            from .synthetic import demo_fundamentals
            fund = {r["symbol"]: demo_fundamentals(r["symbol"]) for r in cands}
        else:
            from .fundamentals import fetch_many
            fund = fetch_many([r["symbol"] for r in cands[:fcfg["max_names_per_market"]]])
            if saved is not None and today:
                lastgood.fill(saved, fund, today, fcfg.get("reuse_days", 45))
        for r in cands:
            f = fund.get(r["symbol"])
            if f:
                pts, notes = fundamental_score(f, fcfg)
                r["fund"], r["fund_pts"], r["fund_notes"] = f, pts, notes
                since = min((d for d in lastgood.growth_from(f) if d), default=None)
                if since:
                    r["warnings"].append("Yahoo left out profit or sales growth this scan, so this uses the last good figures, "
                                         f"from {pd.Timestamp(since).strftime('%-d %b %Y')}")
                r["name"] = r["name"] or f.get("name") or ""
                r["industry"] = r["industry"] or f.get("industry") or f.get("sector") or ""
                ne = f.get("next_earnings")
                if ne:
                    days = (pd.Timestamp(ne) - pd.Timestamp(cal[-1])).days
                    if 0 <= days <= 14:
                        r["warnings"].append(f"Reports earnings in {days} days ({ne}): don't hold a full position "
                                             "into the report without a profit cushion")
    numbers_check(name, mcfg, cfg, cands, cal[-1].strftime("%Y-%m-%d"), demo)
    for r in cands:
        r["ff"] = fundamental_flags(r.get("fund"), fcfg) if fcfg.get("enabled", True) else \
            {"data": False, "eps": False, "pass": False, "accel": False, "code33": False, "eps_state": "missing"}
        # tested edge: strong earnings gap + EPS growth, the two stock-level filters from the backtest
        r["ff"]["gap"] = bool(r.get("gap"))
        r["ff"]["edge"] = bool(r.get("gap") and r["ff"].get("eps"))
        r["score"] = round(r["score_tech"] + r.get("fund_pts", 0))
        # plain buy instruction: the trigger (pivot) and the highest price worth paying (pivot + max chase)
        if r["status"] in ("Breaking out", "Buy-ready") and r.get("pivot"):
            r["buy"] = {"trigger": r["pivot"], "max": r["pivot"] * (1 + cfg["vcp"]["max_chase_pct"] / 100),
                        "grade": "A" if r["ff"]["edge"] else "B"}
        lst = r.get("listed")
        ft = (r.get("fund") or {}).get("first_trade")
        when = pd.Timestamp(lst) if lst is not None and not pd.isna(lst) else (pd.Timestamp(ft, unit="s") if ft else None)
        r["years_listed"] = round((pd.Timestamp(cal[-1]) - when).days / 365.25, 1) if when is not None else None
    cands.sort(key=lambda r: (STATUS_ORDER.get(r["status"], 9), not r["ff"]["edge"], -r["score"]))
    n_bo = sum(1 for r in cands if r["status"] == "Breaking out")
    out = {
        "name": name, "index": idx_sym, "currency": mcfg["currency"], "as_of": cal[-1].strftime("%Y-%m-%d"),
        "index_state": ix, "breadth": br,
        "regime": mk.regime(ix, br, len(cands), n_bo, len(liquid)),
        "breadth_group": "S&P 1500" if len(core) < len(liquid) else "liquid stocks",
        "groups": mk.groups(rows),
        "rs_leaders_in_weak_tape": [r["code"] for r in sorted(rows, key=lambda r: -r["rs"])
                                    if r["rs_line"]["new_high"] and ix["from_high"] < -5][:15],
        "stocks": [{k: v for k, v in r.items() if k not in ("score_tech", "listed")} for r in cands],
    }
    out["yahoo_gap"] = yahoo_gap(cands) if fcfg.get("enabled", True) else None
    # the backtest only bought in a "risk-on" market; half size in neutral markets did worse than sitting out
    on = bool(ix["above200"] and br["pct_above_50"] >= ecfg["breadth_on_pct"])
    out["regime"]["risk_on"] = on
    out["regime"]["tested"] = (
        f"Tested rule: new buys {'ON' if on else 'OFF'}. Index {'above' if ix['above200'] else 'below'} its 200-day, "
        f"{br['pct_above_50']}% of stocks above their 50-day (needs {ecfg['breadth_on_pct']}%+). "
        + ("" if on else "In the backtest, sitting out beat trading half size."))
    every = clean(allstocks.build(close[stocks], high[stocks], low[stocks], opn[stocks], vol[stocks], meta, rs, liquid,
                                  {r["symbol"]: r for r in rows}, cfg["trend_template"]))
    out["all"] = every
    out["coverage"] = {"listed": len(uni), "priced": len(every["rows"]), "liquid": len(liquid),
                       "source": uni.attrs.get("source", "")}
    out["changes"] = changes(prev, out["stocks"], every, out["as_of"])
    if siglog is not None:
        track.add_signals(siglog, name, out["stocks"], out["as_of"])
        ic = pd.Series(index_c, index=cal)
        on_day = (ic > ic.rolling(200).mean()) & (on50.reindex(cal) >= ecfg["breadth_on_pct"])
        out["record"] = track.evaluate(siglog, name, {"Open": opn, "High": high, "Low": low, "Close": close},
                                       mcfg.get("suffix", ""), index_c, on_day)
    fxc = mcfg.get("fx")  # e.g. "USD": convert to A$ for an Australian investor
    if fxc:
        if demo:
            rate = 1.53
        else:
            from .data import aud_per
            rate = aud_per(fxc)
        if rate:
            out["fx"] = {"code": fxc, "aud_per": round(rate, 4)}
    return clean(out)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--market", action="append")
    ap.add_argument("--demo", action="store_true")
    ap.add_argument("--out", default=str(ROOT / "site"))
    ap.add_argument("--signals", help="signal log to read and update (JSON)")
    ap.add_argument("--fundamentals", help="last good Yahoo figures to read and update (JSON)")
    ap.add_argument("--config", default=str(ROOT / "config.yaml"))
    a = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    cfg = yaml.safe_load(Path(a.config).read_text())
    outdir = Path(a.out)
    outdir.mkdir(parents=True, exist_ok=True)
    prev, attempts = {}, {}
    pj = outdir / "data.json"
    if pj.exists():
        try:
            old = json.loads(pj.read_text())
            prev, attempts = old.get("markets", {}), old.get("attempts", {})
        except Exception:  # noqa: BLE001
            prev = {}
    markets = {k: v for k, v in prev.items() if k in cfg["markets"] and cfg["markets"][k].get("enabled", True)}
    errors = {}
    data = {"attempts": attempts}
    siglog = []
    if a.signals and Path(a.signals).exists():
        siglog = json.loads(Path(a.signals).read_text())
    saved = {}
    if a.fundamentals and Path(a.fundamentals).exists():
        saved = json.loads(Path(a.fundamentals).read_text())
    today = dt.datetime.now(ZoneInfo("Australia/Brisbane")).date().isoformat()
    for name, mcfg in cfg["markets"].items():
        if not mcfg.get("enabled", True) or (a.market and name not in a.market):
            continue
        gate.record(data, name, dt.datetime.now(dt.timezone.utc))
        try:
            markets[name] = scan_market(name, mcfg, cfg, a.demo, prev.get(name), siglog, saved, today)
        except Exception as e:  # noqa: BLE001
            log.exception("%s scan failed: %s", name, e)
            import traceback
            tb = traceback.extract_tb(e.__traceback__)
            where = f" (at {Path(tb[-1].filename).name}:{tb[-1].lineno})" if tb else ""
            errors[name] = f"{type(e).__name__}: {e}{where}"[:300]
    if a.signals:
        Path(a.signals).write_text("[\n" + ",\n".join(json.dumps(x, separators=(",", ":")) for x in siglog) + "\n]\n")
    if a.fundamentals and not a.demo:
        saved = clean(lastgood.prune(saved, today, cfg["fundamentals"].get("reuse_days", 45)))
        Path(a.fundamentals).write_text("{\n" + ",\n".join(f"{json.dumps(k)}:{json.dumps(v, separators=(',', ':'))}"
                                                          for k, v in sorted(saved.items())) + "\n}\n")
    data = {**data, "generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "demo": a.demo, "risk": cfg["risk"], "markets": markets, "errors": errors}
    pj.write_text(json.dumps(data, separators=(",", ":")))
    if os.environ.get("GITHUB_ACTIONS"):
        # surface a one-line summary per market in the Actions run page (and its API)
        for name, m in markets.items():
            print(f"::notice title={name} scan::{len(m.get('stocks', []))} stocks on the watchlist, "
                  f"{m.get('regime', {}).get('universe', '?')} liquid, data to {m.get('as_of')}")
            cv, rc = m.get("coverage") or {}, [x for x in m.get("record") or [] if "ret" in x]
            print(f"::notice title={name} coverage::{cv.get('priced')} of {cv.get('listed')} listed stocks priced "
                  f"({cv.get('source') or 'directory'}); status counts {(m.get('all') or {}).get('counts')}; "
                  f"track record {len(rc)} trades")
            st = m.get("stocks", [])
            ff = [x.get("ff") or {} for x in st]
            print(f"::notice title={name} fundamentals::{sum(1 for x in ff if x.get('data'))} of {len(st)} "
                  f"have Yahoo fundamentals, {sum(1 for x in ff if x.get('pass'))} pass EPS/sales growth, "
                  f"{sum(1 for x in ff if x.get('accel'))} accelerating, {sum(1 for x in ff if x.get('code33'))} Code 33")
            es = [x.get("eps_state") for x in ff]
            print(f"::notice title={name} profit growth::{es.count('ok')} at 25%+, {es.count('under')} under 25%, "
                  f"{es.count('missing')} numbers missing; {sum(1 for x in ff if x.get('reused'))} use last good figures")
            ck = [x.get("checks") for x in st if x.get("checks")]
            vc = {v: sum(1 for c in ck if c["verdict"] == v) for v in ("Pass", "Mixed", "Fail", "No data")}
            src = "ASX announcements" if name == "ASX" else "SEC filings"
            print(f"::notice title={name} numbers check::{len(ck)} buyable charts checked: {vc['Pass']} pass, "
                  f"{vc['Mixed']} mixed, {vc['Fail']} fail, {vc['No data']} no data. {src} loaded for "
                  f"{sum(1 for x in st if x.get('news'))} of {len(ck)}")
            print(f"::notice title={name} tested edge::{sum(1 for x in ff if x.get('gap'))} with an earnings gap, "
                  f"{sum(1 for x in ff if x.get('edge'))} gap + EPS growth, new buys "
                  f"{'ON' if m.get('regime', {}).get('risk_on') else 'OFF'}")
        for name, e in errors.items():
            print(f"::error title={name} scan failed::{e}")
    build(data, outdir)
    log.info("wrote %s", outdir)


if __name__ == "__main__":
    main()
