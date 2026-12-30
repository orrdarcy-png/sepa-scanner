"""Last good Yahoo figures, and "numbers missing" v "under 25%". Run: python -m pytest -q"""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from scanner import fundamentals as fu
from scanner import lastgood
from scanner.run import yahoo_gap

CFG = {"min_eps_growth_pct": 25, "min_sales_growth_pct": 20}
GOOD = {"mcap": 5e9, "eps_q_growth": 1.95, "rev_growth": 0.4, "next_earnings": "2027-02-20"}


def flags(f):
    return fu.fundamental_flags(f, CFG)


def series(yoy, value=1.0, from_loss=False):
    return [{"period": "Jun 2026", "value": value, "yoy": yoy, "from_loss": from_loss}]


def test_blank_scan_keeps_the_last_good_figures():
    store = {}
    lastgood.fill(store, {"EMR.AX": dict(GOOD)}, "2026-12-28")
    blank = {"symbol": "EMR.AX", "mcap": None, "eps_yoy": [], "eps_annual_yoy": series(195)}
    assert flags(blank)["eps_state"] == "missing"
    for day in ("2026-12-29", "2026-12-30"):                 # several blank scans: the date doesn't move
        f = dict(blank)
        lastgood.fill(store, {"EMR.AX": f}, day)
        ff = flags(f)
        assert ff["eps"] and ff["pass"] and ff["eps_state"] == "ok"
        assert ff["reused"] == ff["eps_from"] == "2026-12-28"
    f = dict(GOOD, eps_q_growth=0.1)                         # Yahoo is back: today's figure wins
    lastgood.fill(store, {"EMR.AX": f}, "2026-12-31")
    assert flags(f)["eps_state"] == "under" and "reused" not in flags(f)


def test_old_or_superseded_figures_are_not_reused():
    for day, ne in (("2027-02-20", "2027-02-20"), ("2027-02-15", None)):   # results are out; too old
        store = {}
        lastgood.fill(store, {"X": dict(GOOD, next_earnings=ne)}, "2026-12-28", 45)
        f = {"symbol": "X"}
        lastgood.fill(store, {"X": f}, day, 45)
        assert flags(f)["eps_state"] == "missing"
    assert lastgood.prune({"X": {"info": {"d": "2026-01-01"}}}, "2026-12-28") == {}


def test_a_figure_yahoo_leaves_out_of_an_answer_stays_missing():
    store = {}
    lastgood.fill(store, {"X": dict(GOOD)}, "2026-12-28")
    f = {"mcap": 4e9, "eps_q_growth": None, "rev_growth": 0.3}             # it does this after a loss
    lastgood.fill(store, {"X": f}, "2026-12-29")
    assert flags(f)["eps_state"] == "missing" and not flags(f)["eps"]


def test_eps_state_is_exactly_one_reason():
    st = lambda f: (flags(f)["eps_state"], flags(f)["eps"])  # noqa: E731
    assert st({}) == st({"rev_growth": 0.5}) == ("missing", False)
    assert st({"eps_yoy": series(24.9)}) == st({"eps_q_growth": 0.09}) == ("under", False)
    assert st({"eps_yoy": series(25)}) == st({"eps_q_growth": 0.25}) == ("ok", True)
    assert st({"eps_yoy": series(300, 0.4, True)}) == ("ok", True)
    assert st({"eps_yoy": series(50, -0.4, True)}) == ("under", False) and flags({"eps_yoy": series(50, -0.4, True)})["eps_loss"]


def test_blank_batch_is_asked_again(monkeypatch):
    monkeypatch.setattr(fu.time, "sleep", lambda s: None)
    resets, asked = [], []
    monkeypatch.setattr(fu, "_new_yahoo_session", lambda: resets.append(1))

    def info(sym):
        asked.append(sym)
        return dict(GOOD) if len(resets) >= 2 else {"info_error": "401"}
    monkeypatch.setattr(fu, "fetch_info", info)
    res = {f"S{i}": {"symbol": f"S{i}", "eps_yoy": [], "info_error": "401"} for i in range(10)} | {"OK": dict(GOOD)}
    fu.retry_info(res)
    assert all(lastgood.has(f, "info") and "info_error" not in f for f in res.values())
    assert len(asked) == 4 + 10 and "OK" not in asked         # round one gives up after 4 refusals


def test_page_warning_needs_more_than_the_usual_few():
    row = lambda **ff: {"ff": ff}  # noqa: E731
    ok = [row(eps_state="ok")] * 56
    assert yahoo_gap(ok + [row(eps_state="missing")] * 6) is None
    y = yahoo_gap(ok[:2] + [row(eps_state="ok", reused="2026-12-28")] * 50 + [row(eps_state="missing")] * 6)
    assert y == {"stocks": 58, "reused": 50, "missing": 6, "oldest": "2026-12-28"}


@pytest.mark.skipif(not shutil.which("node"), reason="needs Node")
def test_edge_wording_says_one_reason():
    hub = Path(__file__).resolve().parent.parent / "scanner" / "hub"
    gap = {"pct": 6}
    cases = [{"gap": gap, "ff": {"eps_state": "missing"}}, {"gap": gap, "ff": {"eps_state": "under", "eps_g": 9}},
             {"gap": gap, "ff": {"eps_state": "under", "eps_loss": True}}, {"ff": {"eps_state": "missing"}},
             {"ff": {"eps_state": "under", "eps_g": -12}}, {"ff": {"eps_state": "ok", "eps_g": 60}},
             {"gap": gap, "ff": {"eps_state": "ok", "eps_g": 195, "eps_from": "2026-12-28"}}]
    js = (hub / "hub.js").read_text() + "\n" + (hub / "journal.js").read_text() + \
        f"\nconsole.log(JSON.stringify({json.dumps(cases)}.map(edgeText)))"
    stub = ("const el={addEventListener(){}};globalThis.localStorage={getItem(){return null},setItem(){}};"
            "globalThis.document={querySelector(){return el},querySelectorAll(){return []},addEventListener(){}};"
            "globalThis.window=globalThis;globalThis.addEventListener=()=>{};")
    r = subprocess.run(["node", "-e", stub + js], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr[-800:]
    texts = json.loads(r.stdout.strip().splitlines()[-1])
    for c, t in zip(cases, texts):
        assert ("missing" in t) == (c["ff"]["eps_state"] == "missing")
        assert ("under 25%" in t) == (c["ff"]["eps_state"] == "under")
    assert "last good figures" in texts[-1]
