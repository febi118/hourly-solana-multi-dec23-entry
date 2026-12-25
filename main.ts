// Hourly Solana multi-asset momentum bot (make.fun solana-bars-1h replay).
//
// Idea, in one line: every 6 hourly bars, rank the 7 assets by a blended
// multi-horizon momentum score, hold only the top few whose trend is actually
// positive, size them by inverse volatility under a hard per-asset cap, and
// sit in cash when nothing is trending up. The final window is only 72 hours
// and is unknown at entry time, so every parameter below is a round,
// textbook-style number chosen a priori -- nothing is fitted to the dev
// window, and the bot must beat an equal-weight buy-and-hold, which means
// avoiding downtrends matters as much as catching uptrends.
//
// Parameters and why:
// - Horizons 6h/12h/24h weighted 0.45/0.35/0.20: on a 72-bar window a pure
//   24h lookback reacts too slowly and a pure 6h lookback is mostly noise;
//   the blend leans recent without chasing single-bar spikes. Horizons with
//   no data yet (early bars, no warm-up) are dropped and weights renormalised.
// - Volatility penalty 0.25 * hourly sigma * sqrt(12): meme tokens
//   (FARTCOIN/POPCAT/WIF) routinely move several percent an hour; ranking on
//   raw return alone would always pick the wildest coin. The penalty puts
//   the score roughly in "12h return per unit of typical 12h noise" terms.
// - Trend filter: an asset whose 6h AND 12h returns are both negative is
//   excluded outright, and the blended score must clear +0.4%: a round trip
//   costs ~30 bps in fee+slippage, so a weaker signal cannot pay for its
//   own trading, and in a falling market weak positive blips are usually
//   bounces inside a downtrend, not new uptrends.
// - Top 4 of 7, per-asset cap 24% of equity (just under the 25% harness
//   cap, leaving headroom for the 1-bar fill latency): concentration enough
//   to differ from buy-and-hold, diversified enough that one coin cannot
//   sink the book. Total exposure scales with breadth -- 4 qualifiers ~96%
//   invested, 1 qualifier 24%, none = all cash -- so a broad selloff
//   automatically de-risks instead of forcing money into falling assets.
// - Inverse-volatility sizing within the cap, no redistribution of capped
//   weight: calmer assets (SOL/WETH/JITOSOL) get more, wild ones less, and
//   leftover weight stays as cash rather than piling into the next coin.
// - Rebalance every 6 bars with a 3.5%-of-equity no-trade band: hourly
//   rebalancing would bleed ~30 bps per round trip on noise; 6h matches the
//   shortest momentum horizon. The band skips cosmetic trims.
// - Stop-loss at -8% from cost, checked every bar: with a 25% max-drawdown
//   guardrail and 24% positions, one coin gapping down is the main way to
//   fail; -8% cuts it while staying well outside normal hourly noise for
//   the calmer assets. No take-profit: winners are trimmed by rebalancing.
// - Slippage tolerance 250 bps: wide enough that a normal hourly move does
//   not refuse the order (a refused exit is worse than a mediocre fill),
//   tight enough to refuse a truly broken print.
// - Minimum-trades guardrail: the rules require >= 8 trades. If by bar 48
//   of the scored window fewer than 8 orders have been sent (e.g. a long
//   all-cash stretch, or positions that never rotated), the bot takes small
//   8%-of-equity probe positions in the two least-weak assets, and if it is
//   already invested it trims 15% and buys back at target next bar. This is
//   disclosed, tiny, and costs a few bps; failing the guardrail would rank
//   the entry below every compliant one regardless of PnL.
//
// Deterministic: pure function of the bars received, fixed iteration order,
// no randomness, no clock, no network. Sells are sent on the decision bar
// and buys on the next bar, because sell proceeds only land at the next
// open and cannot fund same-reply buys.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_BARS = 6;
const TOP_N = 4;
const CAP_BPS = 2400n; // 24% of equity per asset (harness cap is 25%)
const BAND_BPS = 350n; // 3.5% of equity no-trade band
const SCORE_HURDLE = 0.004; // +0.4% blended score to qualify
const VOL_PENALTY = 0.25;
const STOP_LOSS = 0.92; // sell if value < 92% of cost
const MAX_SLIPPAGE_BPS = 250;
const PROBE_BPS = 800n; // 8% probe size for the min-trades guardrail
const HORIZONS: readonly (readonly [number, number])[] = [
  [6, 0.45],
  [12, 0.35],
  [24, 0.2],
];

/** Latest close per symbol as of every batch so far (null before its first bar), by seq. */
const history = new Map<string, (bigint | null)[]>();
/** Next decision bar; set from hello so warm-up history counts and trading starts at the window. */
let nextDecision = REBALANCE_BARS;
/** Target weights (bps of equity) whose buys execute on the next bar, after sells fill. */
let pending: Map<string, bigint> | null = null;
/** Orders sent so far, for the minimum-trades guardrail. */
let ordersSent = 0;

/** log(now / then) for bigint prices, via a scaled integer ratio. */
function logRatio(now: bigint, then: bigint): number {
  return Math.log(Number((now * 1_000_000n) / then) / 1_000_000);
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
}

/** Blended momentum score and hourly volatility for one symbol at batch `seq`, or null if unpriced. */
function scoreSymbol(symbol: string, seq: number): Scored | null {
  const closes = history.get(symbol) ?? [];
  const now = closes[seq];
  if (now === null || now === undefined || now === 0n) return null;

  let weighted = 0;
  let weightSum = 0;
  let r6: number | null = null;
  let r12: number | null = null;
  for (const [bars, weight] of HORIZONS) {
    const then = closes[seq - bars];
    if (then === null || then === undefined || then === 0n) continue;
    const r = logRatio(now, then);
    if (bars === 6) r6 = r;
    if (bars === 12) r12 = r;
    weighted += weight * r;
    weightSum += weight;
  }
  if (weightSum === 0) return null;

  // Hourly volatility over the last up-to-24 consecutive returns.
  const rets: number[] = [];
  for (let i = Math.max(1, seq - 23); i <= seq; i++) {
    const a = closes[i - 1];
    const b = closes[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a !== 0n && b !== 0n) {
      rets.push(logRatio(b, a));
    }
  }
  let vol = 0.01;
  if (rets.length >= 4) {
    const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / rets.length);
  }

  let score = weighted / weightSum - VOL_PENALTY * vol * Math.sqrt(12);
  // Both short horizons negative: a falling knife, whatever the blend says.
  if (r6 !== null && r12 !== null && r6 < 0 && r12 < 0) score = Math.min(score, -0.001);
  return { symbol, score, vol };
}

/** Target weights in bps of equity for this decision bar. */
function targetWeights(state: BarsState, seq: number): Map<string, bigint> {
  const scored: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = scoreSymbol(symbol, seq);
    if (s !== null) scored.push(s);
  }
  // Best score first; Array.prototype.sort is stable, so ties keep universe order.
  scored.sort((a, b) => b.score - a.score);

  const picked = scored.filter((s) => s.score > SCORE_HURDLE).slice(0, TOP_N);
  const target = new Map<string, bigint>();
  if (picked.length > 0) {
    const exposureBps = CAP_BPS * BigInt(picked.length); // breadth-scaled, max 96%
    const invVol = picked.map((s) => 1 / (s.vol + 0.002));
    const invSum = invVol.reduce((s, x) => s + x, 0);
    picked.forEach((s, i) => {
      const raw = BigInt(Math.floor((Number(exposureBps) * invVol[i]) / invSum));
      target.set(s.symbol, raw > CAP_BPS ? CAP_BPS : raw);
    });
  }

  // Minimum-trades guardrail (see header): late in the window with too few
  // orders sent, probe the two least-weak assets at small size. They exit
  // at the next decision if their score still does not qualify.
  const elapsed = seq - state.warmupBars;
  if (elapsed >= 48 && ordersSent < 8) {
    for (const s of scored.slice(0, 2)) {
      if (!target.has(s.symbol)) target.set(s.symbol, PROBE_BPS);
    }
  }
  return target;
}

/** Buy orders bringing holdings up to the target weights, scaled to available cash. */
function buys(state: BarsState, target: Map<string, bigint>): BuyInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const dust = state.equity / 200n; // skip top-ups under 0.5% of equity
  const wanted: { symbol: string; amount: bigint }[] = [];
  let total = 0n;
  for (const [symbol, bps] of target) {
    if (state.close(symbol) === null) continue;
    const desired = (state.equity * bps) / BPS;
    const held = state.positions.get(symbol);
    const current = held ? state.value(symbol, held.qty) : 0n;
    const diff = desired - current;
    if (diff > dust && diff >= minNotional) {
      wanted.push({ symbol, amount: diff });
      total += diff;
    }
  }
  if (wanted.length === 0 || state.cash === 0n) return [];
  // Scale pro-rata if cash cannot fund every buy (e.g. a sell was refused).
  const scale = total > state.cash ? state.cash : total;
  return wanted
    .map(({ symbol, amount }) => ({
      side: 'buy' as const,
      symbol,
      notional_quote_units: (amount * scale) / total,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }))
    .filter((o) => o.notional_quote_units >= minNotional);
}

await runBars({
  onHello(state) {
    nextDecision = Math.max(REBALANCE_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    // Stop-loss first, every bar: a position down 8% from cost is sold in
    // full, whatever the rebalance schedule says.
    const stopSells: OrderInput[] = [];
    const stopped = new Set<string>();
    for (const [symbol, p] of state.positions) {
      const value = state.value(symbol, p.qty);
      if (p.cost > 0n && value > 0n && Number(value) < STOP_LOSS * Number(p.cost)) {
        stopSells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        stopped.add(symbol);
      }
    }

    // Buys queued by the previous decision bar execute now that sells filled.
    if (pending !== null) {
      if (stopSells.length > 0) {
        for (const symbol of stopped) pending.delete(symbol);
        ordersSent += stopSells.length;
        return stopSells;
      }
      const orders = buys(state, pending);
      pending = null;
      ordersSent += orders.length;
      return orders;
    }

    if (batch.seq < nextDecision) {
      ordersSent += stopSells.length;
      return stopSells;
    }
    nextDecision = batch.seq + REBALANCE_BARS;

    const target = targetWeights(state, batch.seq);
    for (const symbol of stopped) target.delete(symbol);

    const sells: OrderInput[] = [...stopSells];
    const band = (state.equity * BAND_BPS) / BPS;
    // Late-window guardrail trim (see header): invested but too few orders.
    const guardrailTrim = batch.seq - state.warmupBars >= 48 && ordersSent + sells.length < 8;
    for (const [symbol, p] of state.positions) {
      if (stopped.has(symbol)) continue;
      const value = state.value(symbol, p.qty);
      const bps = target.get(symbol);
      if (bps === undefined) {
        sells.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (value > 0n) {
        const desired = (state.equity * bps) / BPS;
        const excess = value - desired;
        if (excess > band) {
          sells.push({
            side: 'sell',
            symbol,
            qty: (p.qty * excess) / value,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        } else if (guardrailTrim && excess > -band) {
          // Trim 15% now, buy back to target next bar: two small real
          // rebalance trades instead of failing the min-trades guardrail.
          sells.push({
            side: 'sell',
            symbol,
            qty: (p.qty * 15n) / 100n,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }

    if (sells.length > 0) {
      pending = target;
      ordersSent += sells.length;
      return sells;
    }
    const orders = buys(state, target);
    ordersSent += orders.length;
    return orders;
  },
});
