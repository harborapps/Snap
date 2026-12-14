// Snap app: reads your recorder (a Cloudflare Worker you own), draws the
// market vs. the model play by play, shows paper trades, and backtests
// holding times on recorded games. The model and backtest run right here.

import { HORIZONS, DEFAULT_CONFIG, backtestGame, addSummaries } from './lib/engine.js';
import { profitChance } from './lib/model.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get: (k, d = null) => { try { const v = localStorage.getItem(`snap.${k}`); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(`snap.${k}`, JSON.stringify(v)); } catch {} },
};
const money = (d) => `${d < 0 ? '−' : ''}$${Math.abs(d).toFixed(2)}`;
const pct = (p) => (p === null || p === undefined ? '–' : `${Math.round(p * 100)}%`);
const cents = (c) => (c === null || c === undefined ? '–' : `${Math.round(c)}¢`);
const hLabel = (sec) => (HORIZONS.find((h) => h.sec === sec)?.label || `${sec} sec`);
const clockText = (st) => {
  if (!st) return '';
  if (st.status === 'finished') return 'Final';
  if (st.halftime) return 'Halftime';
  if (st.period == null) return st.text || '';
  const q = st.period >= 5 ? 'OT' : `Q${st.period}`;
  const c = st.clock != null ? `${Math.floor(st.clock / 60)}:${String(st.clock % 60).padStart(2, '0')}` : '';
  return `${q} ${c}`.trim();
};
const downText = (st) => {
  if (!st || st.status !== 'live' || !st.down) return '';
  const d = ['', '1st', '2nd', '3rd', '4th'][st.down];
  const togo = st.toGo ? ` & ${st.toGo}` : st.yardsToGoal && st.yardsToGoal <= 10 ? ' & Goal' : '';
  const spot = st.yardsToGoal != null ? ` · ${st.yardsToGoal} yds to go to the end zone` : '';
  return `${d}${togo}${spot}`;
};

// ---------- talking to the recorder ----------
const conn = () => ({ url: (store.get('url') || '').replace(/\/+$/, ''), token: store.get('token') || '' });
async function api(path, opts = {}) {
  const { url, token } = conn();
  if (!url) throw new Error('not set up');
  const res = await fetch(`${url}${path}`, {
    method: opts.body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, ...(opts.body ? { 'content-type': 'application/json' } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error || `HTTP ${res.status}`), { status: res.status });
  return json;
}

const DATA = 'https://raw.githubusercontent.com/harborapps/Snap/main/docs/data/';
let config = { ...DEFAULT_CONFIG };
let view = { tab: 'games', game: null };
let timer = null;

// ---------- tabs ----------
document.querySelectorAll('.tab-btn').forEach((b) => (b.onclick = () => show(b.dataset.tab)));
function show(tab) {
  view.tab = tab; if (tab !== 'games') view.game = null;
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('active', s.id === `tab-${tab}`));
  render();
}

function schedule(fn, ms) { clearTimeout(timer); timer = setTimeout(fn, ms); }

async function render() {
  clearTimeout(timer);
  if (!conn().url) { show2Setup(); return; }
  if (view.tab === 'games') return view.game ? renderGame(view.game) : renderGames();
  if (view.tab === 'trades') return renderTrades();
  if (view.tab === 'weather') return renderWeather();
  if (view.tab === 'test') return renderTest();
  if (view.tab === 'settings') return renderSettings();
}

function show2Setup() {
  const target = view.tab === 'settings' ? '#settings-out' : `#${view.tab}-out`;
  const out = $(target) || $('#games-out');
  out.innerHTML = setupCard(true);
  bindSetup(out);
}

function setupCard(first) {
  const { url, token } = conn();
  return `<div class="card">
    <h2>${first ? 'Connect your recorder' : 'Recorder'}</h2>
    <p class="muted small">Snap's recorder runs on your own free Cloudflare Worker, so it keeps watching games while your phone is off. ${first ? 'Set it up with the guide in the Snap repo (README → "Set up the recorder"), then paste its address and the password you gave it.' : ''}</p>
    <div class="field"><input id="su-url" placeholder="https://snap.yourname.workers.dev" value="${esc(url)}" autocapitalize="off" spellcheck="false"></div>
    <div class="field"><input id="su-token" type="password" placeholder="Recorder password (ADMIN_TOKEN)" value="${esc(token)}" autocomplete="off"></div>
    <div class="row"><button class="primary" id="su-save" style="padding:10px 16px">${first ? 'Connect' : 'Save'}</button><span id="su-msg" class="small muted" style="align-self:center"></span></div>
    ${first ? '<p class="hint"><a href="https://github.com/harborapps/Snap#set-up-the-recorder" target="_blank" rel="noopener">Setup guide</a></p>' : ''}
  </div>`;
}
function bindSetup(el) {
  $('#su-save', el).onclick = async () => {
    store.set('url', $('#su-url', el).value.trim());
    store.set('token', $('#su-token', el).value.trim());
    $('#su-msg', el).textContent = 'Checking…';
    try { await api('/status'); $('#su-msg', el).textContent = 'Connected'; setTimeout(render, 400); }
    catch (e) { $('#su-msg', el).innerHTML = `<span class="bad-t">${esc(e.status === 401 ? 'Wrong password' : e.message)}</span>`; }
  };
}

const errCard = (e) => `<div class="card banner"><b>Couldn't reach your recorder.</b><p class="small muted">${esc(e.message)}. Check the address and password in Settings.</p></div>`;

// ---------- games list ----------
async function renderGames() {
  const out = $('#games-out');
  if (!out.innerHTML) out.innerHTML = '<div class="card loading"><div class="spin"></div>Loading games…</div>';
  let data, status;
  try { [data, status] = await Promise.all([api('/games'), api('/status')]); } catch (e) { out.innerHTML = errCard(e); return schedule(render, 15000); }
  config = status.config || config;
  const games = data.games || [];
  const live = games.filter((g) => g.status === 'live');
  const next = games.filter((g) => g.status === 'scheduled');
  const done = games.filter((g) => g.status === 'finished');
  const stale = status.lastTick && Date.now() - status.lastTick > 5 * 60000 && live.length;
  out.innerHTML = `
    ${stale ? '<div class="card banner small"><b>Recorder is behind.</b> It last checked prices over 5 minutes ago.</div>' : ''}
    ${status.errors?.[0] && Date.now() - status.errors[0].at < 10 * 60000 ? `<div class="card banner small"><b>Recorder hit an error:</b> ${esc(status.errors[0].msg)}</div>` : ''}
    <div class="card small muted">Holding time: <b style="color:var(--text)">${esc(hLabel(config.horizon))}</b> · signals at ${pct(config.minProb)}+ chance of profit · ${config.paper ? 'paper trading on' : 'paper trading off'}</div>
    ${live.length ? `<h3>Live</h3>${live.map(gameCard).join('')}` : ''}
    ${next.length ? `<h3>Coming up</h3>${next.map(gameCard).join('')}` : ''}
    ${done.length ? `<h3>Recorded</h3>${done.map(gameCard).join('')}` : ''}
    ${!games.length ? '<div class="card empty muted">No games found yet. The recorder looks for NFL games (and college, if on in Settings) about a day and a half ahead.</div>' : ''}`;
  out.querySelectorAll('[data-game]').forEach((b) => (b.onclick = () => { view.game = b.dataset.game; render(); window.scrollTo(0, 0); }));
  schedule(render, live.length ? 5000 : 30000);
}

function teams(g) {
  const st = g.state;
  if (st && st.home?.name) return { away: st.away.short || st.away.name || st.away.abbr, home: st.home.short || st.home.name || st.home.abbr };
  const m = String(g.title || '').split(/\s+(?:at|@|vs\.?)\s+/i);
  return { away: m[0] || g.title, home: m[1] || '' };
}

function gameCard(g) {
  const st = g.state, mk = g.market || {}, ev = g.ev;
  const t = teams(g);
  const sig = ev?.signal;
  const when = g.status === 'scheduled' ? new Date(g.start).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : clockText(st);
  const mid = mk.yesBid != null && mk.yesAsk != null ? (mk.yesBid + mk.yesAsk) / 2 : null;
  return `<button class="card game ${sig ? 'signal' : ''}" data-game="${esc(g.id)}">
    <div class="game-h">
      <div><div class="teams">${esc(t.away)} <span class="muted">at</span> ${esc(t.home)}</div>
        <div class="sub">${g.status === 'live' ? '<span class="live-dot"></span>' : ''}${esc(when)}${g.ticks ? ` · ${g.ticks} ticks` : ''}</div></div>
      ${st && g.status !== 'scheduled' ? `<div class="score">${st.away.pts}–${st.home.pts}</div>` : ''}
    </div>
    ${g.status !== 'finished' && mid !== null ? `<div class="prices">
      <div class="price"><div class="k">${esc(t.home)} price</div><div class="v">${cents(mid)}</div></div>
      <div class="price"><div class="k">Model</div><div class="v">${ev ? cents(ev.fair * 100) : '–'}</div></div>
      <div class="price"><div class="k">Signal</div><div class="v">${sig ? `<span class="pill sig-pill">${sig === 'yes' ? esc(t.home) : esc(t.away)}</span>` : '<span class="muted">none</span>'}</div></div>
    </div>` : ''}
    ${g.open?.length ? `<p class="small" style="margin-top:8px"><span class="pill warn">Paper position open</span></p>` : ''}
  </button>`;
}

// ---------- one game ----------
const gameCache = new Map(); // id → { ticks, plays, ... }

async function renderGame(id) {
  const out = $('#games-out');
  let cache = gameCache.get(id);
  if (!cache) out.innerHTML = '<div class="card loading"><div class="spin"></div>Loading game…</div>';
  let data;
  try {
    const since = cache?.ticks.length ? cache.ticks[cache.ticks.length - 1].ts : 0;
    data = await api(`/game/${encodeURIComponent(id)}?since=${since}`);
  } catch (e) { out.innerHTML = `<button class="back" id="bk">‹ Games</button>${errCard(e)}`; $('#bk').onclick = () => { view.game = null; render(); }; return schedule(render, 10000); }
  if (view.game !== id) return;
  if (!cache) cache = { ticks: [], plays: [] };
  cache.ticks = cache.ticks.concat(data.ticks);
  const seen = new Set(cache.plays.map((p) => p.ts));
  cache.plays = data.plays.filter((p) => !seen.has(p.ts)).concat(cache.plays);
  cache.game = data.game; cache.trades = data.trades; cache.sigma = data.sigma;
  gameCache.set(id, cache);

  const g = cache.game, st = g.state, mk = g.market || {}, ev = g.ev, t = teams(g);
  const horizon = config.horizon;
  const yesP = ev?.yes?.p, noP = ev?.no?.p;
  const sig = ev?.signal;
  const scrollY = window.scrollY;
  out.innerHTML = `
    <button class="back" id="bk">‹ Games</button>
    <div class="card">
      <div class="game-h"><div><div class="teams">${esc(t.away)} <span class="muted">at</span> ${esc(t.home)}</div>
        <div class="sub">${g.status === 'live' ? '<span class="live-dot"></span>' : ''}${esc(clockText(st) || new Date(g.start).toLocaleString())}${st?.possession ? ` · ${esc(st.possession === 'home' ? t.home : t.away)} ball` : ''}</div>
        ${downText(st) ? `<div class="sub">${esc(downText(st))}</div>` : ''}</div>
        ${st && g.status !== 'scheduled' ? `<div class="score">${st.away.pts}–${st.home.pts}</div>` : ''}</div>
      ${st?.lastPlay ? `<p class="small muted" style="margin-top:8px">${esc(st.lastPlay)}</p>` : ''}
      ${st?.delayed ? '<p class="small warn-t">Kalshi flags this feed as delayed. Signals are paused.</p>' : ''}
    </div>

    <div class="card ${sig ? 'signal' : ''}">
      <div class="game-h"><h2>Right now</h2>${sig ? `<span class="pill sig-pill">Signal: buy ${esc(sig === 'yes' ? t.home : t.away)}</span>` : '<span class="pill">No signal</span>'}</div>
      <div class="stats">
        <div class="stat"><div class="k">${esc(t.home)} on Kalshi</div><div class="v">${cents(mk.yesBid)} / ${cents(mk.yesAsk)}</div></div>
        <div class="stat"><div class="k">Model says</div><div class="v">${ev ? cents(ev.fair * 100) : '–'}</div></div>
        <div class="stat"><div class="k">Profit in ${esc(hLabel(horizon))}: ${esc(t.home)}</div><div class="v ${yesP >= config.minProb ? 'good-t' : ''}">${pct(yesP)}</div></div>
        <div class="stat"><div class="k">Profit in ${esc(hLabel(horizon))}: ${esc(t.away)}</div><div class="v ${noP >= config.minProb ? 'good-t' : ''}">${pct(noP)}</div></div>
      </div>
      <p class="hint">"Profit in…" is the chance you could sell back for more than you paid, after the spread and both fees, if the market moves toward the model at the speed set in Settings. ${g.S != null ? `Model's pregame line: ${esc(t.home)} by ${(g.S).toFixed(1)} (from the ${esc(g.Ssrc || 'market')}).` : 'Waiting for a price to set the model.'}</p>
    </div>

    <div class="card">
      <h2>Price vs. model</h2>
      ${chartSvg(cache.ticks, cache.trades)}
      <div class="legend"><span><i style="background:var(--mkt)"></i>${esc(t.home)} price (bid–ask)</span><span><i style="background:var(--model)"></i>Model</span><span><i style="background:var(--warn)"></i>Paper trades</span></div>
      <h3 style="margin-top:14px">Chance of profit (${esc(hLabel(horizon))})</h3>
      ${probSvg(cache.ticks)}
      <div class="legend"><span><i style="background:var(--model)"></i>${esc(t.home)}</span><span><i style="background:var(--bad)"></i>${esc(t.away)}</span><span><i style="background:var(--muted)"></i>Your ${pct(config.minProb)} line</span></div>
    </div>

    <div class="card">
      <h2>Holding time right now</h2>
      <p class="small muted">Same moment, different holds. Short holds have to beat the spread and two fees almost instantly.</p>
      ${horizonTable(g, cache.sigma, t)}
    </div>

    ${cache.trades?.length ? `<div class="card"><h2>Paper trades this game</h2>${tradesTable(cache.trades, t)}</div>` : ''}

    <div class="card"><h2>Plays</h2>
      <div class="plays">${cache.plays.length ? cache.plays.map((p) => `<div class="play"><div>${esc(p.text)}</div><div class="px">${p.ap}–${p.hp} · ${p.yb != null && p.ya != null ? cents((p.yb + p.ya) / 2) : '–'}</div></div>`).join('') : '<p class="muted small">Plays show up here once the game starts.</p>'}</div>
    </div>
    <p class="hint"><a href="#" id="rawlink">Show raw feed data</a> (for checking what Kalshi sends)</p>
    <pre id="raw" class="small mono" style="white-space:pre-wrap;display:none"></pre>`;
  window.scrollTo(0, scrollY);
  $('#bk').onclick = () => { view.game = null; render(); };
  $('#rawlink').onclick = async (e) => {
    e.preventDefault();
    const r = await api(`/raw/${encodeURIComponent(id)}`).catch((er) => ({ error: er.message }));
    $('#raw').style.display = 'block';
    $('#raw').textContent = JSON.stringify(r.raw?.[0]?.live || r, null, 2);
  };
  schedule(render, g.status === 'live' ? 3000 : g.status === 'scheduled' ? 20000 : 60000);
}

function horizonTable(g, sigma, t) {
  const st = g.state, mk = g.market || {};
  if (!st || g.S == null || mk.yesBid == null || mk.yesAsk == null || st.secondsLeft == null) return '<p class="muted small">Needs a live price and game clock.</p>';
  const rows = HORIZONS.map((h) => {
    const sec = h.sec || Math.max(st.secondsLeft, 1);
    const fair = g.ev?.fair ?? null;
    const y = profitChance({ side: 'yes', bid: mk.yesBid, ask: mk.yesAsk, state: st, S: g.S, sigma, horizon: sec, fair, catchUpSec: config.catchUpSec });
    const n = profitChance({ side: 'no', bid: 100 - mk.yesAsk, ask: 100 - mk.yesBid, state: st, S: g.S, sigma, horizon: sec, fair, catchUpSec: config.catchUpSec });
    return `<tr><td class="t">${esc(h.label)}${h.sec === config.horizon ? ' <span class="pill sig-pill">yours</span>' : ''}</td><td>${pct(y?.p)}</td><td>${pct(n?.p)}</td></tr>`;
  }).join('');
  return `<table><tr><th>Hold</th><th>${esc(t.home)}</th><th>${esc(t.away)}</th></tr>${rows}</table>`;
}

// ---------- charts (plain SVG) ----------
function downsample(arr, max = 600) {
  if (arr.length <= max) return arr;
  const step = arr.length / max; const out = [];
  for (let i = 0; i < max; i++) out.push(arr[Math.floor(i * step)]);
  out.push(arr[arr.length - 1]);
  return out;
}

function chartSvg(ticksAll, trades = []) {
  const ticks = downsample(ticksAll.filter((x) => x.yb != null || x.fair != null));
  if (ticks.length < 2) return '<p class="muted small">The chart fills in as the recorder logs prices.</p>';
  const W = 600, H = 220, pl = 28, pr = 8, pt = 8, pb = 18;
  const t0 = ticks[0].ts, t1 = ticks[ticks.length - 1].ts || t0 + 1;
  const x = (ts) => pl + ((ts - t0) / Math.max(t1 - t0, 1)) * (W - pl - pr);
  const y = (c) => pt + (1 - c / 100) * (H - pt - pb);
  const band = ticks.filter((k) => k.yb != null && k.ya != null);
  const bandPath = band.length > 1 ? `M${band.map((k) => `${x(k.ts).toFixed(1)},${y(k.ya).toFixed(1)}`).join('L')}L${band.slice().reverse().map((k) => `${x(k.ts).toFixed(1)},${y(k.yb).toFixed(1)}`).join('L')}Z` : '';
  const line = (pts) => (pts.length > 1 ? `M${pts.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join('L')}` : '');
  const mid = line(band.map((k) => [x(k.ts), y((k.yb + k.ya) / 2)]));
  const model = line(ticks.filter((k) => k.fair != null).map((k) => [x(k.ts), y(k.fair * 100)]));
  const grid = [0, 25, 50, 75, 100].map((c) => `<line x1="${pl}" x2="${W - pr}" y1="${y(c)}" y2="${y(c)}" stroke="#262932" stroke-width="1"/><text x="2" y="${y(c) + 3}">${c}</text>`).join('');
  const marks = (trades || []).filter((tr) => tr.openedAt >= t0 && tr.openedAt <= t1 + 60000).map((tr) => {
    const homeEntry = tr.side === 'yes' ? tr.entry : 100 - tr.entry;
    let s = `<circle cx="${x(Math.min(tr.openedAt, t1)).toFixed(1)}" cy="${y(homeEntry).toFixed(1)}" r="4" fill="var(--warn)"/>`;
    if (tr.status === 'closed' && tr.closedAt <= t1 + 60000) {
      const homeExit = tr.side === 'yes' ? tr.exit : 100 - tr.exit;
      s += `<line x1="${x(tr.openedAt)}" y1="${y(homeEntry)}" x2="${x(Math.min(tr.closedAt, t1))}" y2="${y(homeExit)}" stroke="var(--warn)" stroke-dasharray="3 3"/><circle cx="${x(Math.min(tr.closedAt, t1)).toFixed(1)}" cy="${y(homeExit).toFixed(1)}" r="4" fill="none" stroke="var(--warn)" stroke-width="2"/>`;
    }
    return s;
  }).join('');
  const span = (t1 - t0) / 60000;
  const tl = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}
    <path d="${bandPath}" fill="var(--band)"/>
    <path d="${mid}" fill="none" stroke="var(--mkt)" stroke-width="1.6" vector-effect="non-scaling-stroke"/>
    <path d="${model}" fill="none" stroke="var(--model)" stroke-width="2" vector-effect="non-scaling-stroke"/>
    ${marks}
    <text x="${pl}" y="${H - 4}">${tl(t0)}</text><text x="${W - pr}" y="${H - 4}" text-anchor="end">${tl(t1)}${span < 120 ? '' : ''}</text>
  </svg>`;
}

function probSvg(ticksAll) {
  const ticks = downsample(ticksAll.filter((k) => k.py != null || k.pn != null));
  if (ticks.length < 2) return '<p class="muted small">Shows up once the game is live.</p>';
  const W = 600, H = 90, pl = 28, pr = 8, pt = 6, pb = 6;
  const t0 = ticks[0].ts, t1 = ticks[ticks.length - 1].ts;
  const x = (ts) => pl + ((ts - t0) / Math.max(t1 - t0, 1)) * (W - pl - pr);
  const y = (p) => pt + (1 - p) * (H - pt - pb);
  const line = (key) => `M${ticks.filter((k) => k[key] != null).map((k) => `${x(k.ts).toFixed(1)},${y(k[key]).toFixed(1)}`).join('L')}`;
  return `<svg class="chart small" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <line x1="${pl}" x2="${W - pr}" y1="${y(config.minProb)}" y2="${y(config.minProb)}" stroke="var(--muted)" stroke-dasharray="4 4"/>
    <text x="2" y="${y(config.minProb) + 3}">${Math.round(config.minProb * 100)}</text>
    <path d="${line('py')}" fill="none" stroke="var(--model)" stroke-width="1.6" vector-effect="non-scaling-stroke"/>
    <path d="${line('pn')}" fill="none" stroke="var(--bad)" stroke-width="1.6" vector-effect="non-scaling-stroke"/>
  </svg>`;
}

function tradesTable(trades, t) {
  return `<table><tr><th>Bought</th><th>In</th><th>Out</th><th>Result</th></tr>${trades.map((tr) => {
    const who = tr.team || (t ? (tr.side === 'yes' ? t.home : t.away) : tr.side);
    const res = tr.status === 'open' ? '<span class="warn-t">open</span>' : `<span class="${tr.pnlCents > 0 ? 'good-t' : 'bad-t'}">${money(tr.pnlCents / 100)}</span>`;
    return `<tr><td class="t">${esc(who)} ×${tr.count}<div class="muted small">${new Date(tr.openedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })} · ${pct(tr.pAtEntry)}</div></td><td>${cents(tr.entry)}</td><td>${tr.exit != null ? cents(tr.exit) : '–'}</td><td>${res}</td></tr>`;
  }).join('')}</table>`;
}

// ---------- weather (NYC daily high) ----------
let wxReport = null;
async function renderWeather() {
  const out = $('#weather-out');
  if (!out.innerHTML) out.innerHTML = '<div class="card loading"><div class="spin"></div>Loading…</div>';
  let v;
  try { v = await api('/weather'); } catch (e) { out.innerHTML = errCard(e); return schedule(renderWeather, 30000); }
  if (!wxReport) wxReport = await fetch(`${DATA}weather-nyc-report.json`, { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const L = v.last;
  const closed = v.trades.filter((x) => x.status === 'closed');
  const wins = closed.filter((x) => x.pnlCents > 0).length;
  const total = closed.reduce((a, x) => a + x.pnlCents, 0) / 100;
  const clock = (t) => { const ms = Date.parse(`${L.date}T05:00:00Z`) + t * 60000; return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); };
  const rep = wxReport;
  out.innerHTML = `
    ${v.errors?.length ? `<div class="card banner small"><b>Weather feed problem:</b> ${esc(v.errors[0].msg)}</div>` : ''}
    <div class="card">
      <div class="game-h"><h2>NYC high today</h2>${L?.model ? (L.model.passed ? '<span class="pill good">Proven rules</span>' : '<span class="pill warn">Paper only: not proven</span>') : ''}</div>
      ${L ? `<div class="stats">
        <div class="stat"><div class="k">Highest so far</div><div class="v">${L.hiSoFar != null ? `${Math.round(L.hiSoFar)}°F` : '–'}</div></div>
        <div class="stat"><div class="k">Latest reading</div><div class="v">${L.latest ? `${Math.round(L.latest[1])}°F` : '–'}</div></div>
      </div>
      <p class="hint">Central Park, ${L.readings} readings since midnight (standard time). Updated ${new Date(L.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</p>
      ${wxChart(v.obs)}
      <table><tr><th>Bracket</th><th>Kalshi</th><th>Snap</th><th></th></tr>${L.brackets.map((b) => {
        const sig = L.signals.find((x) => x.ticker === b.ticker);
        return `<tr><td class="t">${esc(b.title)}</td><td>${cents(b.yb)} / ${cents(b.ya)}</td><td>${b.p == null ? '–' : pct(b.p)}</td><td>${sig ? `<span class="pill sig-pill">${sig.side === 'yes' ? 'Yes' : 'No'} ${pct(sig.p)}</span>` : ''}</td></tr>`;
      }).join('')}</table>
      <p class="hint">"Snap" is the chance the official NWS high lands in that bracket, learned from ${rep?.modelYears ? `${rep.modelYears[0].slice(0, 4)}–${rep.modelYears[1].slice(0, 4)}` : 'years of'} Central Park readings. Trades go in from ${L.model?.rules?.fromHour ?? '–'}:00 when the chance is ${pct(L.model?.rules?.minProb)}+ and beats the price by ${L.model?.rules?.minEdge ?? '–'}¢ after fees, and they're held until Kalshi settles the next morning.</p>`
      : '<p class="muted small">Waiting for the recorder\'s first weather check (once a minute).</p>'}
    </div>

    <div class="card"><h2>How it tested</h2>${rep ? wxReportHtml(rep) : '<p class="muted small">The training report appears after the weather history finishes downloading on GitHub.</p>'}</div>

    <div class="card"><h2>Weather paper trades</h2>
      <div class="stats">
        <div class="stat"><div class="k">Result</div><div class="v ${total > 0 ? 'good-t' : total < 0 ? 'bad-t' : ''}">${money(total)}</div></div>
        <div class="stat"><div class="k">Won</div><div class="v">${closed.length ? `${pct(wins / closed.length)} of ${closed.length}` : '–'}</div></div>
      </div>
      ${v.trades.length ? tradesTable(v.trades.map((x) => ({ ...x, team: `${x.team} · ${x.date}` }))) : '<p class="muted small" style="margin-top:8px">None yet. They happen on their own when a bracket clears the rules.</p>'}
    </div>`;
  schedule(renderWeather, 60000);
}

function wxReportHtml(r) {
  if (r.error) return `<p class="muted small">${esc(r.error)}</p>`;
  const b = r.best;
  const head = r.passed
    ? `<p><span class="pill good">Passed</span> On ${b.test.days} later days it never saw (${r.testRange[0]} → ${r.testRange[1]}): <b>${b.test.n} trades, ${pct(b.test.winRate)} won, ${money(b.test.dollars)}</b> at $10 a trade. Worst single trade ${money(b.test.worstDollars)}.</p>`
    : b
      ? `<p><span class="pill warn">Not passed</span> The best rules on the earlier days (${pct(b.train.winRate)} won, ${money(b.train.dollars)}) did ${pct(b.test.winRate)} and ${money(b.test.dollars)} on the later days it never saw. Paper trading keeps testing them live.</p>`
      : `<p><span class="pill warn">Not passed</span> No rules won ${pct(r.target)}+ and made money even on the earlier days. Paper trading runs on the closest candidate to keep gathering evidence.</p>`;
  return `${head}<p class="small muted">${r.marketDays} days of Kalshi prices: rules picked on ${r.trainRange[0]} → ${r.trainRange[1]}, judged on ${r.testRange[0]} → ${r.testRange[1]}.${b ? ` Rules: from ${b.rules.fromHour}:00, ${pct(b.rules.minProb)}+ chance, ${b.rules.minEdge}¢+ edge, price ${b.rules.minAsk ?? 3}–${b.rules.maxAsk}¢, ${b.rules.side && b.rules.side !== 'both' ? `${b.rules.side.toUpperCase()} only, ` : ''}up to ${b.rules.maxPerDay} a day, model trust ${Math.round((b.rules.w ?? 1) * 100)}%.` : ''}</p>
    <details><summary>Does "Snap's chance" come true?</summary><table><tr><th>Snap said</th><th>Cases</th><th>Came true</th></tr>${r.calibrationTest.filter((c) => c.n).map((c) => `<tr><td>${Math.round(c.lo * 100)}–${Math.round(c.hi * 100)}%</td><td>${c.n}</td><td>${pct(c.actual)}</td></tr>`).join('')}</table></details>`;
}

function wxChart(obs) {
  if (!obs || obs.length < 2) return '';
  const W = 600, H = 120, pl = 28, pr = 8, pt = 8, pb = 16;
  const fs = obs.map((o) => o.f), lo = Math.floor(Math.min(...fs) - 1), hi = Math.ceil(Math.max(...fs) + 1);
  const x = (t) => pl + (t / 1440) * (W - pl - pr), y = (f) => pt + (1 - (f - lo) / Math.max(hi - lo, 1)) * (H - pt - pb);
  let m = -Infinity; const maxLine = obs.map((o) => { m = Math.max(m, o.f); return `${x(o.t).toFixed(1)},${y(m).toFixed(1)}`; });
  return `<svg class="chart small" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="height:120px">
    <text x="2" y="${y(hi) + 8}">${hi}°</text><text x="2" y="${y(lo)}">${lo}°</text>
    <path d="M${obs.map((o) => `${x(o.t).toFixed(1)},${y(o.f).toFixed(1)}`).join('L')}" fill="none" stroke="var(--mkt)" stroke-width="1.6" vector-effect="non-scaling-stroke"/>
    <path d="M${maxLine.join('L')}" fill="none" stroke="var(--model)" stroke-width="1.6" stroke-dasharray="4 3" vector-effect="non-scaling-stroke"/>
  </svg><div class="legend"><span><i style="background:var(--mkt)"></i>Reading</span><span><i style="background:var(--model)"></i>Highest so far</span></div>`;
}

// ---------- paper trades ----------
async function renderTrades() {
  const out = $('#trades-out');
  out.innerHTML ||= '<div class="card loading"><div class="spin"></div>Loading…</div>';
  let d;
  try { d = await api('/trades'); } catch (e) { out.innerHTML = errCard(e); return; }
  const s = (x) => `<div class="stats">
      <div class="stat"><div class="k">Result</div><div class="v ${x.totalDollars > 0 ? 'good-t' : x.totalDollars < 0 ? 'bad-t' : ''}">${money(x.totalDollars)}</div></div>
      <div class="stat"><div class="k">Trades</div><div class="v">${x.trades}</div></div>
      <div class="stat"><div class="k">Won</div><div class="v">${x.winRate === null ? '–' : pct(x.winRate)}</div></div>
      <div class="stat"><div class="k">Fees paid</div><div class="v">${money(x.feesDollars)}</div></div></div>`;
  out.innerHTML = `
    <div class="card"><h2>Today</h2>${s(d.today)}</div>
    <div class="card"><h2>All paper trades</h2>${s(d.allTime)}<p class="hint">${d.open} open now. Paper only: no real money moves.</p></div>
    <div class="card"><h2>History</h2>${d.trades.length ? tradesTable(d.trades.map((x) => ({ ...x, team: `${x.team || x.side} · ${x.title || ''}` }))) : '<p class="muted small">No paper trades yet. They happen on their own when a live game gives a signal.</p>'}</div>
    <p class="hint" style="text-align:center"><a href="#" id="reset">Clear paper history</a></p>`;
  $('#reset').onclick = async (e) => { e.preventDefault(); if (!confirm('Clear all paper trades?')) return; await api('/reset-paper', { body: {} }); renderTrades(); };
  schedule(renderTrades, 15000);
}

// ---------- backtest ----------
async function renderTest() {
  const out = $('#test-out');
  out.innerHTML = '<div class="card loading"><div class="spin"></div>Loading recorded games…</div>';
  let games;
  try { games = (await api('/games')).games.filter((g) => g.ticks > 10); } catch (e) { out.innerHTML = trainCard() + errCard(e); bindTrain(); return; }
  const sel = store.get('btGame', 'all');
  out.innerHTML = trainCard() + `<div class="card">
      <h2>Backtest your recordings</h2>
      <p class="muted small">Replays games your recorder caught with your settings (${pct(config.minProb)}+ chance, ${config.minEdgeCents}¢+ edge, ${config.maxSpreadCents}¢ max spread) and shows what each holding time would have made after fees.</p>
      <div class="field"><select id="bt-game"><option value="all">All recorded games (${games.length})</option>${games.map((g) => `<option value="${esc(g.id)}" ${sel === g.id ? 'selected' : ''}>${esc(g.title)} · ${g.status}</option>`).join('')}</select></div>
      <button class="primary" id="bt-run" style="padding:10px 16px" ${games.length ? '' : 'disabled'}>Run</button>
    </div><div id="bt-out">${games.length ? '' : '<div class="card empty muted">Nothing recorded yet. Leave the recorder running through a game (Monday Night Football works) and come back.</div>'}</div>`;
  bindTrain();
  $('#bt-run').onclick = async () => {
    const choice = $('#bt-game').value; store.set('btGame', choice);
    const list = choice === 'all' ? games : games.filter((g) => g.id === choice);
    const res = $('#bt-out');
    res.innerHTML = '<div class="card loading"><div class="spin"></div>Replaying…</div>';
    let total = null; let used = 0;
    for (const g of list) {
      const d = await api(`/game/${encodeURIComponent(g.id)}`).catch(() => null);
      if (!d || d.game.S == null) continue;
      const ticks = d.ticks.filter((k) => k.status === 'live' || k.status === 'finished').map((k) => ({ ts: k.ts, yb: k.yb, ya: k.ya, st: { status: k.status, lead: k.hp - k.ap, secondsLeft: k.sl, possession: k.poss, yardsToGoal: k.ytg, down: k.down, home: { pts: k.hp }, away: { pts: k.ap } } }));
      if (ticks.length < 5) continue;
      const homeWon = d.game.homeWon === null || d.game.homeWon === undefined ? null : !!d.game.homeWon;
      const r = backtestGame(ticks, { S: d.game.S, sigma: d.sigma, homeWon }, config);
      total = total ? Object.fromEntries(Object.keys(r).map((h) => [h, addSummaries(total[h], r[h])])) : r;
      used++;
      await new Promise((ok) => setTimeout(ok, 0));
    }
    if (!total) { res.innerHTML = '<div class="card muted">Not enough live data in those games yet.</div>'; return; }
    const best = HORIZONS.reduce((b, h) => (total[h.sec].trades && (!b || total[h.sec].totalDollars > total[b].totalDollars) ? h.sec : b), null);
    res.innerHTML = `<div class="card"><h2>${used} game${used === 1 ? '' : 's'}</h2>
      <table><tr><th>Hold</th><th>Trades</th><th>Won</th><th>¢/contract</th><th>Result</th></tr>
      ${HORIZONS.map((h) => { const s = total[h.sec]; return `<tr><td class="t">${esc(h.label)}${h.sec === best && s.totalDollars > 0 ? ' <span class="pill sig-pill">best</span>' : ''}</td><td>${s.trades}</td><td>${s.winRate === null ? '–' : pct(s.winRate)}</td><td>${s.avgCentsPerContract ?? '–'}</td><td class="${s.totalDollars > 0 ? 'good-t' : s.totalDollars < 0 ? 'bad-t' : ''}">${money(s.totalDollars)}</td></tr>`; }).join('')}
      </table>
      <p class="hint">At $${config.stakeDollars} a trade, one position at a time per game. A few games is a small sample: trust it after many, not one.</p></div>`;
  };
}

// ---------- training on past games ----------
const hold = (h) => (h === 0 ? 'to the end' : h === 120 ? '2 min' : h === 300 ? '5 min' : `${h}s`);

function trainCard() {
  const tr = config.trained;
  return `<div class="card">
    <h2>Train on past games</h2>
    <p class="muted small">Replays this season's NFL games: Kalshi's minute-by-minute prices lined up with every play. Snap tunes the model on the earlier weeks, then checks it on the later weeks it never saw, and looks for a threshold where trades really win ${pct(0.85)} of the time and still make money after fees.</p>
    ${tr ? `<p class="small"><span class="pill good">In use</span> Trained ${new Date(tr.at).toLocaleDateString()} on ${tr.games} games · hold ${esc(hold(tr.horizon))} · ${pct(tr.threshold)}+ · checked ${pct(tr.testWin)} wins on unseen weeks</p>` : ''}
    <div class="row"><button class="primary" id="tr-run" style="padding:10px 16px">Train</button><span id="tr-msg" class="small muted" style="align-self:center"></span></div>
    <div id="tr-out"></div>
  </div>`;
}

function bindTrain() {
  const btn = $('#tr-run');
  if (!btn) return;
  btn.onclick = async () => {
    const msg = $('#tr-msg'), res = $('#tr-out');
    btn.disabled = true; msg.textContent = 'Loading past games…'; res.innerHTML = '';
    let doc;
    try {
      const idx = await fetch(`${DATA}index.json`, { cache: 'no-cache' }).then((r) => r.json());
      const season = Math.max(...idx.seasons);
      doc = await fetch(`${DATA}history-${season}.json`, { cache: 'no-cache' }).then((r) => r.json());
    } catch (e) { msg.innerHTML = '<span class="bad-t">No past-game data yet. It builds weekly on GitHub (Actions → "Season history").</span>'; btn.disabled = false; return; }
    if (!doc.games?.length) { msg.textContent = 'No games in the data yet.'; btn.disabled = false; return; }
    const w = new Worker(new URL('./train-worker.js', import.meta.url), { type: 'module' });
    const phone = /Android|iPhone|iPad/i.test(navigator.userAgent);
    w.postMessage({ games: doc.games, target: 0.85, sampleEvery: phone ? 2 : 1 });
    w.onmessage = (e) => {
      if (e.data.type === 'progress') { msg.textContent = `${Math.round(e.data.f * 100)}% · ${e.data.text}`; return; }
      w.terminate(); btn.disabled = false;
      if (e.data.type === 'error') { msg.innerHTML = `<span class="bad-t">${esc(e.data.message)}</span>`; return; }
      msg.textContent = '';
      showTraining(e.data.result, doc);
    };
  };
}

function showTraining(r, doc) {
  const res = $('#tr-out');
  const calTable = (rows) => `<table><tr><th>Snap said</th><th>Trades</th><th>Came true</th><th>¢ each</th></tr>${rows.filter((c) => c.n).map((c) => `<tr><td>${Math.round(c.lo * 100)}–${Math.round(c.hi * 100)}%</td><td>${c.n}</td><td class="${c.actual >= c.lo - 0.03 ? 'good-t' : 'bad-t'}">${pct(c.actual)}</td><td class="${c.avgCents > 0 ? 'good-t' : 'bad-t'}">${c.avgCents.toFixed(1)}</td></tr>`).join('')}</table>`;
  const block = (x) => `<details ${r.best === x ? 'open' : ''}><summary>Hold ${esc(hold(x.horizon))}${r.best === x ? ' <span class="pill sig-pill">best</span>' : ''}</summary>
      <p class="small muted">Tuned: trust in model ${Math.round(x.modelWeight * 100)}%, market catch-up ${x.catchUpSec}s, margin spread ${x.sigma}.</p>
      ${x.pick ? `<p class="small">Earlier weeks, trading at ${pct(x.pick.threshold)}+: ${x.pick.n} trades, won <b>${pct(x.pick.winRate)}</b>, ${money(x.pick.dollars)}.<br>Unseen weeks, same settings: ${x.sim.trades} trades, won <b class="${x.sim.winRate >= 0.8 ? 'good-t' : 'bad-t'}">${pct(x.sim.winRate)}</b>, <b class="${x.sim.totalDollars > 0 ? 'good-t' : 'bad-t'}">${money(x.sim.totalDollars)}</b> at $${DEFAULT_CONFIG.stakeDollars} a trade.</p>`
        : '<p class="small bad-t">No threshold reached 85% wins with a profit, even on the weeks it tuned on.</p>'}
      <p class="small muted" style="margin-top:8px">Unseen weeks, after calibration:</p>${calTable(x.calibration)}
    </details>`;
  res.innerHTML = `
    <p class="small" style="margin-top:10px">${r.games} games${doc.fake ? ' <span class="pill warn">TEST DATA</span>' : ''}: tuned on weeks 1–${r.cutWeek} (${r.trainGames}), checked on weeks ${r.cutWeek + 1}–${r.lastWeek} (${r.testGames}).</p>
    ${r.best
      ? `<div class="card signal" style="margin:10px 0"><b>Found one.</b> <p class="small">Hold ${esc(hold(r.best.horizon))}, trade at ${pct(r.best.pick.threshold)}+. On weeks it never saw: ${r.best.sim.trades} trades, ${pct(r.best.sim.winRate)} won, ${money(r.best.sim.totalDollars)}. Still a small sample: paper trade it before trusting it.</p>
         <button class="primary" id="tr-use" style="padding:10px 16px">Use these settings</button></div>`
      : `<div class="card banner" style="margin:10px 0"><b>No honest 85% setting yet.</b><p class="small muted">Nothing hit 85% wins and stayed profitable on the weeks it never saw. That usually means Kalshi's prices already reflect what the model knows. Snap stays on its current settings; try again as more weeks come in.</p></div>`}
    ${r.results.map(block).join('')}
    <p class="hint">Minute-by-minute prices can only test holds of 2 minutes or longer. Shorter holds get tested from your own recordings below.</p>`;
  if ($('#tr-use')) $('#tr-use').onclick = async () => {
    const b = r.best;
    try {
      config = await api('/config', { body: {
        horizon: b.horizon, minProb: b.pick.threshold, catchUpSec: b.catchUpSec, modelWeight: b.modelWeight, calA: b.calA, calB: b.calB, sigma: { nfl: b.sigma },
        trained: { at: Date.now(), games: r.games, season: doc.season, horizon: b.horizon, threshold: b.pick.threshold, testWin: b.sim.winRate, testDollars: b.sim.totalDollars },
      } });
      $('#tr-use').outerHTML = '<span class="good-t">Saved. Paper trading now uses these.</span>';
    } catch (e) { alert(e.message); }
  };
}

// ---------- settings ----------
async function renderSettings() {
  const out = $('#settings-out');
  let cfg;
  try { cfg = await api('/config'); config = cfg; } catch (e) { out.innerHTML = setupCard(false) + errCard(e); bindSetup(out); return; }
  const range = (id, label, val, min, max, step, fmt) => `<div class="field"><label>${label}<b id="${id}-v">${fmt(val)}</b></label><input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${val}"></div>`;
  out.innerHTML = `
    <div class="card"><h2>Trading rules</h2>
      <div class="toggle"><span>Paper trading</span><input type="checkbox" id="s-paper" ${cfg.paper ? 'checked' : ''}></div>
      <div class="field"><label>Holding time</label><div class="horizons">${HORIZONS.map((h) => `<button class="chip ${h.sec === cfg.horizon ? 'on' : ''}" data-h="${h.sec}">${esc(h.label)}</button>`).join('')}</div></div>
      ${range('s-prob', 'Only trade at this chance of profit or higher', cfg.minProb, 0.5, 0.95, 0.01, (v) => `${Math.round(v * 100)}%`)}
      ${range('s-edge', 'Model must beat the price by (after costs)', cfg.minEdgeCents, 0, 15, 1, (v) => `${v}¢`)}
      ${range('s-spread', 'Skip if buy/sell gap is wider than', cfg.maxSpreadCents, 1, 10, 1, (v) => `${v}¢`)}
      ${range('s-stake', 'Paper dollars per trade', cfg.stakeDollars, 1, 200, 1, (v) => `$${v}`)}
      ${range('s-cool', 'Wait between trades in a game', cfg.cooldownSec, 0, 600, 15, (v) => `${v}s`)}
      ${range('s-catch', 'Assume the market closes a gap with the model within about', cfg.catchUpSec, 15, 900, 15, (v) => `${v}s`)}
      ${range('s-cap', 'Stop for the day after losing', cfg.dailyLossCapDollars, 5, 1000, 5, (v) => `$${v}`)}
      <div class="toggle"><span>NFL</span><input type="checkbox" id="s-nfl" ${cfg.sports.nfl ? 'checked' : ''}></div>
      <div class="toggle"><span>College football</span><input type="checkbox" id="s-ncaaf" ${cfg.sports.ncaaf ? 'checked' : ''}></div>
      <div class="toggle"><span>NYC weather paper trading</span><input type="checkbox" id="s-wx" ${cfg.weather?.paper !== false ? 'checked' : ''}></div>
      <div class="row"><button class="primary" id="s-save" style="padding:10px 16px">Save</button><span id="s-msg" class="small muted" style="align-self:center"></span></div>
    </div>

    ${cfg.trained ? `<div class="card"><h2>Trained settings</h2><p class="small muted">From ${cfg.trained.games} past games (${new Date(cfg.trained.at).toLocaleDateString()}): trust in model ${Math.round((cfg.modelWeight ?? 1) * 100)}%, calibration on.</p><button class="ghost" id="s-untrain">Go back to the untrained model</button></div>` : ''}

    <div class="card"><h2>Real money</h2>
      ${cfg.unlocked
        ? `<p><span class="pill warn">Unlocked</span></p><p class="small muted">${cfg.realTradingAvailable ? '' : 'Real-money trading isn\'t built into Snap yet. When it is, the switch shows up here, using your own Kalshi API keys with hard limits.'}</p><button class="ghost" id="s-lock">Lock again</button>`
        : `<p class="small muted">Snap paper trades only. Enter the password to unlock real money for when it's added.</p><div class="row"><input id="s-pw" type="password" placeholder="Password" autocomplete="off"><button class="primary" id="s-unlock">Unlock</button></div><p id="s-pwmsg" class="small"></p>`}
    </div>

    ${setupCard(false)}

    <div class="card"><h2>How Snap works</h2>
      <details><summary>The model</summary><p class="small muted">Each moment, Snap works out the home team's chance to win from the score, time left, who has the ball, field position and down, plus a pregame line read from Kalshi's own price before kickoff. It's the classic live win-probability formula used in football analytics. It's a starting point, not a crystal ball.</p></details>
      <details><summary>Chance of profit</summary><p class="small muted">For your holding time, Snap asks: if the market moves the way the model expects, how likely is it that you could sell back for more than you paid, after the gap between buy and sell prices and Kalshi's fee both ways? Very short holds almost never clear those costs.</p></details>
      <details><summary>Why speed matters</summary><p class="small muted">Pros trade these markets with direct data feeds and servers next to the exchange. Snap uses Kalshi's public game feed and checks every 2 seconds, so it will usually be a step behind on big plays. The recorder and backtest are there to show whether any signal still makes money after that.</p></details>
      <details><summary>NY and legal note</summary><p class="small muted">Kalshi sports contracts are in active court fights in New York and other states, and access can change. In New York they're limited to 21+. Snap is a study tool; it isn't financial advice.</p></details>
    </div>`;
  let horizon = cfg.horizon;
  out.querySelectorAll('[data-h]').forEach((b) => (b.onclick = () => { horizon = Number(b.dataset.h); out.querySelectorAll('[data-h]').forEach((x) => x.classList.toggle('on', x === b)); }));
  const fmts = { 's-prob': (v) => `${Math.round(v * 100)}%`, 's-edge': (v) => `${v}¢`, 's-spread': (v) => `${v}¢`, 's-stake': (v) => `$${v}`, 's-cool': (v) => `${v}s`, 's-catch': (v) => `${v}s`, 's-cap': (v) => `$${v}` };
  for (const [id, f] of Object.entries(fmts)) $(`#${id}`).oninput = (e) => { $(`#${id}-v`).textContent = f(Number(e.target.value)); };
  $('#s-save').onclick = async () => {
    $('#s-msg').textContent = 'Saving…';
    try {
      config = await api('/config', { body: {
        paper: $('#s-paper').checked, horizon,
        minProb: Number($('#s-prob').value), minEdgeCents: Number($('#s-edge').value), maxSpreadCents: Number($('#s-spread').value),
        stakeDollars: Number($('#s-stake').value), cooldownSec: Number($('#s-cool').value), dailyLossCapDollars: Number($('#s-cap').value), catchUpSec: Number($('#s-catch').value),
        sports: { nfl: $('#s-nfl').checked, ncaaf: $('#s-ncaaf').checked },
        weather: { paper: $('#s-wx').checked },
      } });
      await api('/refresh', { body: {} });
      $('#s-msg').textContent = 'Saved';
    } catch (e) { $('#s-msg').innerHTML = `<span class="bad-t">${esc(e.message)}</span>`; }
  };
  if ($('#s-unlock')) $('#s-unlock').onclick = async () => {
    try { config = await api('/config', { body: { unlockPassword: $('#s-pw').value } }); renderSettings(); }
    catch (e) { $('#s-pwmsg').innerHTML = `<span class="bad-t">${esc(e.status === 403 ? 'Wrong password' : e.message)}</span>`; }
  };
  if ($('#s-untrain')) $('#s-untrain').onclick = async () => { config = await api('/config', { body: { resetTraining: true } }); renderSettings(); };
  if ($('#s-lock')) $('#s-lock').onclick = async () => { config = await api('/config', { body: { lock: true } }); renderSettings(); };
  bindSetup(out);
}

if ('serviceWorker' in navigator && location.protocol === 'https:' && !/appassets\.androidplatform\.net/.test(location.host)) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
render();
