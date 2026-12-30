'use strict';
/* Trading hub. Data: hub/summary.json first, then the every-stock tables and stock details when needed. */
let DATA = null, PROMPTS = null, markets = [], ALL = {}, SHEET = null, REVIEWS = {}, state = {view: "today"};
const $ = s => document.querySelector(s), $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const store = {get(k, d){ try{ const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); }catch(e){ return d; } },
               set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){} }};
let STARS = store.get("stars", null) || {list: [], updated: ""};
const starsNewer = s => !!s && Array.isArray(s.list) && (s.updated || "") > (STARS.updated || "");
const TZ = {ASX: ["Australia/Sydney", 16*60+50], US: ["America/New_York", 16*60+45]};
const MARK = 55;

/* ---------- formats ---------- */
function fmtPx(x, cur){ if(x == null) return "n/a"; const d = Math.abs(x) < 2 ? 3 : 2; return (cur||"") + Number(x).toLocaleString("en-AU",{minimumFractionDigits:d,maximumFractionDigits:d}); }
function fmtBig(x){ if(x == null) return "n/a"; const a = Math.abs(x); return a>=1e12?(x/1e12).toFixed(2)+"T":a>=1e9?(x/1e9).toFixed(1)+"B":a>=1e6?(x/1e6).toFixed(0)+"M":Math.round(x).toLocaleString("en-AU"); }
function pct(x, plus = true){ if(x == null) return "n/a"; const v = Math.abs(x) < .05 ? 0 : Number(x), a = Math.abs(v); return (v<0?"−":plus&&v>0?"+":"") + a.toFixed(a<10?1:0) + "%"; }
const cls = x => x == null ? "" : x >= 0 ? "pos" : "neg";
const day = d => d ? new Date(d+"T00:00:00").toLocaleDateString("en-AU",{weekday:"short",day:"numeric",month:"short"}) : "";
const plural = (n, w) => `${n.toLocaleString("en-AU")} ${w}${n===1?"":"s"}`;
const risk = () => { const R = DATA?.risk || {}; return {acct: store.get("acct", R.default_account||10000), rp: store.get("riskpct", R.default_risk_pct||1.25), sp: store.get("stoppct", R.default_stop_pct||7)}; };

/* ---------- loading ---------- */
const getJSON = (u, bust = true) => fetch(u + (bust ? "?t=" + encodeURIComponent(DATA?.generated || Math.floor(Date.now()/6e4)) : "")).then(r => { if(!r.ok) throw new Error(r.status); return r.json(); });
function loadAll(m){
  if(ALL[m]) return ALL[m].p;
  const o = ALL[m] = {};
  o.p = getJSON(`hub/all-${m}.json`).then(d => { o.d = d; o.i = Object.fromEntries(d.cols.map((c, i) => [c, i]));
    o.rows = d.rows.map(r => { const x = {m}; d.cols.forEach((c, i) => x[c] = r[i]); x.sector = d.sectors[x.sector] || ""; return x; });
    o.by = new Map(o.rows.map(r => [r.code, r]));
    DATA.markets[m].px = Object.fromEntries(o.rows.map(r => [r.code, [r.price, r.chg, r.m50, r.vr]]));   /* prices for the journal */
    return o; }).catch(e => { delete ALL[m]; throw e; });
  return o.p;
}
const listed = (m, code) => DATA.markets[m]?.stocks.find(s => s.code === code) || null;
const rowOf = (m, code) => ALL[m]?.by?.get(code) || null;
function reviewFor(M, s){ return REVIEWS[M.name+":"+s.code] || null; }
const daysOld = d => d ? Math.round((Date.now()-Date.parse(d))/864e5) : null;
function loadReviews(){
  const h = location.hostname, seg = location.pathname.split("/").filter(Boolean); if(!h.endsWith(".github.io")) return;
  fetch(`https://raw.githubusercontent.com/${h.split(".")[0]}/${seg[0]||h}/data/reviews.json?t=${Math.floor(Date.now()/3e5)}`).then(r => r.ok ? r.json() : null)
    .then(j => { if(j?.reviews){ REVIEWS = j.reviews; refresh(); } }).catch(() => {});
}

/* ---------- is the data current? the same clock as scanner/gate.py ---------- */
function lastSession(m){
  const [tz, ready] = TZ[m], p = Object.fromEntries(new Intl.DateTimeFormat("en-CA",{timeZone:tz,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(new Date()).map(x => [x.type, x.value]));
  const d = new Date(Date.UTC(+p.year, +p.month-1, +p.day)); if(+p.hour*60 + +p.minute < ready) d.setUTCDate(d.getUTCDate()-1);
  while(d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate()-1);
  return d.toISOString().slice(0,10);
}
function freshness(m){
  const want = lastSession(m), as = DATA.markets[m].as_of, a = (DATA.attempts||{})[m];
  if(as >= want) return {ok: true, t: "Up to date"};
  if(a && a.session >= want && !(DATA.errors||{})[m]) return {ok: true, t: `No trading on ${day(want)}, or prices weren't in at the last check`};
  return {ok: false, t: `Waiting for ${day(want)}`};
}
function renderFresh(){
  $("#fresh").innerHTML = markets.map(m => { const f = freshness(m); return `<span class="${f.ok?"":"late"}" title="${esc(f.t)}">${m} <b>${esc(day(DATA.markets[m].as_of))}</b>${f.ok?"":" (new scan due)"}</span>`; }).join("");
  const e = Object.entries(DATA.errors||{}); $("#errs").hidden = !e.length;
  $("#errs").innerHTML = e.map(([m, x]) => `The last ${esc(m)} scan failed, so you're seeing ${esc(day(DATA.markets[m]?.as_of))} results. It tries again by itself. ${esc(x)}`).join("<br>");
}

/* ---------- the five tests ---------- */
const group = M => M.breadth_group==="S&P 1500" ? "S&P 1500 stocks" : M.breadth_group || "stocks";
const TESTS = [["Market","Is the market rule on?"],["Trend","Does it pass the trend rules?"],["Chart","Is it at a buy point now?"],["Edge","Earnings gap and profit growth?"],["Numbers","Do the accounts hold up?"]];
function gate(M, s){   /* a recent Claude review overrides the automatic numbers check */
  const r = reviewFor(M, s), age = r ? daysOld(r.date) : null, c = s.checks;
  if(r && age <= 14) return {ok: r.verdict === "SEPA candidate", t: r.verdict === "SEPA candidate" ? "Cleared by a Claude review" : `Claude review: ${r.verdict}`};
  if(!c) return {ok: false, t: s.buy ? "Not checked yet" : "Only checked at a buy point"};
  return {ok: c.verdict === "Pass", t: c.verdict === "No data" ? "Yahoo has no figures for it" : c.why};
}
/* Exactly one of: "ok", "under" (profit growth is under 25%) or "missing" (Yahoo sent no figure). */
function epsState(s){ const f = s.ff || {}; return f.eps_state || (f.eps ? "ok" : f.data ? "under" : "missing"); }   /* scans before 30 Dec 2026 have no eps_state */
function edgeText(s){
  const f = s.ff || {}, st = epsState(s), g = f.eps_g != null ? pct(f.eps_g) : "";
  const profit = st === "missing" ? "numbers missing: Yahoo sent no profit growth figure" : st === "ok" ? (g ? `profit up ${pct(f.eps_g, false)}` : "profit growth passes")
    : f.eps_loss ? "profit growth is under 25%: it's making a loss" : `profit growth is under 25%${g ? `: it's ${g}` : ""}`;
  return `${s.gap ? `Jumped ${s.gap.pct}% on earnings-size volume` : "No earnings gap"}${s.gap && st !== "ok" ? ", but " : ", "}${profit}${f.eps_from ? ` (last good figures, ${fmtDate(f.eps_from)})` : ""}`;
}
/* One test short because Yahoo's numbers are missing, not because the company failed. */
const edgeUnknown = s => !!s.gap && epsState(s) === "missing";
function yahooNote(M){
  const y = M.yahoo_gap; if(!y) return "";
  return `<p class="note"><b>${M.name}: Yahoo left out profit or sales growth for ${y.reused+y.missing} of ${plural(y.stocks,"stock")} on the watchlist.</b> ${[y.reused?`${y.reused} ${y.reused===1?"is":"are"} using the last good figures, from ${fmtDate(y.oldest)} or later.`:"", y.missing?`${y.missing} ${y.missing===1?"has":"have"} none to fall back on, so ${y.missing===1?"it says":"they say"} "numbers missing" and can't reach "to act on".`:""].filter(Boolean).join(" ")}</p>`;
}
function five(M, s){
  const R = M.regime, f = s.ff || {}, g = gate(M, s), b = M.breadth.pct_above_50;
  return [
    {ok: !!R.risk_on, t: `${b}% of ${group(M)} are above their 50-day average (needs ${MARK}%)${M.index_state.above200?"":", and the index is below its 200-day"}`},
    {ok: !!s.trend, t: s.trend ? `Passes every trend rule. RS ${s.rs}` : "Strong run-up, but doesn't meet every trend rule"},
    {ok: !!s.buy, t: s.buy ? `${s.status}, ${s.dist_pivot>=0?pct(s.dist_pivot,false)+" above":pct(-s.dist_pivot,false)+" under"} the trigger` : ({"Takeover price":"Looks held at a takeover price","Extended":"Too far past its buy point","Setting up":"Still building a base"}[s.status] || "No base to buy from yet")},
    {ok: !!f.edge, t: edgeText(s)},
    {ok: g.ok, t: g.t}];
}
const score5 = t => t.filter(x => x.ok).length;
const pips = t => `<span class="five" role="img" aria-label="Passes ${score5(t)} of 5 tests" title="${TESTS.map((n, i) => n[0]+": "+(t[i].ok?"yes":"no")).join(", ")}">${t.map(x => `<i class="${x.ok?"y":""}"></i>`).join("")}</span>`;
const testList = t => `<ul class="tests">${t.map((x, i) => `<li><span class="${x.ok?"y":"n"}" aria-label="${x.ok?"Yes":"No"}">${x.ok?"✓":"✗"}</span><b>${TESTS[i][0]}</b><span>${esc(x.t)}</span></li>`).join("")}</ul>`;

/* ---------- order ---------- */
const plan = (M, s, entry) => {
  const {acct, rp, sp} = risk(), fx = M.fx?.aud_per || 1, now = s.status === "Breaking out", e = entry || (s.buy ? (now ? s.price : s.buy.trigger) : s.pivot || s.price), stop = e*(1-sp/100);
  let sh = Math.floor(acct*rp/100/fx/((e-stop)||1)); const capped = sh*e*fx > acct*.5; if(capped) sh = Math.floor(acct*.5/(e*fx));
  const v = sh*e, bb = brokerage(M.name, v), fees = sh ? 2*bb*fx + buyFxAuto(M.name, v, bb, fx) + sellFxAuto(M.name, v, bb, fx) : 0;
  return {now, e, stop, sh, v, val: v*fx, lose: sh*(e-stop)*fx, fees, feePct: v ? fees/(v*fx)*100 : 0, capped, fx, acct, rp, sp};
};
function orderText(M, s, k){
  const c = M.currency, b = s.buy;
  return (k.now ? `BUY ${k.sh} ${s.code} (${M.name}), limit ${fmtPx(k.e,c)}. Skip it if it opens above ${fmtPx(b.max,c)}.`
    : `BUY ${k.sh} ${s.code} (${M.name}), stop-limit: trigger ${fmtPx(b.trigger,c)}, limit ${fmtPx(b.max,c)}.`) + ` Then SELL STOP ${k.sh} at ${fmtPx(k.stop,c)}, good till cancelled.`;
}
function ticket(M, s){
  const k = plan(M, s), c = M.currency, b = s.buy, n = [];
  if(heldOf(M.name, s.code).length) n.push("You already hold this.");
  if(s.breakout && !s.breakout.strong_volume) n.push("Breakout volume was light.");
  (s.warnings||[]).forEach(w => { if(w.startsWith("Reports earnings")) n.push(w.split(":")[0]+": wait, or go small."); else if(w.startsWith("Yahoo left out")) n.push(w+"."); else if(w.startsWith("Late-stage")) n.push("Late in its run: treat it as a trade."); });
  if(s.core === false) n.push("Outside the S&P 1500, so outside the group the edge was tested on.");
  if(!k.sh) n.push("One share costs more than your risk limit allows."); else if(k.feePct > 1.5) n.push(`Fees take ${k.feePct.toFixed(1)}% of a position this small.`);
  const d = (t, v) => `<div><dt>${t}</dt><dd>${v}</dd></div>`;
  return `<article class="ticket"><div class="t1"><div style="min-width:0"><span class="code">${esc(s.code)}</span> <span class="muted">${M.name}</span><div class="sm muted">${esc(s.name)}</div></div>${pips(five(M, s))}</div>
    <dl>${k.now ? d("Buy, limit price", fmtPx(k.e,c)) + d("Skip if it opens above", fmtPx(b.max,c)) : d("Buy if it reaches", fmtPx(b.trigger,c)) + d("Pay no more than", fmtPx(b.max,c))}
      ${d("Shares", k.sh.toLocaleString("en-AU"))}${d("Sell stop, good till cancelled", fmtPx(k.stop,c))}${d("Costs about", money(k.val))}${d("Lose if stopped", money(k.lose+k.fees))}</dl>
    ${n.length ? `<p class="note">${n.map(esc).join(" ")}</p>` : ""}
    <div class="acts"><button class="btn primary" type="button" data-open="${M.name}:${esc(s.code)}">Review</button><button class="btn" type="button" data-copy="${esc(orderText(M,s,k))}">Copy order</button><button class="btn" type="button" data-log="${M.name}:${esc(s.code)}">Log this trade</button></div></article>`;
}

/* ---------- pictures ---------- */
const path = (v, X, Y) => { let d = ""; v.forEach((y, i) => { if(y != null) d += (d?"L":"M")+X(i).toFixed(1)+" "+Y(y).toFixed(1); }); return d; };
function tide(M){
  const v = M.breadth.hist_pct50, W = 520, H = 112, R = 0, n = v.length, X = i => i*(W-R)/(n-1), Y = p => 4+(90-Math.max(10,Math.min(90,p)))/80*(H-8), last = v[n-1], id = "t"+M.name;
  const area = path(v, X, Y)+`L${X(n-1)} ${H}L0 ${H}Z`, my = Y(MARK);
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${M.name}: share of stocks above their 50-day average over 60 sessions, now ${last}%. Buying needs ${MARK}%.">
    <clipPath id="${id}"><rect x="0" y="0" width="${W}" height="${my}"/></clipPath>
    <path d="${area}" fill="var(--water-soft)"/><path d="${area}" fill="var(--water)" clip-path="url(#${id})"/>
    <path d="${path(v, X, Y)}" fill="none" stroke="var(--water)" stroke-width="2" vector-effect="non-scaling-stroke"/>
    <line x1="0" x2="${W}" y1="${my}" y2="${my}" stroke="var(--ink)" stroke-width="1.5" stroke-dasharray="5 4" vector-effect="non-scaling-stroke"/></svg>`;
}
function spark(s){
  const c = s.spark || []; if(c.length < 3) return ""; const lo = Math.min(...c, s.pivot||1e9), hi = Math.max(...c, s.pivot||0), Y = v => 28-(v-lo)/((hi-lo)||1)*26, X = i => i*96/(c.length-1);
  return `<svg viewBox="0 0 96 30" aria-hidden="true">${s.pivot?`<line x1="0" x2="96" y1="${Y(s.pivot)}" y2="${Y(s.pivot)}" stroke="var(--muted)" stroke-dasharray="2 3"/>`:""}<path d="${path(c, X, Y)}" fill="none" stroke="var(--ink)" stroke-width="1.6"/></svg>`;
}
function candles(s){
  const ch = s.chart, n = ch.c.length, W = 700, H = 400, top = 12, pH = 280, vT = 306, vH = 66, R = 74;
  const all = [...ch.h, ...ch.l, ...ch.m50, ...ch.m200].filter(v => v != null); if(s.pivot) all.push(s.pivot);
  let lo = Math.min(...all), hi = Math.max(...all); const pd = (hi-lo)*.04; lo -= pd; hi += pd;
  const w = (W-R)/n, X = i => i*w+w/2, Y = v => top+(hi-v)/(hi-lo)*pH, vm = Math.max(...ch.v)||1; let o = "";
  for(let k = 0; k <= 4; k++){ const v = lo+(hi-lo)*k/4, y = Y(v); o += `<line x1="0" x2="${W-R}" y1="${y}" y2="${y}" stroke="var(--line)"/>`; if(!s.pivot || Math.abs(y-Y(s.pivot)) > 16) o += `<text x="${W-R+6}" y="${y+5}">${fmtPx(v,"")}</text>`; }
  const bi = s.base ? s.base.start_i-ch.offset : -1; if(bi >= 0 && bi < n) o += `<rect x="${X(bi)}" y="${top}" width="${(n-bi)*w-w/2}" height="${pH}" fill="var(--water-soft)" opacity=".5"/>`;
  for(let i = 0; i < n; i++){ if(ch.c[i] == null) continue; const up = ch.c[i] >= ch.o[i], c = up?"var(--up)":"var(--down)", a = Y(Math.max(ch.o[i],ch.c[i])), b = Y(Math.min(ch.o[i],ch.c[i])), vh = ch.v[i]/vm*vH;
    o += `<line x1="${X(i)}" x2="${X(i)}" y1="${Y(ch.h[i])}" y2="${Y(ch.l[i])}" stroke="${c}"/><rect x="${X(i)-w*.33}" y="${a}" width="${w*.66}" height="${Math.max(1,b-a)}" fill="${c}"/><rect x="${X(i)-w*.36}" y="${vT+vH-vh}" width="${w*.72}" height="${vh}" fill="${c}" opacity=".45"/>`; }
  o += [["m200","--ma200"],["m150","--ma150"],["m50","--ma50"]].map(([k,c]) => `<path d="${path(ch[k],X,Y)}" fill="none" stroke="var(${c})" stroke-width="2"/>`).join("");
  if(s.pivot){ const y = Y(s.pivot); o += `<line x1="0" x2="${W-R}" y1="${y}" y2="${y}" stroke="var(--ink)" stroke-width="1.5" stroke-dasharray="6 4"/><text x="${W-R+6}" y="${y+5}" style="fill:var(--ink);font-weight:700">${fmtPx(s.pivot,"")}</text>`; }
  o += `<text x="0" y="${H-4}">${esc(day(s.dates?.[0]))}</text><text x="${W-R}" y="${H-4}" text-anchor="end">${esc(day(s.dates?.at(-1)))}</text>`;
  return `<svg viewBox="0 0 ${W} ${H}" class="cchart" role="img" aria-label="Six months of daily prices with volume, averages and the buy trigger">${o}</svg><div class="legend"><span><i style="background:var(--ma50)"></i>50-day</span><span><i style="background:var(--ma150)"></i>150-day</span><span><i style="background:var(--ma200)"></i>200-day</span><span><i style="background:var(--water-soft);height:10px"></i>Base</span><span>Dashed line: buy trigger</span></div>`;
}

/* ---------- stock rows ---------- */
const KCLS = {"Breaking out":"k0","Buy-ready":"k1","Setting up":"k2","Extended":"k4","Takeover price":"k5"};
const RULES = ["below its long-term averages","150-day average under the 200-day","200-day average not rising","50-day average under the long-term ones","below its 50-day average","too close to its 52-week low","over 25% off its high","relative strength under 70"];
const misses = r => RULES.filter((_, i) => !(r.flags>>i&1) && !(r.na>>i&1));
function whyNot(r){
  const st = ALL[r.m].d.status[r.status], c = DATA.markets[r.m].currency;
  if(st === "Too thin") return r.price < (r.m==="US"?5:.2) ? `Price is under the ${r.m==="US"?"US$5":"20c"} minimum` : `Trades ${c}${r.turn<1?r.turn.toFixed(2):Math.round(r.turn)}M a day, needs ${r.m==="US"?10:1}M`;
  if(st === "New listing") return "Under 60 days of trading";
  if(st === "Fails trend"){ const x = misses(r); return x.length ? `${x[0][0].toUpperCase()+x[0].slice(1)}${x.length>1?`, and ${plural(x.length-1,"more rule")}`:""}` : "Doesn't meet every trend rule"; }
  return "";
}
function row(m, code, extra){
  const M = DATA.markets[m], s = listed(m, code), r = rowOf(m, code); if(!s && !r) return "";
  const st = s ? s.status : ALL[m].d.status[r.status], px = s ? s.price : r.price, chg = s ? s.chg1d : r.chg, rs = s ? s.rs : r.rs, held = heldOf(m, code).length;
  const sub = extra || (s ? (s.buy ? `${Math.abs(s.dist_pivot)<.05?"Right at":s.dist_pivot>=0?pct(s.dist_pivot,false)+" past":pct(-s.dist_pivot,false)+" under"} ${fmtPx(s.pivot,"")}` : s.pivot && st==="Setting up" ? `Trigger ${fmtPx(s.pivot,"")}` : s.foot ? `Base ${s.foot}` : "") : whyNot(r));
  return `<button class="r" type="button" data-open="${m}:${esc(code)}"><span class="id"><span class="code">${esc(code)}</span> <span class="muted sm">${m}${held?", held":""}</span><span class="nm">${esc((s||r).name||"")}</span></span>
    <span class="st"><span class="tag ${KCLS[st]||""}">${esc(st)}</span><span class="why">${esc(sub)}</span></span><span class="sp">${s?spark(s):""}</span>
    <span class="px">${fmtPx(px,"")}<small class="${cls(chg)}">${pct(chg)}</small></span><span class="rs">${rs??"–"}<small>RS</small></span><span class="hi">${(r||s)?.hi!=null?pct((r||s).hi):"–"}<small>off high</small></span><span class="fv">${s?pips(five(M,s)):""}</span></button>`;
}

/* ---------- today ---------- */
function renderToday(){
  const Ms = markets.map(m => DATA.markets[m]), all = Ms.flatMap(M => M.stocks.map(s => ({M, s, t: five(M, s)})));
  const go = all.filter(x => score5(x.t) === 5), on = Ms.filter(M => M.regime.risk_on).map(M => M.name), off = Ms.filter(M => !M.regime.risk_on).map(M => M.name);
  const near = all.filter(x => score5(x.t) === 4 && x.s.buy && (x.s.ff?.edge || edgeUnknown(x.s))).slice(0, 10);
  const held = liveTrades().filter(isOpen).map(t => ({t, m: tm(t)})).flatMap(({t, m}) => alertsFor(t, m).filter(a => a.lvl==="bad"||a.lvl==="good").slice(0,1).map(a => ({t, a})));
  const call = go.length ? `${plural(go.length,"stock")} to act on` : on.length ? "Nothing clears every test today" : "No new buys today";
  const sub = go.length ? `${go.length===1?"It passes":"They pass"} all five tests. Review ${go.length===1?"it":"each one"} before you order.` : on.length ? `Buying is allowed on the ${on.join(" and the ")}, but no stock passes all five tests.${off.length?` It's switched off for the ${off.join(" and ")}.`:""}` : "The market rule is off everywhere. In your backtest, waiting beat buying smaller.";
  const starred = STARS.list.map(x => x.split(":")).filter(([m, c]) => DATA.markets[m]);
  const codes = (m, a) => a.length ? `<div class="codes">${a.slice(0,14).map(c => `<button type="button" data-open="${m}:${esc(c)}">${esc(c)}</button>`).join("")}${a.length>14?`<span class="muted sm" style="align-self:center">and ${a.length-14} more</span>`:""}</div>` : `<p class="muted sm">None</p>`;
  $("#today").innerHTML = `
    <section><h2 class="call">${call}</h2><p>${sub}</p>${Ms.map(yahooNote).join("")}</section>
    ${held.length?`<section><h2 style="margin-bottom:10px">Your positions need a decision</h2><ul class="alerts">${held.map(({t,a}) => `<li><button class="${a.lvl}" type="button" data-pos="${t.market}"><b>${esc(t.code)}</b><span>${esc(a.txt)}</span></button></li>`).join("")}</ul></section>`:""}
    ${go.length?`<section class="tickets">${go.map(x => ticket(x.M, x.s)).join("")}</section>`:""}
    <section class="tides" aria-label="Market rule">${Ms.map(M => { const b = M.breadth, r = M.regime.risk_on; return `<div class="tide"><div class="t1"><h2>${M.name}</h2><span class="state ${r?"on":"off"}">Buying is ${r?"on":"off"}</span></div>${tide(M)}
      <p><b style="color:var(--ink)">${b.pct_above_50}%</b> of ${esc(group(M))} are above their 50-day average. The dashed line is the ${MARK}% needed. Index ${M.index_state.above200?"above":"below"} its 200-day, ${pct(M.index_state.from_high,false)} from its high.</p></div>`; }).join("")}</section>
    ${near.length?`<section><div class="head"><h2>One test short</h2><span class="muted sm">At a buy point, with four of the five tests passed</span></div><div class="list">${near.map(x => { const i = x.t.findIndex(y => !y.ok); return row(x.M.name, x.s.code, i===0?"Waiting for the market rule":`${TESTS[i][0]}: ${x.t[i].t}`); }).join("")}</div></section>`:""}
    <section><div class="head"><h2>My stocks</h2><span class="muted sm">${starred.length?plural(starred.length,"stock"):""}</span></div>${starred.length?`<div class="list" id="mine">${starred.map(([m,c]) => row(m,c)).join("")||'<p class="empty">Loading prices…</p>'}</div>`:`<div class="list"><p class="empty">Tap the star on any stock to keep it here, whatever its status.</p></div>`}</section>
    ${!Ms.some(M => M.changes)?`<section><h2 style="margin-bottom:6px">What changed</h2><p class="muted">New breakouts and stocks that dropped off appear here after the next scan.</p></section>`:Ms.map(M => { const c = M.changes; return `<section><div class="head"><h2>What changed on the ${M.name}</h2><span class="muted sm">${c?`since ${day(c.since)}`:""}</span></div>${c?`<div class="moves"><div><h3>Broke out</h3>${codes(M.name,c.broke_out)}</div><div><h3>Reached a buy point</h3>${codes(M.name,c.ready)}</div><div><h3>Joined the watchlist</h3>${codes(M.name,c.added)}</div><div><h3>Dropped off</h3>${codes(M.name,c.dropped.map(d=>d.code))}</div></div>`:`<p class="muted">The first comparison appears after the next session's scan.</p>`}</section>`; }).join("")}
    <p class="sm muted">Prices are from Yahoo Finance at the last close and can be wrong. This applies your rules to data. It isn't financial advice, so check the chart and the latest announcement before you order.</p>`;
}

/* ---------- screener ---------- */
const PRESETS = [
  ["ready","At a buy point",r => r.status<=1,"tests"],["edge","Tested edge",r => r.edge===1,"tests"],["setup","Setting up",r => r.status===2,"rs"],
  ["gap","Earnings-style gaps",r => r.gap!=null&&r.gapd<=10&&r.status!==7,"gapd"],["high","New 52-week highs",r => r.hi>=-.3&&r.status<7,"rs"],
  ["mom","12-month leaders",r => r.r12!=null&&r.status<7&&r.status!==5,"r12"],["vol","Volume surges",r => r.vr>=2&&r.chg>0&&r.status!==7,"vr"],
  ["trend","Passes the trend rules",r => r.status<=4,"rs"],["all","Every stock",() => true,"turn"]];
const HINT = {ready:"Broke out in the last three sessions, or within 5% of the trigger.",edge:"Earnings gap plus profit growth: the two stock filters that made the US backtest work.",setup:"A base is forming. Not buyable yet.",
  gap:"Opened 4% or more higher on at least twice normal volume in the last 10 sessions.",high:"Closed at, or a whisker from, its highest price in a year.",mom:"Biggest gains over 12 months among stocks that trade enough.",
  vol:"Up on the day with at least twice its normal volume.",trend:"Meets all eight Minervini trend rules.",all:"Everything listed that has traded this week, biggest turnover first."};
const SORTS = [["tests","Tests passed"],["rs","Relative strength"],["chg","Day's move"],["r1","1-month return"],["r3","3-month return"],["r12","12-month return"],["hi","Closest to high"],["vr","Volume vs normal"],["gapd","Newest gap"],["turn","Turnover"],["code","Code"]];
const F0 = {rs:"",turn:"",max:"",sector:"",core:false,lim:60};
const S = {mkt: store.get("hubmkt","Both"), preset: "ready", q: "", sort: "tests", open: false, f: {...F0}};
const audOf = r => r.price*(DATA.markets[r.m].fx?.aud_per||1);
const testsOf = r => { const s = listed(r.m, r.code); return s ? score5(five(DATA.markets[r.m], s)) : 0; };
function screenRows(){
  const ms = S.mkt==="Both" ? markets : [S.mkt], q = S.q.trim().toLowerCase(), P = PRESETS.find(p => p[0]===S.preset), f = S.f;
  let a = ms.flatMap(m => ALL[m]?.rows || []);
  if(q) a = a.filter(r => r.code.toLowerCase().startsWith(q) || r.name.toLowerCase().includes(q) || r.sector.toLowerCase().includes(q));   /* a search looks through everything */
  else a = a.filter(P[2]);
  if(f.rs) a = a.filter(r => r.rs >= +f.rs); if(f.turn) a = a.filter(r => r.turn >= +f.turn); if(f.max) a = a.filter(r => audOf(r) <= +f.max);
  if(f.sector) a = a.filter(r => r.sector===f.sector); if(f.core) a = a.filter(r => r.m!=="US" || r.core);
  const k = S.sort, key = k==="tests" ? new Map(a.map(r => [r, testsOf(r)*1000+(r.rs||0)])) : null, asc = k==="gapd"||k==="code";
  a.sort((x, y) => { if(q){ const e = (y.code.toLowerCase()===q)-(x.code.toLowerCase()===q); if(e) return e; } if(key) return key.get(y)-key.get(x); if(k==="code") return x.code.localeCompare(y.code);
    if(k==="turn") return y.turn*(DATA.markets[y.m].fx?.aud_per||1)-x.turn*(DATA.markets[x.m].fx?.aud_per||1); const u = x[k], v = y[k]; return u==null ? (v==null?0:1) : v==null ? -1 : asc ? u-v : v-u; });
  return a;
}
const metric = r => ({chg:`Day ${pct(r.chg)}`,r1:`1 month ${pct(r.r1)}`,r3:`3 months ${pct(r.r3)}`,r12:`12 months ${pct(r.r12)}`,vr:`${r.vr}× normal volume`,gapd:r.gap!=null?`Gapped ${pct(r.gap)} ${r.gapd===0?"today":plural(r.gapd,"session")+" ago"}`:"",turn:""}[S.sort]||"");
function renderScreener(){
  if(!$("#q")){
    $("#screener").innerHTML = `<section class="controls"><div class="line"><div class="seg" id="smkt" role="group" aria-label="Market">${["Both",...markets].map(m => `<button type="button" data-m="${m}">${m}</button>`).join("")}</div><input id="q" class="field" type="search" placeholder="Search any code or company" aria-label="Search any code or company" autocomplete="off" autocapitalize="none"></div>
      <div class="presets" id="presets" role="group" aria-label="Screen">${PRESETS.map(p => `<button type="button" data-p="${p[0]}">${p[1]}</button>`).join("")}</div>
      <div class="line"><label class="sm muted" for="sort">Sort by</label><select id="sort" class="field">${SORTS.map(s => `<option value="${s[0]}">${s[1]}</option>`).join("")}</select><button class="btn" type="button" id="fopen" aria-expanded="false">Filters</button><button class="btn" type="button" id="tv">Copy for TradingView</button></div>
      <div class="filters" id="filters" hidden><label>Relative strength at least<input class="field" data-f="rs" type="number" inputmode="numeric" min="1" max="99"></label><label>Turnover a day at least, millions<input class="field" data-f="turn" type="number" inputmode="decimal" min="0"></label><label>Share price under, A$<input class="field" data-f="max" type="number" inputmode="decimal" min="0"></label><label>Industry<select class="field" data-f="sector"></select></label><label style="grid-template-columns:auto 1fr;align-items:center;gap:10px"><input type="checkbox" data-f="core" style="width:22px;height:22px">US: S&amp;P 1500 only</label><button class="btn" type="button" id="fclear">Clear filters</button></div></section>
      <section><p class="sm muted" id="count" style="margin-bottom:10px" aria-live="polite"></p><div class="list" id="rows"></div></section>`;
    $("#smkt").onclick = e => { const m = e.target.dataset.m; if(m){ S.mkt = m; store.set("hubmkt",m); S.f.sector=""; S.f.lim=60; drawScreen(true); } };
    $("#presets").onclick = e => { const p = e.target.dataset.p; if(!p) return; S.preset = p; S.sort = PRESETS.find(x => x[0]===p)[3]; S.q = $("#q").value = ""; S.f.lim = 60; drawScreen(); };
    let deb; $("#q").oninput = e => { clearTimeout(deb); deb = setTimeout(() => { S.q = e.target.value; S.f.lim = 60; drawScreen(); }, 120); };
    $("#sort").onchange = e => { S.sort = e.target.value; drawScreen(); };
    $("#fopen").onclick = () => { S.open = !S.open; $("#filters").hidden = !S.open; $("#fopen").setAttribute("aria-expanded", S.open); };
    $$("[data-f]", $("#filters")).forEach(i => i.oninput = () => { S.f[i.dataset.f] = i.type==="checkbox" ? i.checked : i.value; S.f.lim = 60; drawScreen(); });
    $("#fclear").onclick = () => { S.f = {...F0}; $$("[data-f]", $("#filters")).forEach(i => { if(i.type==="checkbox") i.checked = false; else i.value = ""; }); drawScreen(); };
    $("#tv").onclick = e => copyText(e.currentTarget, screenRows().slice(0,1000).map(r => (r.m==="ASX"?"ASX:":"")+r.code.replace("-",".")).join(","));
  }
  $("#count").textContent = "Loading every stock…";
  Promise.all(markets.map(loadAll)).then(() => drawScreen(true)).catch(() => { $("#count").textContent = "The stock table didn't load. Check your connection and reload the page."; });
}
function drawScreen(sectors){
  if(markets.some(m => !ALL[m]?.rows)) return;
  if(sectors){ const x = [...new Set((S.mkt==="Both"?markets:[S.mkt]).flatMap(m => ALL[m].rows.filter(r => r.status<7).map(r => r.sector)))].filter(Boolean).sort(); $("#filters select").innerHTML = `<option value="">All</option>`+x.map(v => `<option${v===S.f.sector?" selected":""}>${esc(v)}</option>`).join(""); }
  $$("#smkt button").forEach(b => b.setAttribute("aria-pressed", b.dataset.m===S.mkt)); $$("#presets button").forEach(b => b.setAttribute("aria-pressed", !S.q && b.dataset.p===S.preset)); $("#sort").value = S.sort;
  const a = screenRows(), tot = (S.mkt==="Both"?markets:[S.mkt]).reduce((n, m) => n+ALL[m].rows.length, 0), nf = ["rs","turn","max","sector","core"].filter(k => S.f[k]).length;
  $("#fopen").textContent = nf ? `Filters (${nf})` : "Filters";
  $("#count").textContent = `${a.length.toLocaleString("en-AU")} of ${tot.toLocaleString("en-AU")} stocks. ${S.q ? "Searching every stock." : HINT[S.preset]}`;
  $("#rows").innerHTML = a.slice(0, S.f.lim).map(r => row(r.m, r.code, metric(r))).join("") + (a.length>S.f.lim ? `<div class="more"><button class="btn" type="button" id="more">Show more</button></div>` : "") || `<p class="empty">No stocks match. Try another screen${nf?" or clear the filters":""}.</p>`;
  if($("#more")) $("#more").onclick = () => { S.f.lim += 100; drawScreen(); };
}

/* ---------- record ---------- */
const recMkt = () => store.get("recmkt","Both");
function recStats(a){
  const n = a.length; if(!n) return null; const w = a.filter(x => x.ret>0), l = a.filter(x => x.ret<=0), sum = (z, k) => z.reduce((s, x) => s+x[k], 0), gl = -sum(l,"ret");
  return {n, win: w.length/n*100, avg: sum(a,"ret")/n, ix: a.reduce((s, x) => s+(x.ix||0), 0)/n, pf: gl ? sum(w,"ret")/gl : null};
}
function renderRecord(){
  const mk = recMkt(), all = markets.filter(m => mk==="Both"||mk===m).flatMap(m => (DATA.markets[m].record||[]).map(x => ({...x, m}))), a = all.filter(x => x.ret!=null).sort((x, y) => y.d.localeCompare(x.d));
  const G = [["All signals",()=>1],["Market rule on",x=>x.on===true],["Market rule off",x=>x.on===false],["With the tested edge",x=>x.g==="A"],["Without it",x=>x.g==="B"],["Numbers pass",x=>x.v==="Pass"],["Numbers mixed or fail",x=>x.v==="Mixed"||x.v==="Fail"],["All five tests",x=>x.on&&x.g==="A"&&x.v==="Pass"]].map(([l, f]) => [l, recStats(a.filter(f))]);
  const t = G[0][1], nx = k => all.filter(x => x.r===k).length, first = a.length ? a.at(-1).d : null;
  const head = t ? `${t.avg>=t.ix?"Ahead of":"Behind"} the index by ${Math.abs(t.avg-t.ix).toFixed(1)}% a trade so far` : "The record starts with the next scan";
  const B = [["Lost over 5%",-1e9,-5],["Lost up to 5%",-5,0],["Made up to 5%",0,5],["Made 5 to 10%",5,10],["Made 10 to 20%",10,20],["Made over 20%",20,1e9]].map(([l,x,y]) => { const z = a.filter(q => q.ret>x && q.ret<=y); return {l, n:z.length, o:z.filter(q => q.r==="open").length, up:x>=0}; }), top = Math.max(1, ...B.map(x => x.n));
  $("#record").innerHTML = `<section><div class="head"><h2 class="call" style="max-width:26ch">${head}</h2><div class="seg" id="rmkt" role="group" aria-label="Market">${["Both",...markets].map(m => `<button type="button" data-m="${m}" aria-pressed="${m===mk}">${m}</button>`).join("")}</div></div>
    <p>The scanner's buy signals${first?` since ${day(first)}`:""}, all traded by one fixed rule: buy as instructed, sell 7% under the entry, or after 60 sessions. Up to 24 December it holds the top 15 stocks in each market each session, and every signal after that. Brokerage isn't included.</p></section>
    ${t?`<section><h2 style="margin-bottom:10px">How the trades turned out</h2><dl class="bars">${B.map(x => `<dt>${x.l}</dt><dd><i class="${x.up?"u":""}" style="width:${(x.n-x.o)/top*100}%"></i><i class="${x.up?"u":""} o" style="width:${x.o/top*100}%"></i><span>${x.n}</span></dd>`).join("")}</dl><p class="sm muted" style="margin-top:6px">The pale part of each bar is still open. ${nx("never")} signals never reached their trigger, ${nx("missed")} opened too high to buy and ${nx("waiting")} are still waiting.</p></section>
    <section><h2 style="margin-bottom:10px">Which tests are earning their place</h2><div class="tbl"><table class="rtable"><thead><tr><th>Signals</th><th>Trades</th><th>Won</th><th>Average</th><th>Index</th><th>Won ÷ lost</th></tr></thead><tbody>${G.filter(g => g[1]).map(([l, s]) => `<tr${s.n<30?' class="few"':""}><td>${l}</td><td>${s.n}</td><td>${s.win.toFixed(0)}%</td><td class="${cls(s.avg)}">${pct(s.avg)}</td><td>${pct(s.ix)}</td><td>${s.pf==null?"–":s.pf.toFixed(2)}</td></tr>`).join("")}</tbody></table></div>
      <p class="sm muted" style="margin-top:8px">Pale rows have under 30 trades, too few to judge. Index is what the ASX 200 or S&amp;P 500 did over the same days. Won ÷ lost is total gains divided by total losses, and above 1 makes money. The edge and numbers tests were added on 12 and 14 November, so earlier signals aren't graded. This covers one short stretch of market: it can warn you, but it can't prove an edge.</p></section>
    <section><h2 style="margin-bottom:10px">Latest signals</h2><div class="tbl"><table class="rtable"><thead><tr><th>Stock</th><th>Signal</th><th>Result</th><th>Return</th><th>Index</th><th>Sessions</th></tr></thead><tbody>${a.slice(0,40).map(x => `<tr><td><b>${esc(x.c)}</b> <span class="muted">${x.m}</span></td><td>${day(x.d)}</td><td>${{open:"Open",stopped:"Stopped out",time:"Time up"}[x.r]}</td><td class="${cls(x.ret)}">${pct(x.ret)}</td><td>${pct(x.ix)}</td><td>${x.days}</td></tr>`).join("")}</tbody></table></div></section>`:""}
    <section class="prose"><h2>What the backtest said</h2><p>On US stocks from 2010 to 2026, SEPA alone made 5.8% a year with all the filters, against 15.8% for holding the S&amp;P 500. The version that beat the index held it and used these trades on top: 18.0% a year with the same worst fall. Those figures use today's stock list, so they flatter the past. None of it was tested on the ASX.</p></section>`;
  $("#rmkt").onclick = e => { if(e.target.dataset.m){ store.set("recmkt",e.target.dataset.m); renderRecord(); } };
}

/* ---------- guide ---------- */
const fold = (t, side, body, open) => `<details class="fold"${open?" open":""}><summary>${t}<span>${side||""}</span></summary><div>${body}</div></details>`;
function renderGuide(){
  const cov = markets.map(m => { const M = DATA.markets[m], c = M.coverage; if(!c) return ""; const k = M.counts||{}; return `<tr><td>${m}</td><td>${c.listed.toLocaleString("en-AU")}</td><td>${c.priced.toLocaleString("en-AU")}</td><td>${c.liquid.toLocaleString("en-AU")}</td><td>${M.stocks.length}</td><td>${(k["Breaking out"]||0)+(k["Buy-ready"]||0)}</td></tr>`; }).join("");
  $("#guide").innerHTML = `<section class="prose"><h2>How to use it</h2><ol><li><b>Open Today.</b> If it says no new buys, you're done unless a position needs a decision.</li><li><b>Review each ticket.</b> Look at the chart, open the latest announcement, and ask Claude to "run SEPA on" the code. The scan can't judge why a stock is moving.</li><li><b>Place the order exactly as written,</b> with its sell stop set to good till cancelled. A stop that expires at the end of the day leaves you unprotected.</li><li><b>Log it.</b> Positions then watches your stop every session.</li></ol></section>
    <section><h2 style="margin-bottom:10px">What gets scanned</h2><div class="tbl"><table class="rtable"><thead><tr><th>Market</th><th>Listed</th><th>Priced</th><th>Trade enough</th><th>Pass trend</th><th>At a buy point</th></tr></thead><tbody>${cov}</tbody></table></div><p class="sm muted" style="margin-top:8px">US covers every company on NYSE, Nasdaq and NYSE American. Warrants, preferred shares, funds and blank-cheque shells are left out. ASX covers the full company directory. Suspended stocks have no recent price. Each market is scanned once after it closes. GitHub picks the exact start time, so check the date at the top of the page.</p></section>
    <section><h2 style="margin-bottom:10px">The five tests</h2>
      ${fold("Market","",`<p>Buy only when the index is above its 200-day average and at least ${MARK}% of stocks are above their 50-day. The US figure uses the S&amp;P 1500, because thousands of tiny companies would distort it.</p>`)}
      ${fold("Trend","",`<ul class="notes"><li>Price above the 150 and 200-day averages</li><li>150-day above the 200-day</li><li>200-day rising for at least a month</li><li>50-day above both</li><li>Price above the 50-day</li><li>At least 25% above the 52-week low</li><li>Within 25% of the 52-week high</li><li>Relative strength of 70 or more against every stock in that market that trades enough</li></ul>`)}
      ${fold("Chart","",`<p>A base with two to six pullbacks that get smaller, the last one under 10%. "Buy-ready" is within 5% under the trigger. "Breaking out" cleared it in the last three sessions and is no more than 5% past. The code "8W 22/2 3T" means an 8-week base, 22% at its deepest, 2% at its tightest, with three pullbacks.</p><p>Stocks that jumped and then stopped moving are marked "Takeover price". They look like perfect bases, but the price is held by an offer.</p>`)}
      ${fold("Edge","",`<p>An opening jump of 4% or more on twice normal volume since the last report, plus profit per share up 25% on a year ago. If Yahoo has no profit figure, it says "numbers missing" instead of "under 25%". In the US backtest these filters lifted total gains from 1.14 to 1.72 times losses, and the market rule took it to 1.98.</p>`)}
      ${fold("Numbers","",`<p>Earnings, sales, margins, cash flow, dilution, debt, insider selling and recent announcements. A Claude review from the last two weeks overrides it. US company filings can't be read by the scan at the moment.</p>`)}</section>
    <section><h2 style="margin-bottom:10px">Research prompts</h2><div class="line" style="margin-bottom:10px"><input id="pcode" class="field" placeholder="Code, e.g. NWH" aria-label="Code" style="width:150px"><input id="pname" class="field" placeholder="Company name" aria-label="Company name" style="flex:1 1 160px"><select id="pmkt" class="field" aria-label="Market"><option>ASX</option><option>US</option></select></div><div id="plist"></div></section>
    <section class="acts"><button class="btn" type="button" id="gset">Settings</button><a class="btn" href="sepa-watchlist.txt" download>TradingView watchlist file</a><a class="btn" href="classic.html">Previous version of this page</a></section>`;
  $("#gset").onclick = settingsForm;
  promptList($("#plist"), () => { const c = ($("#pcode").value||"TICKER").trim().toUpperCase(), m = $("#pmkt").value; return {market:m, ticker:m==="ASX"?c+".AX":c, code:c, name:$("#pname").value.trim()||c}; });
}
function promptText(p, ctx){
  const mk = PROMPTS.markets?.[ctx.market] || {}, common = (PROMPTS.common||"").replace("{SOURCES}", mk.sources||"").replace("{MARKET_RULES}", mk.rules||"");
  const rep = {COMMON:common, TICKER:ctx.ticker, CODE:ctx.code, NAME:ctx.name||ctx.code, EXCHANGE:mk.exchange||ctx.market, MARKET:ctx.market, MARKET_LABEL:mk.label||ctx.market, MARKET_EXTRA:p[ctx.market]||"", DATE:new Date().toLocaleDateString("en-AU",{day:"numeric",month:"long",year:"numeric"}), INDUSTRY:ctx.industry||"not given", PRICE:ctx.price||"not given"};
  return p.text.replace("{COMMON}", common).replace(/\{([A-Z_]+)\}/g, (m, k) => rep[k] != null ? rep[k] : m).split("\n").filter((l, i, a) => !(l.trim()==="" && (a[i-1]||"").trim()==="")).join("\n").trim();
}
function promptList(el, ctx){
  const go = () => { el.innerHTML = PROMPTS.prompts.map((p, i) => `<div class="pitem"><div><b>${esc(p.title)}</b><span>${esc(p.when||"")}</span></div><button class="btn" type="button" data-p="${i}">Copy</button></div>`).join(""); $$("[data-p]", el).forEach(b => b.onclick = () => copyText(b, promptText(PROMPTS.prompts[+b.dataset.p], ctx()))); };
  if(PROMPTS) go(); else getJSON("hub/prompts.json").then(p => { PROMPTS = p; go(); }).catch(() => { el.innerHTML = `<p class="muted">The prompts didn't load. Reload the page to try again.</p>`; });
}
function copyText(btn, text){
  const done = () => { const t = btn.textContent; btn.textContent = "Copied"; btn.classList.add("copied"); setTimeout(() => { btn.textContent = t; btn.classList.remove("copied"); }, 1600); };
  const fb = () => { const ta = document.createElement("textarea"); ta.className = "fallback"; ta.readOnly = true; ta.value = text; btn.parentElement.appendChild(ta); ta.select(); };
  try{ navigator.clipboard.writeText(text).then(done, fb); }catch(e){ fb(); }
}

/* ---------- stock sheet ---------- */
const isStar = (m, c) => STARS.list.includes(m+":"+c);
function setStars(list){ STARS = {list, updated: new Date().toISOString()}; store.set("stars", STARS); jsync(); }
function openStock(m, code){
  const M = DATA.markets[m], s = listed(m, code);
  SHEET = m+":"+code;
  if(!s){ loadAll(m).then(() => { if(SHEET === m+":"+code) sheetBasic(M, m, code); }).catch(() => sheetShell(M, code, "", `<p>The stock table didn't load. Reload the page to try again.</p>`)); return; }
  sheetShell(M, code, s.name, `<p class="wait">Loading ${esc(code)}…</p>`);
  getJSON(`hub/s/${m}-${encodeURIComponent(code)}.json`).then(d => { if(SHEET === m+":"+code) sheetFull(M, {...d, trend: s.trend}); }).catch(() => { if(SHEET === m+":"+code) sheetShell(M, code, s.name, `<p>The details didn't load. A new scan may have just landed: reload the page.</p>`); });
}
function sheetShell(M, code, name, body){
  const tv = (M.name==="ASX"?"ASX:":"")+code.replace("-",".");
  $("#sheetbody").innerHTML = `<div class="sheet-top"><div class="in"><div style="min-width:0;flex:1"><h2 id="sh-code">${esc(code)} <span class="muted sm" style="font-weight:400">${M.name}</span></h2><div class="nm">${esc(name||"")}</div></div>
    <button class="star" type="button" id="star" aria-pressed="${isStar(M.name,code)}" aria-label="Keep in My stocks"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9L3.5 9.700l5.9-.8z" stroke-linejoin="round"/></svg></button><a class="btn" href="https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tv)}" target="_blank" rel="noopener">TradingView</a><button class="btn primary" type="button" id="close">Close</button></div></div><div class="sheet-main">${body}</div>`;
  $("#close").onclick = closeSheet;
  $("#star").onclick = e => { const k = M.name+":"+code, on = !isStar(M.name,code); setStars(on ? [...STARS.list,k] : STARS.list.filter(x => x!==k)); e.currentTarget.setAttribute("aria-pressed", on); if(state.view==="today") renderToday(); };
  if($("#sheet").hidden){ $("#sheet").hidden = false; document.body.style.overflow = "hidden"; $("#close").focus(); }
  $("#sheetbody").scrollTop = 0;
}
const facts = a => `<dl class="facts">${a.filter(x => x[1]!=null).map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`;
const priceLine = (M, px, chg, extra) => `<div class="price"><b>${fmtPx(px,M.currency)}</b><span class="${cls(chg)}">${pct(chg)} on the day</span>${M.fx?`<span class="muted">about ${fmtPx(px*M.fx.aud_per,"A$")}</span>`:""}<span class="muted" style="margin-left:auto">${extra||""}</span></div>`;
function heldNote(M, code){ return heldOf(M.name, code).map(t => `<p class="held">You hold ${left(t).toLocaleString("en-AU")} shares, bought ${esc(fmtDate(t.opened))} at ${fmtPx(t.entry,M.currency)}, stop ${fmtPx(t.stop,M.currency)}.</p>`).join(""); }
function sheetBasic(M, m, code){
  const r = rowOf(m, code); if(!r) return sheetShell(M, code, "", `<p>No recent price for ${esc(code)}. It may be suspended, delisted, or a fund, which this scan leaves out.</p>`);
  const st = ALL[m].d.status[r.status], x = misses(r);
  sheetShell(M, code, r.name, `${priceLine(M, r.price, r.chg, esc(r.sector))}${heldNote(M,code)}
    <section><h3 style="margin-bottom:6px">Not on the watchlist: ${esc(st.toLowerCase())}</h3><p>${esc(whyNot(r))}.</p>${st==="Fails trend"&&x.length>1?`<ul class="notes" style="margin-top:8px">${x.map(v => `<li>${esc(v[0].toUpperCase()+v.slice(1))}</li>`).join("")}</ul>`:""}</section>
    ${facts([["Relative strength",r.rs],["Off 52-week high",pct(r.hi)],["Above 52-week low",pct(r.lo)],["1 month",pct(r.r1)],["3 months",pct(r.r3)],["6 months",pct(r.r6)],["12 months",pct(r.r12)],["Volume vs normal",r.vr!=null?r.vr+"×":null],["Turnover a day",`${M.currency}${r.turn}M`],["Average daily range",pct(r.adr,false)],["50-day average",fmtPx(r.m50,M.currency)],["Latest gap",r.gap!=null?`${pct(r.gap)}, ${r.gapd} sessions ago`:null]])}
    <p class="muted sm">The scan only builds charts, bases and checks for stocks that pass the trend rules. Use TradingView for the chart, or ask Claude to "run SEPA on ${esc(code)}${m==="US"?" (US)":""}".</p>`);
}
let LAST_PLAN = null;
function sheetFull(M, s){
  const c = M.currency, t = five(M, s), n5 = score5(t), b = s.base, f = s.fund, rv = reviewFor(M, s), ck = s.checks, k0 = plan(M, s), {acct, rp, sp} = risk(), tt = s.tt;
  const TT = {above_150_200:"Above the 150 and 200-day averages",ma150_above_200:"150-day above the 200-day",ma200_rising:`200-day rising (${tt.ma200_months_up} months)`,ma50_above_150_200:"50-day above both",above_50:"Above the 50-day",above_52w_low:`25% or more above its low (${pct(tt.pct_above_low)})`,near_52w_high:`Within 25% of its high (${tt.pct_below_high}% below)`,rs_70:`Relative strength 70+ (${s.rs})`};
  const ex = []; if(s.breakout) ex.push(`Broke out ${s.breakout.days_ago===0?"today":plural(s.breakout.days_ago,"session")+" ago"} on ${Math.round(s.breakout.vol_mult*100)}% of normal volume${s.breakout.strong_volume?"":", lighter than the 140% the book wants"}.`);
  if(s.power_play) ex.push(`Power play: up ${s.power_play.gain}% fast, then a ${s.power_play.flag_days}-day pause.`); if(s.cheat) ex.push(`Early entry (${s.cheat.kind}): a ${s.cheat.pause_days}-day pause ${s.cheat.recovered}% of the way back up the base.`);
  const per = [...new Set([...(f?.eps_yoy||[]).map(x => x.period), ...(f?.rev_yoy||[]).map(x => x.period)])], E = (a, p) => (f?.[a]||[]).find(x => x.period===p);
  sheetShell(M, s.code, s.name, `${priceLine(M, s.price, s.chg1d, esc(s.industry))}${heldNote(M,s.code)}
    <section><h3 style="margin-bottom:8px">${n5===5?"Clears all five tests":`Clears ${n5} of 5 tests`}</h3>${testList(t)}</section>
    ${(s.warnings||[]).length?`<ul class="notes note">${s.warnings.map(w => `<li>${esc(w)}</li>`).join("")}</ul>`:""}
    <section>${candles(s)}</section>
    <section><h3 style="margin-bottom:4px">${n5===5?"The order":"If it clears every test"}</h3><p class="sm muted" style="margin-bottom:12px">${s.buy?esc(n5===5?orderText(M,s,k0):`Trigger ${fmtPx(s.buy.trigger,c)}. Pay no more than ${fmtPx(s.buy.max,c)}.`):s.status==="Takeover price"?"No order: the price looks fixed by an offer.":s.pivot?`No buy point yet. The trigger would be ${fmtPx(s.pivot,c)}.`:"No buy point yet."}</p>
      <div class="plan"><label>Account, A$<input id="p-acct" type="number" inputmode="decimal" min="0" value="${acct}"></label><label>Risk a trade, %<input id="p-risk" type="number" inputmode="decimal" step="0.25" value="${rp}"></label><label>Entry, ${esc(c)}<input id="p-entry" type="number" inputmode="decimal" step="any" value="${(+k0.e).toFixed(k0.e<2?3:2)}"></label><label>Stop below entry, %<input id="p-stop" type="number" inputmode="decimal" step="0.5" value="${sp}"></label></div>
      <div class="planout" id="planout"></div><p class="note" id="planalert" style="margin-top:8px"></p><div class="acts" style="margin-top:12px"><button class="btn primary" type="button" id="p-log">Log this trade</button></div></section>
    <div>${fold("Accounts and announcements", ck?esc(ck.verdict):"Not checked", ck?`<ul class="nck">${ck.rows.map(x => `<li><div class="h"><span>${esc(x.check)}</span><span class="r-${esc(x.result==="n/a"?"na":x.result)}">${esc(x.result==="n/a"?"No data":x.result[0]+x.result.slice(1).toLowerCase())}</span></div><div class="f">${esc(x.finding)}</div></li>`).join("")}</ul>${(s.news?.items||[]).length?`<ul class="notes">${s.news.items.map(x => `<li><span class="muted">${esc(fmtDate(x.date))}</span> ${esc(x.text)}</li>`).join("")}</ul>`:""}${/^https:\/\//.test(s.news?.url||"")?`<p><a href="${esc(s.news.url)}" target="_blank" rel="noopener">Read the announcements</a></p>`:""}`:`<p class="muted">The check runs when a stock reaches a buy point.</p>`)}
      ${fold("Base", b?esc(b.footprint):"None yet", b?facts([["Length",plural(b.weeks,"week")],["Deepest pullback",b.depth+"%"],["Last pullback",b.final+"%"],["Pullbacks",b.contractions.join("%, ")+"%"],["Last 10 sessions' range",b.tight10+"%"],["Volume vs normal",b.vol10!=null?Math.round(b.vol10*100)+"%":null],["Up vs down volume",s.updown_vol],["Base number, roughly",s.base_no],["Quality",b.quality+" of 100"]])+(ex.length?`<ul class="notes">${ex.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`:""):`<p class="muted">No base has formed yet.</p>`)}
      ${fold("Trend rules", `${tt.passed} of ${tt.applicable}`, `<ul class="checks">${Object.entries(tt.criteria).map(([k,v]) => `<li><span class="${v==null?"na":v?"ok":"no"}">${v==null?"–":v?"✓":"✗"}</span><span>${TT[k]||k}${v==null?" (too newly listed)":""}</span></li>`).join("")}</ul>`)}
      ${fold("Fundamentals", f?.next_earnings?`Reports ${esc(fmtDate(f.next_earnings))}`:"", f?`${per.length?`<div class="tbl"><table><thead><tr><th>${esc(f.freq||"Period")}</th><th>EPS</th><th>EPS growth</th><th>Sales growth</th></tr></thead><tbody>${per.map(p => { const e = E("eps_yoy",p), r = E("rev_yoy",p); return `<tr><td>${esc(p)}</td><td>${e?e.value:"–"}</td><td class="${cls(e?.yoy)}">${e?pct(e.yoy):"–"}</td><td class="${cls(r?.yoy)}">${r?pct(r.yoy):"–"}</td></tr>`; }).join("")}</tbody></table></div>`:""}${facts([["Market value",f.mcap?c+fmtBig(f.mcap):null],["P/E",f.pe!=null?f.pe.toFixed(1):null],["Forward P/E",f.fwd_pe!=null?f.fwd_pe.toFixed(1):null],["Return on equity",f.roe!=null?(f.roe*100).toFixed(0)+"%":null],["Held by institutions",f.inst_pct!=null?(f.inst_pct*100).toFixed(0)+"%":null],["Years listed",s.years_listed]])}<p class="sm muted">From Yahoo Finance. ${M.name==="ASX"?"Most ASX companies report half-yearly, so gaps are common.":""}</p>`:`<p class="muted">Yahoo has no figures for it.</p>`)}
      ${fold("Claude review", rv?`${esc(rv.verdict)}, ${esc(fmtDate(rv.date))}`:"None yet", rv?`<p>${esc(rv.summary||"")}</p>${rv.catalyst?`<p><b>Why it's moving:</b> ${esc(rv.catalyst)}</p>`:""}${(rv.risks||[]).length?`<ul class="notes">${rv.risks.map(x => `<li>${esc(x)}</li>`).join("")}</ul>`:""}${daysOld(rv.date)>14?`<p class="note">Over two weeks old, so it no longer counts towards the tests.</p>`:""}`:`<p>Ask Claude: "run SEPA on ${esc(s.code)}${M.name==="US"?" (US)":""}". It covers what the scan can't, such as why the stock is moving.</p>`)}
      ${fold("Research prompts","",`<div id="sh-prompts"></div>`)}</div>`);
  const calc = () => { const g = i => +$("#p-"+i).value; store.set("acct",g("acct")); store.set("riskpct",g("risk")); store.set("stoppct",g("stop"));
    const k = plan(M, s, g("entry")); LAST_PLAN = {entry:k.e, stop:+k.stop.toFixed(k.e<2?4:3), shares:k.sh};
    $("#planout").innerHTML = [["Shares",k.sh.toLocaleString("en-AU")],["Sell stop",fmtPx(k.stop,c)],["Costs about",money(k.val)],["Share of account",k.acct?(k.val/k.acct*100).toFixed(0)+"%":"n/a"],["Lose if stopped, with fees",money(k.lose+k.fees)],["CommSec fees in and out",cents(k.fees)],["Move stop to breakeven at",fmtPx(k.e*(1+2.5*k.sp/100),c)]].map(([x, v]) => `<div><span>${x}</span><b>${v}</b></div>`).join("");
    $("#planalert").textContent = [k.sp>10&&"A stop wider than 10% breaks the book's limit.",k.capped&&"Held to half your account, the most the book allows in one stock.",k.rp>2.5&&"Risking over 2.5% on one trade is above the book's range.",k.feePct>1.5&&`Fees take ${k.feePct.toFixed(1)}% of this position. A bigger position cuts that.`].filter(Boolean).join(" "); };
  ["acct","risk","entry","stop"].forEach(i => $("#p-"+i).addEventListener("input", calc)); calc();
  $("#p-log").onclick = () => logTrade(M, s, LAST_PLAN);
  promptList($("#sh-prompts"), () => ({market:M.name, ticker:s.symbol, code:s.code, name:s.name, industry:s.industry, price:fmtPx(s.price,c)}));
}
function logTrade(M, s, p){ if(!p){ const k = plan(M, s); p = {entry:k.e, stop:+k.stop.toFixed(k.e<2?4:3), shares:k.sh}; }
  tradeForm(null, {market:M.name, code:s.code, name:s.name||"", ...p, setup:{status:s.status, footprint:s.base?.footprint||s.foot||null, setup:s.setup||null, pivot:s.pivot??null, rs:s.rs, score:s.score, regime:M.regime?.label||null, stage:s.stage??null, tests:score5(five(M,s))}}); }
function closeSheet(){ SHEET = null; $("#sheet").hidden = true; document.body.style.overflow = ""; if(state.view==="today") renderToday(); }

/* ---------- views ---------- */
const VIEWS = {today:"#today",screener:"#screener",positions:"#journal",record:"#record",guide:"#guide"};
function setView(v, keep){
  if(!VIEWS[v]) v = "today"; state.view = v;
  for(const k in VIEWS) $(VIEWS[k]).hidden = k!==v;
  $$("#nav button").forEach(b => b.dataset.v===v ? b.setAttribute("aria-current","page") : b.removeAttribute("aria-current"));
  try{ history.replaceState(null,"","#"+v); }catch(e){}
  refresh(true); if(!keep) window.scrollTo(0,0);
}
function refresh(all){
  if(!DATA) return; const v = state.view;
  if(v==="today") renderToday(); else if(v==="positions") renderJournal(); else if(v==="screener") all ? renderScreener() : drawScreen(); else if(all) v==="record" ? renderRecord() : renderGuide();
  const need = [...new Set([...liveTrades().filter(isOpen).map(t => t.market), ...(v==="today"?STARS.list.map(x => x.split(":")[0]):[])])].filter(m => DATA.markets[m] && !ALL[m]);
  if(need.length && (v==="today"||v==="positions")) Promise.all(need.map(loadAll)).then(() => refresh()).catch(() => {});
}
document.addEventListener("click", e => {
  const b = e.target.closest("[data-open],[data-copy],[data-log],[data-pos],#nav [data-v]"); if(!b || !DATA) return; const d = b.dataset;
  if(d.v) setView(d.v); else if(d.copy) copyText(b, d.copy);
  else if(d.open){ const i = d.open.indexOf(":"); openStock(d.open.slice(0,i), d.open.slice(i+1)); }
  else if(d.log){ const [m, c] = d.log.split(":"); logTrade(DATA.markets[m], listed(m,c)); }
  else if(d.pos){ store.set("jmkt",d.pos); setView("positions"); }
});
$("#sheet").addEventListener("click", e => { if(e.target.id==="sheet") closeSheet(); });
document.addEventListener("keydown", e => { if(e.key==="Escape" && !$("#sheet").hidden) closeSheet(); });
function boot(){
  const h = decodeURIComponent(location.hash.slice(1)); let v = h.toLowerCase(); if(v==="journal") v = "positions";
  if(v.startsWith("watch=")){ const add = h.slice(6).toUpperCase().split(",").filter(x => /^(ASX|US):[A-Z0-9.-]{1,6}$/.test(x) && !STARS.list.includes(x)); if(add.length){ STARS = {list:[...STARS.list,...add], updated:new Date().toISOString()}; store.set("stars",STARS); } v = "today"; }
  getJSON("hub/summary.json").then(d => { DATA = d; markets = ["ASX","US"].filter(m => d.markets[m]); if(S.mkt!=="Both" && !markets.includes(S.mkt)) S.mkt = "Both"; renderFresh(); setView(v||"today"); jsync(); loadReviews(); })
    .catch(e => { $("#today").innerHTML = `<p class="wait">The scan results didn't load. Check your connection and reload the page.</p>`; console.error(e); });
}
/* back on the page after a while: pick up a newer scan, and trades logged on another device */
document.addEventListener("visibilitychange", () => { if(document.hidden || !DATA) return;
  if(jcfg() && (!J.synced || Date.now()-Date.parse(J.synced) > 6e4)) jsync();
  if($("#sheet").hidden) fetch("hub/summary.json?t="+Math.floor(Date.now()/3e5)).then(r => r.json()).then(d => { if(d.generated !== DATA.generated){ DATA = d; ALL = {}; renderFresh(); refresh(true); } }).catch(() => {}); });
