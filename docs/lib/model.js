// Snap's math. Pure functions, no network, so they run the same in the
// Cloudflare Worker, in Node tests, and in the app.
//
// Win chance (home team) is the classic "normal margin" model used for live
// football win probability (Stern 1991, Winston): the rest of the game's
// scoring margin is roughly normal, with a mean of the expected margin still
// to come and a spread that shrinks with the time left.
//
//   P(home wins) = Phi( (lead + S*f + possession) / (sigma * sqrt(f)) )
//
//   lead        home points minus away points right now
//   f           fraction of regulation left (seconds left / 3600)
//   S           how many points better the home team is over a full game.
//               Read from the market itself the first time Snap sees the game
//               (before kickoff if possible), then held fixed.
//   possession  expected points of the current drive for whoever has the
//               ball, from field position and down when the feed gives them
//   sigma       how much a full game's margin varies (NFL ~13.5, college ~16)
//
// It is a starting model, not a finished one: the recorder logs every price
// and play so the backtest can show whether it actually beats the market.

export const SPORTS = {
  nfl:   { label: 'NFL',     competition: 'Pro Football',     series: 'KXNFLGAME',   sigma: 13.45 },
  ncaaf: { label: 'College', competition: 'College Football', series: 'KXNCAAFGAME', sigma: 16.0 },
};

export const GAME_SECONDS = 3600;

// ---------- normal distribution ----------
export function phi(x) {
  // Abramowitz-Stegun 7.1.26 via erf, |error| < 1.5e-7
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

export function phiInv(p) {
  // Acklam's rational approximation, relative error < 1.2e-9
  p = Math.min(Math.max(p, 1e-9), 1 - 1e-9);
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425, hi = 1 - lo;
  let q, r;
  if (p < lo) { q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > hi) { q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  q = p - 0.5; r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// ---------- Kalshi fees ----------
/** Standard Kalshi taker fee in cents for `count` contracts at `priceCents`: round up(0.07 * C * P * (1-P)). */
export function takerFeeCents(priceCents, count = 1, rate = 0.07) {
  const p = priceCents / 100;
  if (p <= 0 || p >= 1 || count <= 0) return 0;
  return Math.ceil(rate * count * p * (1 - p) * 100 - 1e-9);
}
/** Fee per contract when trading `count` at once (rounding spreads out over bigger orders). */
export const feePerContract = (priceCents, count = 10) => takerFeeCents(priceCents, count) / count;

// ---------- reading Kalshi's live game data ----------
const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const first = (o, ...keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return null; };

/** "12:34" or "0:07.3" → seconds */
export function clockToSeconds(s) {
  if (s === null || s === undefined) return null;
  if (typeof s === 'number') return s;
  const m = String(s).match(/(\d{1,2}):(\d{2})(?:\.\d+)?/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function periodFromText(t) {
  if (!t) return null;
  const s = String(t);
  if (/\bOT\b|overtime/i.test(s)) return 5;
  let m = s.match(/\bQ([1-4])\b/i) || s.match(/\b([1-4])(?:st|nd|rd|th)\s*(?:Q|qtr|quarter)\b/i);
  if (m) return Number(m[1]);
  if (/half\s*time|halftime|\bHT\b/i.test(s)) return 2.5;
  return null;
}

const DOWNS = { '1st': 1, '2nd': 2, '3rd': 3, '4th': 4 };

/**
 * Pull down, distance and field position from text like
 * "3rd & 4 at NYG 22", "1st and Goal on the KC 3", "2nd & 10 at 50".
 * Returns { down, toGo, side, yard } or null.
 */
export function parseDownDistance(text) {
  if (!text) return null;
  const m = String(text).match(/\b(1st|2nd|3rd|4th)\s*(?:&|and)\s*(goal|\d{1,2})\b(?:\s*(?:at|on)\s*(?:the\s*)?(?:([A-Z]{2,4})\s*)?(\d{1,2}))?/i);
  if (!m) return null;
  return {
    down: DOWNS[m[1].toLowerCase()],
    toGo: /goal/i.test(m[2]) ? null : Number(m[2]),
    goal: /goal/i.test(m[2]),
    side: m[3] ? m[3].toUpperCase() : null,
    yard: m[4] ? Number(m[4]) : null,
  };
}

/**
 * Turn one Kalshi live_data entry (football) into the game state Snap uses.
 * Kalshi documents only a few football fields, so this reads them
 * defensively and falls back to the text fields. The recorder keeps raw
 * samples (see /raw) so the parser can be tightened against real games.
 */
export function parseFootball(live) {
  const d = (live && (live.details || live)) || {};
  const status = String(first(d, 'status', 'game_status') || 'none').toLowerCase();
  const texts = [d.sub_title, d.widgetLiveText, d.tileLiveText, d.last_play, d.clock_text].filter(Boolean).map(String);
  const allText = texts.join(' · ');

  let period = num(first(d, 'round', 'period', 'quarter'));
  if (period === null) for (const t of texts) { period = periodFromText(t); if (period !== null) break; }
  let clock = clockToSeconds(first(d, 'clock', 'game_clock', 'time_left', 'round_time_left', 'final_round_time_left'));
  if (clock === null) for (const t of [d.sub_title, d.widgetLiveText, d.tileLiveText]) { clock = clockToSeconds(t); if (clock !== null) break; }

  const halftime = period === 2.5 || /half\s*time|halftime/i.test(allText);
  let secondsLeft = null;
  if (status === 'finished') secondsLeft = 0;
  else if (halftime) secondsLeft = 1800;
  else if (period !== null && clock !== null) secondsLeft = period >= 5 ? Math.max(clock, 1) : (4 - period) * 900 + clock;
  else if (period !== null) secondsLeft = Math.max(0, (4 - period) * 900 + 450);

  let dd = null;
  for (const t of [d.last_play, d.sub_title, d.widgetLiveText, d.tileLiveText, d.down_distance]) { dd = parseDownDistance(t); if (dd) break; }
  const down = num(first(d, 'down')) ?? dd?.down ?? null;

  const home = { name: first(d, 'home_name') || '', short: first(d, 'home_short_name') || '', abbr: String(first(d, 'home_abbreviation') || '').toUpperCase(), pts: num(first(d, 'home_points', 'home_score')) ?? 0 };
  const away = { name: first(d, 'away_name') || '', short: first(d, 'away_short_name') || '', abbr: String(first(d, 'away_abbreviation') || '').toUpperCase(), pts: num(first(d, 'away_points', 'away_score')) ?? 0 };
  const possession = ['home', 'away'].includes(String(d.possession).toLowerCase()) ? String(d.possession).toLowerCase() : null;

  // yards from the end zone the team with the ball is driving toward
  let yardsToGoal = num(first(d, 'yards_to_goal', 'yardline_100'));
  if (yardsToGoal === null && dd?.yard != null) {
    if (dd.yard === 50) yardsToGoal = 50;
    else if (dd.side && possession) {
      const ownAbbr = possession === 'home' ? home.abbr : away.abbr;
      yardsToGoal = dd.side === ownAbbr ? 100 - dd.yard : dd.yard;
    }
  }

  return {
    status: status === 'live' || status === 'finished' ? status : (secondsLeft !== null && secondsLeft < GAME_SECONDS ? 'live' : status),
    period, clock, secondsLeft, halftime,
    home, away, lead: home.pts - away.pts,
    possession, down, toGo: dd?.toGo ?? num(first(d, 'distance', 'yards_to_go')), yardsToGoal,
    lastPlay: d.last_play ? String(d.last_play) : '',
    text: allText.slice(0, 200),
    delayed: !!d.live_data_delayed,
    winner: first(d, 'winner'),
  };
}

// ---------- expected points of the drive ----------
const DOWN_ADJ = { 1: 0, 2: -0.35, 3: -0.9, 4: -1.6 };
/** Rough expected points for the team with the ball (straight-line fit to NFL EP curves). */
export function expectedPoints(yardsToGoal, down) {
  if (yardsToGoal === null || yardsToGoal === undefined) return 0.9; // unknown spot ≈ average drive start
  const y = Math.min(99, Math.max(1, yardsToGoal));
  return 6.1 - 0.069 * y + (DOWN_ADJ[down] ?? 0);
}

/** Expected points still to come from the current possession, home-positive. */
export function possessionEdge(state) {
  if (!state.possession || state.halftime) return 0;
  const ep = expectedPoints(state.yardsToGoal, state.down);
  return state.possession === 'home' ? ep : -ep;
}

// ---------- the win chance ----------
export function fractionLeft(secondsLeft) {
  if (secondsLeft === null || secondsLeft === undefined) return 1;
  return Math.max(secondsLeft, 0) / GAME_SECONDS;
}

/** Home win chance (0..1). `S` = home strength in points over a full game. */
export function winProb({ lead, secondsLeft, S = 0, edge = 0, sigma = 13.45 }) {
  const f = fractionLeft(secondsLeft);
  if (f <= 0) return lead > 0 ? 1 : lead < 0 ? 0 : 0.5;
  const sd = sigma * Math.sqrt(f);
  // +0.5 continuity: a tie isn't a home win, but it isn't a loss either (OT ≈ coin flip)
  const mean = lead + S * f + edge;
  return (phi((mean + 0.5) / sd) + phi((mean - 0.5) / sd)) / 2;
}

/** Read the home team's full-game strength S out of a market price, given the state. */
export function strengthFromPrice(pHome, { lead = 0, secondsLeft = GAME_SECONDS, edge = 0, sigma = 13.45 } = {}) {
  const f = Math.max(fractionLeft(secondsLeft), 0.02);
  // solve winProb(S) = pHome by bisection (winProb rises with S)
  let lo = -60, hi = 60;
  for (let i = 0; i < 44; i++) {
    const mid = (lo + hi) / 2;
    if (winProb({ lead, secondsLeft: f * GAME_SECONDS, S: mid, edge, sigma }) < pHome) lo = mid; else hi = mid;
  }
  return Math.max(-30, Math.min(30, (lo + hi) / 2));
}

// ---------- "will this be in profit in H seconds?" ----------
/**
 * Chance that a contract bought now can be sold back at a profit after
 * `horizon` seconds, if the market keeps tracking Snap's model.
 *
 * side 'yes' = home team's contract, 'no' = the other side.
 * Entry is at the ask now; exit is at the bid later (same spread as now),
 * and taker fees are paid both ways. So a 5-second trade has to beat the
 * spread plus two fees in 5 seconds, which this shows is almost never likely.
 */
export const CATCH_UP_SEC = 180;

export function profitChance({ side, bid, ask, state, S, sigma, horizon, count = 10, fair = null, catchUpSec = CATCH_UP_SEC }) {
  if (bid == null || ask == null || ask <= 0 || ask >= 100) return null;
  const secondsLeft = state.secondsLeft ?? GAME_SECONDS;
  const spread = Math.max(ask - bid, 1);
  const costs = feePerContract(ask, count) + feePerContract(Math.max(1, Math.min(99, ask)), count);
  // the home-team fair price we'd need later for the exit bid to clear entry + costs
  let needYesFair = side === 'yes' ? (ask + spread / 2 + costs) / 100 : 1 - (ask + spread / 2 + costs) / 100;
  const h = Math.min(Math.max(horizon, 1), secondsLeft);
  // The market doesn't jump to the model's price. Assume it follows the game
  // like the model does, but only closes part of today's disagreement within
  // the hold: 1 - e^(-h / catchUpSec). The rest of the gap is still there at exit.
  if (fair !== null) {
    const yesMid = side === 'yes' ? (bid + ask) / 200 : 1 - (bid + ask) / 200;
    const closed = 1 - Math.exp(-h / Math.max(catchUpSec, 1));
    needYesFair += (1 - closed) * (fair - yesMid);
  }
  if (needYesFair >= 1 && side === 'yes') return { p: 0, needFair: 1, costs, spread };
  if (needYesFair <= 0 && side === 'no') return { p: 0, needFair: 0, costs, spread };

  const tLater = secondsLeft - h;
  const fLater = fractionLeft(tLater);
  const fStep = h / GAME_SECONDS;
  const edgeNow = possessionEdge(state);
  // margin needed later so that winProb(later) hits the target (edge assumed spent by then for long horizons)
  const edgeLater = h >= 90 ? 0 : edgeNow * (1 - h / 90);
  let lo = -80, hi = 80;
  for (let i = 0; i < 44; i++) {
    const mid = (lo + hi) / 2;
    if (winProb({ lead: mid, secondsLeft: tLater, S, edge: edgeLater, sigma }) < needYesFair) lo = mid; else hi = mid;
  }
  const leadNeeded = (lo + hi) / 2;
  // scoring between now and then: mean S*fStep plus the drive in progress, spread sigma*sqrt(fStep)
  const driveShare = Math.min(1, h / 90);
  const meanLeadLater = state.lead + S * fStep + edgeNow * driveShare;
  const sdStep = Math.max(sigma * Math.sqrt(fStep), 0.25);
  let pHomeUp = 1 - phi((leadNeeded - meanLeadLater) / sdStep);
  const p = side === 'yes' ? pHomeUp : 1 - pHomeUp;
  return { p: Math.max(0, Math.min(1, p)), needFair: needYesFair, costs, spread };
}

/** Full read of one moment: fair price, edge vs. market and profit chance for both sides. */
export function evaluate({ state, market, S, sigma, horizon, count = 10, catchUpSec = CATCH_UP_SEC, modelWeight = 1 }) {
  const raw = winProb({ lead: state.lead, secondsLeft: state.secondsLeft, S, edge: possessionEdge(state), sigma });
  const yesBid = market.yesBid, yesAsk = market.yesAsk;
  // How much to trust the model over the market (training picks this). 1 = all model.
  const mid = yesBid != null && yesAsk != null ? (yesBid + yesAsk) / 200 : raw;
  const fair = modelWeight * raw + (1 - modelWeight) * mid;
  const noBid = yesAsk != null ? 100 - yesAsk : null, noAsk = yesBid != null ? 100 - yesBid : null;
  const yes = profitChance({ side: 'yes', bid: yesBid, ask: yesAsk, state, S, sigma, horizon, count, fair, catchUpSec });
  const no = profitChance({ side: 'no', bid: noBid, ask: noAsk, state, S, sigma, horizon, count, fair, catchUpSec });
  const fairC = fair * 100;
  return {
    fair, rawFair: raw,
    yes: yes && { ...yes, ask: yesAsk, bid: yesBid, edgeCents: fairC - yesAsk - yes.costs },
    no: no && { ...no, ask: noAsk, bid: noBid, edgeCents: (100 - fairC) - noAsk - no.costs },
  };
}

// ---------- calibration ----------
const logit = (p) => Math.log(Math.max(1e-6, Math.min(1 - 1e-6, p)) / (1 - Math.max(1e-6, Math.min(1 - 1e-6, p))));
/** Map the model's raw chance onto what actually happened in past games: 1/(1+e^-(a·logit(p)+b)). */
export const calibrated = (p, a = 1, b = 0) => (p === null || p === undefined ? p : 1 / (1 + Math.exp(-(a * logit(p) + b))));

/** Fit a and b (Platt scaling) by gradient descent on [{p, win}] samples. */
export function fitCalibration(samples, iters = 300, lr = 0.5) {
  if (samples.length < 20) return { a: 1, b: 0 };
  let a = 1, b = 0;
  const xs = samples.map((s) => logit(s.p)), ys = samples.map((s) => (s.win ? 1 : 0));
  for (let k = 0; k < iters; k++) {
    let ga = 0, gb = 0;
    for (let i = 0; i < xs.length; i++) { const q = 1 / (1 + Math.exp(-(a * xs[i] + b))); ga += (q - ys[i]) * xs[i]; gb += q - ys[i]; }
    a -= (lr * ga) / xs.length; b -= (lr * gb) / xs.length;
  }
  return { a, b };
}
