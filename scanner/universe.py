"""Build the list of tickers to scan for each market.

ASX: every listed company from the ASX's public company directory (includes
listing date and GICS industry group, which we use for "youth" and group
leadership). Falls back to universes/asx_fallback.txt if the download fails.

US: every company on NYSE, Nasdaq and NYSE American, with the S&P 1500 marked as the core group.
"""
from __future__ import annotations

import io
import logging
import re
from pathlib import Path

import pandas as pd
import requests

log = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parent.parent
UA = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"}

ASX_DIRECTORY_URLS = [
    "https://asx.api.markitdigital.com/asx-research/1.0/companies/directory/file"
    "?access_token=83ff96335c2d45a094df02a206a39ff4",
    "https://www.asx.com.au/asx/research/ASXListedCompanies.csv",
]

WIKI = {
    "S&P 500": "https://en.wikipedia.org/wiki/List_of_S%26P_500_companies",
    "S&P 400": "https://en.wikipedia.org/wiki/List_of_S%26P_400_companies",
    "S&P 600": "https://en.wikipedia.org/wiki/List_of_S%26P_600_companies",
}


def _find_col(df: pd.DataFrame, *needles: str) -> str | None:
    for c in df.columns:
        lc = str(c).lower()
        if all(n in lc for n in needles):
            return c
    return None


def _asx_name(name) -> str:
    """The ASX directory shouts: EMERALD RESOURCES NL -> Emerald Resources NL."""
    small = {"OF", "THE", "AND", "FOR", "IN"}
    keep = lambda w: len(w) <= 3 or w[0].isdigit() or "." in w  # noqa: E731
    words = re.sub(r"\s+(LIMITED|LTD)\.?$", "", str(name).strip(), flags=re.I).split()
    if not words or not str(name).isupper():
        return str(name)
    ordinary = {"NEW", "OIL", "GAS", "BAY", "ONE", "TWO", "RED", "BIG", "AIR", "SEA", "SKY", "TIN", "PTY"}
    return " ".join(w.lower() if w in small and i else w.capitalize() if w in ordinary | small or not keep(w) else w
                    for i, w in enumerate(words))


def asx_universe() -> pd.DataFrame:
    """Columns: symbol (yfinance form, e.g. BHP.AX), code, name, industry, listed (date or NaT)."""
    for url in ASX_DIRECTORY_URLS:
        try:
            r = requests.get(url, headers=UA, timeout=30)
            r.raise_for_status()
            text = r.text
            # the old CSV has two junk lines before the header
            lines = text.splitlines()
            start = next(i for i, l in enumerate(lines[:10]) if "code" in l.lower())
            df = pd.read_csv(io.StringIO("\n".join(lines[start:])))
            code = _find_col(df, "code")
            if code is None:
                continue
            out = pd.DataFrame({
                "code": df[code].astype(str).str.strip().str.upper(),
                "name": df[_find_col(df, "name")] if _find_col(df, "name") else "",
                "industry": df[_find_col(df, "industry")] if _find_col(df, "industry") else "",
            })
            lc = _find_col(df, "listing")
            out["listed"] = pd.to_datetime(df[lc], errors="coerce", dayfirst=True) if lc else pd.NaT
            out = out[out["code"].str.fullmatch(r"[A-Z0-9]{3,6}")]
            out["name"] = out["name"].map(_asx_name)
            out["symbol"] = out["code"] + ".AX"
            if len(out) > 500:
                log.info("ASX directory: %d companies from %s", len(out), url.split("?")[0])
                return out.reset_index(drop=True)
        except Exception as e:  # noqa: BLE001
            log.warning("ASX directory download failed (%s): %s", url.split("?")[0], e)
    codes = [c.strip().upper() for c in (ROOT / "universes" / "asx_fallback.txt").read_text().split() if c.strip()]
    log.warning("Using fallback ASX list (%d names)", len(codes))
    return pd.DataFrame({"code": codes, "name": "", "industry": "", "listed": pd.NaT,
                         "symbol": [c + ".AX" for c in codes]})


WIKI_UA = {"User-Agent": "sepa-scanner/1.0 (personal stock screener; github.com) python-requests"}


NOT_A_COMPANY = (r"\bWarrants?\b|\bRights?\b|\bUnits?\b|\bPreferred\b|\bPreference\b|\bNotes?\b|\bDebentures?\b|\bBonds?\b|"
                 r"\bETNs?\b|\bETFs?\b|Acquisition Corp|Acquisition Co\b|Acquisition Holdings|Blank Check|"
                 r"% Series|Subordinated|Closed[- ]End|\bCertificates?\b")


def _tidy(name: str) -> str:
    n = re.split(r" - |\bClass [A-Z]\b|\bCommon (?:Stock|Shares?)\b|\bOrdinary Shares?\b|\bAmerican Depositary\b", str(name))[0]
    return n.strip(" ,-") or str(name)


def _companies(df: pd.DataFrame) -> pd.DataFrame:
    """Drop warrants, units, preferreds, funds and blank-cheque shells; keep companies, REITs and ADRs."""
    df = df[~df["name"].astype(str).str.contains(NOT_A_COMPANY, case=False, regex=True)].copy()
    df["code"] = df["code"].astype(str).str.strip().str.upper().str.replace("/", ".", regex=False)
    df = df[df["code"].str.fullmatch(r"[A-Z]{1,5}(\.[A-C])?")]
    df["name"] = df["name"].map(_tidy)
    return df.drop_duplicates("code")


def _nasdaq_screener() -> pd.DataFrame:
    """Every stock on NYSE, Nasdaq and NYSE American, with sector and industry (nasdaq.com's own screener)."""
    r = requests.get("https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25&download=true",
                     headers={**UA, "Accept": "application/json, text/plain, */*", "Origin": "https://www.nasdaq.com",
                              "Referer": "https://www.nasdaq.com/"}, timeout=45)
    r.raise_for_status()
    t = pd.DataFrame(r.json()["data"]["rows"])
    ind = t["industry"].where(t["industry"].astype(str).str.len() > 1, t["sector"])
    t = t[~ind.astype(str).str.contains("Blank Checks", case=False)]
    return _companies(pd.DataFrame({"code": t["symbol"], "name": t["name"], "industry": ind.reindex(t.index).fillna("")}))


def _nasdaq_listed() -> pd.DataFrame:
    """The same universe from Nasdaq Trader's symbol directory (no industries)."""
    rows = []
    for url, sym_col in (("https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt", "Symbol"),
                         ("https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt", "ACT Symbol")):
        r = requests.get(url, headers=UA, timeout=45)
        r.raise_for_status()
        t = pd.read_csv(io.StringIO(r.text), sep="|", keep_default_na=False)
        t = t[(t["ETF"] == "N") & (t["Test Issue"] == "N")]
        rows.append(pd.DataFrame({"code": t[sym_col], "name": t["Security Name"], "industry": ""}))
    return _companies(pd.concat(rows))


def _sp1500() -> pd.DataFrame:
    frames = []
    for idx, url in WIKI.items():
        try:
            r = requests.get(url, headers=WIKI_UA, timeout=30)
            if r.status_code != 200:
                r = requests.get(url, headers=UA, timeout=30)
            r.raise_for_status()
            for t in pd.read_html(io.StringIO(r.text)):
                sym = _find_col(t, "symbol") or _find_col(t, "ticker")
                if sym is None or len(t) < 100:
                    continue
                name = _find_col(t, "security") or _find_col(t, "company")
                ind = _find_col(t, "sub-industry") or _find_col(t, "industry") or _find_col(t, "sector")
                frames.append(pd.DataFrame({"code": t[sym].astype(str).str.strip().str.upper(),
                                            "name": t[name] if name else "", "industry": t[ind] if ind else ""}))
                break
        except Exception as e:  # noqa: BLE001
            log.warning("Wikipedia %s failed: %s", idx, e)
    cols = ["code", "name", "industry"]
    return pd.concat(frames).drop_duplicates("code") if frames else pd.DataFrame(columns=cols)


def us_universe() -> pd.DataFrame:
    """Every US-listed company. "core" marks the S&P 1500: market breadth is measured on those, because
    that's the kind of list the market rule was tested on, and thousands of micro caps would skew it."""
    core = _sp1500()
    every, source = None, ""
    for fn in (_nasdaq_screener, _nasdaq_listed):
        try:
            t = fn()
            if len(t) > 3000:
                every, source = t, fn.__name__.strip("_")
                break
            log.warning("%s returned only %d names", fn.__name__, len(t))
        except Exception as e:  # noqa: BLE001
            log.warning("%s failed: %s", fn.__name__, e)
    if every is None:
        if core.empty:
            raise RuntimeError("no US stock list available")
        every, source = core, "S&P 1500 only"
    core["name"] = core["name"].astype(str).str.replace(r"\[.*?\]", "", regex=True).str.strip()
    out = pd.concat([core, every]).drop_duplicates("code")   # S&P names keep their cleaner industry labels
    out["core"] = out["code"].isin(core["code"]) if len(core) > 1000 else True
    out["symbol"] = out["code"].str.replace(".", "-", regex=False)  # BRK.B -> BRK-B
    out["listed"] = pd.NaT
    out.attrs["source"] = source
    log.info("US universe: %d names (%s), %d in the S&P 1500", len(out), source, len(core))
    return out.reset_index(drop=True)


def load_universe(market: str, spec) -> pd.DataFrame:
    if isinstance(spec, list):
        sfx = ".AX" if market == "ASX" else ""
        return pd.DataFrame({"code": spec, "name": "", "industry": "", "listed": pd.NaT,
                             "symbol": [s if s.endswith(sfx) else s + sfx for s in spec]})
    if isinstance(spec, str) and spec != "auto":
        path = ROOT / spec
        return load_universe(market, path.read_text().split())
    return asx_universe() if market == "ASX" else us_universe()
