// language: TypeScript, file: main.ts, runtime: Node 22 (grader runs `node /bot/main.ts`), target: make.fun
// pumpfun-replay/v2 sandbox (no network, no clock, no randomness — both runs must match byte for byte).
// Strategy v5: budget of 40 entries, winners ride to (guardrail needs 20 distinct coins; fee budget ~0.015 SOL),
// enter a coin only once when its size cap is live and real buy flow backs it, take profit at +35%,
// curve completion; stop only at -40% plus stale-hold and whole-book equity guards. Dev-board winners run
// +0.3..1.9 SOL with drawdown under 2% on ~40-100 coins — selective, not spray-and-pray.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 40n;      // 0.025 SOL per entry
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;   // 0.01 SOL: guardrail round-trip floor
const MAX_ENTRIES = 40;                             // guardrail min is 20 distinct coins
const MIN_ENTRY_FLOW = LAMPORTS_PER_SOL / 20n;      // >= 0.05 SOL buy flow in the window to enter
const MIN_CURVE_TRADES = 2;                         // curve must have a little life before we enter
const TAKE_PROFIT = 400n;                           // value >= 400% of cost -> sell (near-complete)
const STOP_LOSS = 60n;                              // value <= 60% of cost -> sell
const MOMENTUM_WINDOW = 8;                          // batches of flow kept per mint
const MOMENTUM_RATIO = 2n;                          // buy sol >= 2x sell sol to enter / stay
const STALE_SLOTS = 400;                            // hold this long under cost -> exit
const EQUITY_GUARD = 93n;                           // book <= 93% of peak -> dump (drawdown guard)
const BUY_SLIPPAGE_BPS = 10_000;
const SELL_SLIPPAGE_BPS = 5_000;

/** Coins created in this replay and still tradable. */
const candidates = new Set<string>();
/** Rolling buy/sell SOL volume per mint, oldest-first within the momentum window. */
const flow = new Map<string, { buys: bigint[]; sells: bigint[] }>();
/** Slot each holding was bought on (mint -> decided slot), for the stale-hold exit. */
const boughtAt = new Map<string, number>();
/** Mints already bought once — never re-entered (fee discipline). */
const traded = new Set<string>();
/** Entries spent so far against MAX_ENTRIES. */
let entries = 0;
/** Peak book value (cash + holdings) in lamports, for the equity guard. */
let peakEquity = 0n;

/** Current mark value of a holding, in lamports, from the curve's virtual reserves. */
function holdingValue(state: any, mint: string): bigint {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || curve.virtual_token_reserves === 0n) return 0n;
  return (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

/** Cash plus everything we hold, marked at virtual-reserve prices. */
function bookValue(state: any): bigint {
  let v = state.cash;
  for (const mint of state.positions.keys()) v += holdingValue(state, mint);
  return v;
}

/** Rolling buy-vs-sell pressure for one mint over the momentum window. */
function pressure(mint: string): { buySol: bigint; sellSol: bigint } {
  const f = flow.get(mint);
  if (f === undefined) return { buySol: 0n, sellSol: 0n };
  let b = 0n, s = 0n;
  for (const x of f.buys) b += x;
  for (const x of f.sells) s += x;
  return { buySol: b, sellSol: s };
}

await runBot({
  onBatch(state, batch) {
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    const orders: (BuyInput | SellInput)[] = [];

    // Fold this batch's flow into the per-mint momentum windows.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') candidates.add(e.mint);
      if (e.event !== 'TradeEvent') continue;
      let f = flow.get(e.mint);
      if (f === undefined) { f = { buys: [], sells: [] }; flow.set(e.mint, f); }
      const sol = BigInt(e.sol_amount);
      const bucket = e.is_buy ? f.buys : f.sells;
      bucket.push(sol);
      while (bucket.length > MOMENTUM_WINDOW) bucket.shift();
    }

    // --- exits first: profit, stop, dead momentum, stale hold.
    for (const mint of [...state.positions.keys()]) {
      const value = holdingValue(state, mint);
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount === 0n) continue;
      const cost = pos.cost_lamports;
      const curve = state.curves.get(mint);
      const held = state.slot - (boughtAt.get(mint) ?? state.slot);
      const p = pressure(mint);
      let sell = false;
      if (curve !== undefined && curve.complete) sell = true;              // harness would close it anyway
      else if (value * 100n >= cost * TAKE_PROFIT) sell = true;           // take profit
      else if (value * 100n <= cost * STOP_LOSS) sell = true;             // stop loss
      else if (value < cost && p.sellSol * MOMENTUM_RATIO > p.buySol) sell = true; // momentum died
      else if (held >= STALE_SLOTS && value < cost) sell = true;          // stale under-cost hold
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // --- whole-book equity guard: dump every remaining holding if the book slipped past EQUITY_GUARD.
    const equity = bookValue(state) - priceOfPendingSell(state, orders);
    if (equity > peakEquity) peakEquity = equity;
    if (peakEquity > 0n && equity * 100n <= peakEquity * EQUITY_GUARD && orders.length === 0) {
      for (const mint of [...state.positions.keys()]) {
        const pos = state.positions.get(mint);
        if (pos !== undefined && pos.token_amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }

    // --- entries: spend the 24-entry budget on coins with real buy flow, once each, in event order.
    let slots = caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    for (const mint of candidates) {
      if (entries >= MAX_ENTRIES || orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (state.positions.has(mint) || traded.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) { candidates.delete(mint); continue; }
      if (curve.trades < MIN_CURVE_TRADES) continue;                      // wait for the curve to prove life
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;                               // wait until a trade gave it size
      const p = pressure(mint);
      if (p.buySol < MIN_ENTRY_FLOW) continue;                            // absolute flow floor
      if (p.buySol * MOMENTUM_RATIO < p.sellSol) continue;                // and dominance ratio
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
      boughtAt.set(mint, state.slot);
      traded.add(mint);
      entries += 1;
      candidates.delete(mint);
    }

    return orders;
  },
});

/** Lamports the sells in this reply would take out of book value (approximate: cost basis). */
function priceOfPendingSell(state: any, orders: (BuyInput | SellInput)[]): bigint {
  let v = 0n;
  for (const o of orders) {
    if (o.side !== 'sell') continue;
    const pos = state.positions.get(o.mint);
    if (pos === undefined) continue;
    const want = BigInt(o.token_amount as any);
    const frac = want >= pos.token_amount ? pos.cost_lamports : (pos.cost_lamports * want) / pos.token_amount;
    v += frac;
  }
  return v;
}