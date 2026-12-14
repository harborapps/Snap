// How much each trade risks. Starts at the base and adds `step` dollars for
// every `per` dollars of profit so far ($10 → $12 after $10 profit, $14 after
// $20 ...). If profit falls, the stake falls with it, never below the base.
// Capped so one trade can't be bigger than a thin market can take.
export const STAKE_DEFAULTS = { base: 10, step: 2, per: 10, max: 50 };

export function stakeFor(profitDollars, rules = {}) {
  const { base, step, per, max } = { ...STAKE_DEFAULTS, ...rules };
  const steps = Math.floor(Math.max(0, profitDollars) / per);
  return Math.min(max, base + step * steps);
}

/**
 * Replay trades in time order with a growing stake. Each trade's profit is
 * scaled from its $10 test size. Trades only count toward the stake once
 * settled (the next day for weather).
 * trades: [{ date, pnlCents (at $10) , won }]
 */
export function replayWithStake(trades, rules = {}) {
  const sorted = [...trades].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let settled = 0, pending = 0, day = null, peak = 0, maxDrop = 0;
  const out = [];
  for (const t of sorted) {
    if (t.date !== day) { settled += pending; pending = 0; day = t.date; }
    const stake = stakeFor(settled, rules);
    const pnl = (t.pnlCents / 100) * (stake / 10);
    pending += pnl;
    out.push({ ...t, stake, pnlDollars: Math.round(pnl * 100) / 100 });
    const total = settled + pending;
    peak = Math.max(peak, total);
    maxDrop = Math.max(maxDrop, peak - total);
  }
  const total = settled + pending;
  return { trades: out, totalDollars: Math.round(total * 100) / 100, finalStake: stakeFor(total, rules), maxDropDollars: Math.round(maxDrop * 100) / 100 };
}
