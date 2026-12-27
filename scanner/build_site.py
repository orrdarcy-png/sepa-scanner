"""Turn the scan results into the hub's files.

    index.html, hub.css, hub.js, journal.js   the page (from scanner/hub/)
    hub/summary.json                          market state + one light row per watchlist stock (loads first)
    hub/all-<MARKET>.json                     one compact row for every listed stock (loads when needed)
    hub/s/<MARKET>-<CODE>.json                full detail for one watchlist stock (loads when opened)
    classic.html                              the previous single-page version"""
from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
HUB = ROOT / "scanner" / "hub"
CLASSIC = ROOT / "scanner" / "classic.html"
PROMPTS = ROOT / "prompts" / "prompts.yaml"
ASSETS = ("hub.css", "hub.js", "journal.js")
HEAD = ('<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        '<style>:root{padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)}'
        '[hidden]{display:none!important}img{max-width:100%}</style></head><body>')
LIGHT = ("code", "symbol", "name", "industry", "status", "setup", "price", "chg1d", "vol_ratio", "pivot", "dist_pivot", "rs",
         "score", "stage", "base_no", "warnings", "ff", "gap", "buy", "breakout", "core", "pinned")


def _dump(o) -> str:
    return json.dumps(o, separators=(",", ":"))


def light(s: dict) -> dict:
    r = {k: s[k] for k in LIGHT if s.get(k) is not None}
    r["trend"] = bool((s.get("tt") or {}).get("pass"))
    if (s.get("tt") or {}).get("pct_below_high") is not None:
        r["hi"] = -s["tt"]["pct_below_high"]
    r["foot"] = (s.get("base") or {}).get("footprint")
    r["spark"] = [x for x in (s.get("chart") or {}).get("c", [])[-60:] if x is not None][::2]
    if s.get("checks"):
        r["checks"] = {k: s["checks"].get(k) for k in ("verdict", "why")}
    r["next"] = (s.get("fund") or {}).get("next_earnings")
    return r


def _classic(data: dict, prompts: dict) -> str:
    """The old page. It wants a price map, which now comes from the every-stock table."""
    mk = {}
    for name, m in data["markets"].items():
        ev = m.get("all")
        px = m.get("px") or {}
        if ev:
            i = {k: ev["cols"].index(k) for k in ("code", "price", "chg", "m50", "vr")}
            px = {r[i["code"]]: [r[i["price"]], r[i["chg"]], r[i["m50"]], r[i["vr"]]] for r in ev["rows"]}
        mk[name] = {**{k: v for k, v in m.items() if k not in ("all", "record", "changes")}, "px": px,
                    "stocks": [s for s in m.get("stocks", []) if s["status"] != "Takeover price"]}
    esc = lambda o: _dump(o).replace("</", "<\\/")  # noqa: E731
    html = CLASSIC.read_text(encoding="utf-8")
    html = html.replace("/*__DATA__*/null", esc({**data, "markets": mk})).replace("/*__PROMPTS__*/{}", esc(prompts))
    return HEAD + html + "</body></html>"


def build(data: dict, out: Path) -> None:
    out = Path(out)
    prompts = yaml.safe_load(PROMPTS.read_text(encoding="utf-8")) if PROMPTS.exists() else {}
    hub = out / "hub"
    shutil.rmtree(hub, ignore_errors=True)
    (hub / "s").mkdir(parents=True)
    summary = {**{k: v for k, v in data.items() if k != "markets"}, "markets": {}}
    for name, m in data["markets"].items():
        summary["markets"][name] = {**{k: v for k, v in m.items() if k not in ("stocks", "all", "px")},
                                    "counts": (m.get("all") or {}).get("counts"),
                                    "stocks": [light(s) for s in m.get("stocks", [])]}
        if m.get("all"):
            (hub / f"all-{name}.json").write_text(_dump(m["all"]))
        for s in m.get("stocks", []):
            (hub / "s" / f"{name}-{s['code']}.json").write_text(_dump(s))
    (hub / "summary.json").write_text(_dump(summary))
    (hub / "prompts.json").write_text(_dump(prompts))
    ver = hashlib.sha1(b"".join((HUB / a).read_bytes() for a in ASSETS)).hexdigest()[:8]
    for a in ASSETS:
        shutil.copy(HUB / a, out / a)
    (out / "index.html").write_text((HUB / "index.html").read_text(encoding="utf-8").replace("__V__", ver), encoding="utf-8")
    (out / "classic.html").write_text(_classic(data, prompts), encoding="utf-8")
