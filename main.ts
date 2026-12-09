// BTC Ledger bot: concentrated multi-timeframe trend following across
// ETH/SOL/RAY quoted in BTC, with fee-aware hysteresis and drawdown guards.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per stdin line,
// exactly one JSON decision per line on stdout. Prices are integer strings
// in pBTC (1e-12 BTC) per whole asset unit. Orders are whole percents
// (20..100) of total holdings and fill at the asset's next candle open
// with a 0.3% fee. Deterministic, stdlib only, no network.

import { createInterface } from "node:readline";

const FEE = 0.003;
const STEP_MS = 15 * 60 * 1000;
const TOTAL_STEPS = 288; // 72h of 15-minute candles

interface Pending {
  action: "buy" | "sell";
  pct: number;
  decidedAt: number; // candle close time the order was decided on
  amount: number; // BTC spend (buy) or BTC value to sell, at decision
}

interface AssetState {
  closes: number[]; // BTC per unit
  emaFast: number;
  emaSlow: number;
  qty: number; // units held (own simulation of fills)
  entryPrice: number;
  peakSinceEntry: number;
  lastT: number;
  lastTradeStep: number;
  entryStep: number;
  cooldownUntilStep: number;
  pending: Pending | null;
  score: number;
  momShort: number;
  vol: number;
}

const assets = new Map<string, AssetState>();
let cash = 1.0; // BTC
let step = -1;
let lastStepT = -1;
let trades = 0;
let equityPeak = 1.0;
let haltUntilStep = -1;

function stateFor(name: string): AssetState {
  let s = assets.get(name);
  if (!s) {
    s = {
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      qty: 0,
      entryPrice: 0,
      peakSinceEntry: 0,
      lastT: -1,
      lastTradeStep: -100,
      entryStep: -100,
      cooldownUntilStep: -1,
      pending: null,
      score: -Infinity,
      momShort: 0,
      vol: 0,
    };
    assets.set(name, s);
  }
  return s;
}

function equity(): number {
  let e = cash;
  for (const s of assets.values()) {
    if (s.qty > 0 && s.closes.length > 0) {
      e += s.qty * s.closes[s.closes.length - 1];
    }
  }
  return e;
}

// Fill a pending order at this candle's open, mirroring the ledger rules.
// An order whose asset skipped the next step never fills.
function settlePending(s: AssetState, t: number, open: number): void {
  const p = s.pending;
  if (!p) return;
  s.pending = null;
  if (t - p.decidedAt > STEP_MS) return; // missed its fill candle
  const e = p.amount / (p.pct / 100);
  if (p.action === "buy") {
    const spend = Math.min((e * p.pct) / 100, cash);
    if (spend <= 0 || open <= 0) return;
    const bought = (spend * (1 - FEE)) / open;
    const prevQty = s.qty;
    s.qty += bought;
    cash -= spend;
    s.entryPrice =
      prevQty > 0
        ? (s.entryPrice * prevQty + open * bought) / s.qty
        : open;
    if (prevQty === 0) {
      s.peakSinceEntry = open;
      s.entryStep = step;
    }
    trades++;
  } else {
    if (s.qty <= 0 || open <= 0) return;
    const latestClose = s.closes.length
      ? s.closes[s.closes.length - 1]
      : open;
    let sellQty = ((e * p.pct) / 100) / latestClose;
    if (sellQty >= s.qty) sellQty = s.qty;
    s.qty -= sellQty;
    cash += sellQty * open * (1 - FEE);
    if (s.qty < 1e-12) {
      s.qty = 0;
      s.entryPrice = 0;
      s.peakSinceEntry = 0;
    }
    trades++;
  }
}


function updateIndicators(s: AssetState, close: number): void {
  s.closes.push(close);
  if (s.closes.length > 160) s.closes.shift();
  const kf = 2 / (12 + 1); // ~3h
  const ks = 2 / (48 + 1); // ~12h
  if (s.emaFast === 0) {
    s.emaFast = close;
    s.emaSlow = close;
  } else {
    s.emaFast += kf * (close - s.emaFast);
    s.emaSlow += ks * (close - s.emaSlow);
  }
  const n = s.closes.length;
  const mom = (bars: number): number =>
    n > bars ? close / s.closes[n - 1 - bars] - 1 : 0;
  s.momShort = mom(24); // 6h
  const momLong = n > 96 ? mom(96) : mom(48); // 24h, else 12h
  // Realised volatility of 15m log returns over the last ~8h.
  const m = Math.min(n - 1, 32);
  let mean = 0;
  const rets: number[] = [];
  for (let i = n - m; i < n; i++) {
    const r = Math.log(s.closes[i] / s.closes[i - 1]);
    rets.push(r);
    mean += r;
  }
  mean = m > 0 ? mean / m : 0;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  s.vol = m > 1 ? Math.sqrt(varSum / m) : 0;
  const emaGap = s.emaSlow > 0 ? s.emaFast / s.emaSlow - 1 : 0;
  s.score = s.momShort + 0.5 * momLong + 2 * emaGap;
}

function heldAsset(): string | null {
  for (const [name, s] of assets) if (s.qty > 0) return name;
  return null;
}

function decide(name: string, s: AssetState, t: number): string {
  const hold = '{"action":"hold"}';
  const n = s.closes.length;
  const close = s.closes[n - 1];
  const e = equity();
  if (e > equityPeak) equityPeak = e;
  const drawdown = equityPeak > 0 ? 1 - e / equityPeak : 0;
  const exposure = e > 0 ? (s.qty * close) / e : 0; // fraction of holdings
  const sinceTrade = step - s.lastTradeStep;

  const order = (action: "buy" | "sell", pct: number): string => {
    const p = Math.max(20, Math.min(100, Math.floor(pct)));
    s.pending = { action, pct: p, decidedAt: t, amount: (e * p) / 100 };
    s.lastTradeStep = step;
    return `{"action":"${action}","pct":${p}}`;
  };

  // --- risk exits first; these ignore the anti-churn cooldown ---
  if (s.qty > 0) {
    if (close > s.peakSinceEntry) s.peakSinceEntry = close;
    const stopLoss = s.entryPrice > 0 && close < s.entryPrice * 0.965;
    const trailing =
      s.peakSinceEntry > 0 &&
      close < s.peakSinceEntry * 0.965 &&
      close < s.emaFast;
    const trendBroken =
      close < s.emaSlow && s.emaFast < s.emaSlow && s.momShort < -0.005;
    const equityGuard = drawdown > 0.05;
    const heldSteps = step - s.entryStep;
    if (
      stopLoss ||
      equityGuard ||
      (heldSteps >= 24 && (trailing || trendBroken))
    ) {
      s.cooldownUntilStep = step + (equityGuard ? 48 : 32);
      if (equityGuard) {
        haltUntilStep = step + 48;
        equityPeak = e; // do not retrigger on the same drawdown
      }
      return order("sell", 100);
    }
    // Rotate out only when another asset is clearly stronger and this
    // one has stalled; a switch costs ~0.6% in fees, so demand a margin.
    let bestOther = -Infinity;
    for (const [other, os] of assets) {
      if (other !== name) bestOther = Math.max(bestOther, os.score);
    }
    if (
      sinceTrade >= 24 &&
      bestOther > s.score + 0.02 &&
      s.momShort < 0 &&
      step < TOTAL_STEPS - 32
    ) {
      s.cooldownUntilStep = step + 32;
      return order("sell", 100);
    }
    // Trim into strength if volatility spikes while fully invested.
    if (sinceTrade >= 24 && s.vol > 0.011 && exposure > 0.65) {
      return order("sell", 30);
    }
  }

  // --- entries / adds ---
  if (step >= TOTAL_STEPS - 16) {
    // Too late for a new position to earn back two fees; but the entry
    // needs at least one filled trade to be prize-eligible.
    if (trades === 0 && s.qty === 0 && step >= TOTAL_STEPS - 24) {
      return order("buy", 20);
    }
    return hold;
  }
  if (trades >= 10 && s.qty === 0) return hold;
  if (s.qty === 0 && drawdown > 0.04 && step >= haltUntilStep) {
    // Already deep in drawdown while in cash: pause, then reset the
    // peak so the guard cannot instantly eject the next position.
    haltUntilStep = step + 48;
    equityPeak = e;
    return hold;
  }
  if (n < 32 || step < haltUntilStep || step < s.cooldownUntilStep) {
    if (trades === 0 && step >= 240 && s.qty === 0) return order("buy", 20);
    return hold;
  }
  const holder = heldAsset();
  if (holder !== null && holder !== name) return hold; // stay concentrated
  for (const [other, os] of assets) {
    if (other !== name && os.pending) return hold; // an order is in flight
  }
  if (s.pending) return hold;

  const recentHigh = Math.max(...s.closes.slice(-48));
  const strong =
    s.score > 0.012 &&
    s.momShort > 0.006 &&
    s.emaFast > s.emaSlow &&
    close > s.emaSlow &&
    close > recentHigh * 0.995; // breakout, not chop
  if (!strong) {
    if (trades === 0 && step >= 240 && s.qty === 0) {
      // No trend all window: take the minimum eligible position in the
      // least-weak asset rather than ranking below every trader.
      let best = -Infinity;
      for (const os of assets.values()) best = Math.max(best, os.score);
      if (s.score >= best) return order("buy", 20);
    }
    return hold;
  }
  if (holder === null) {
    // Only enter the cross-sectional leader.
    for (const [other, os] of assets) {
      if (other !== name && os.score > s.score + 0.002) return hold;
    }
  }
  // Target exposure scales with signal strength, capped by volatility.
  let target = s.score > 0.02 ? 1.0 : 0.6;
  if (s.vol > 0.007) target = Math.min(target, 0.6);
  if (s.vol > 0.011) target = Math.min(target, 0.4);
  const gapPct = (target - exposure) * 100;
  if (gapPct >= 20 && sinceTrade >= 12) {
    const cashPct = e > 0 ? (cash / e) * 100 : 0;
    const pct = Math.min(gapPct, cashPct);
    if (pct >= 20) return order("buy", pct);
  }
  return hold;
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  let out = '{"action":"hold"}';
  try {
    const c = JSON.parse(line);
    const name = String(c.asset);
    const t = Number(c.t);
    const open = Number(c.open) / 1e12;
    const close = Number(c.close) / 1e12;
    if (t !== lastStepT) {
      step++;
      lastStepT = t;
    }
    const s = stateFor(name);
    settlePending(s, t, open);
    updateIndicators(s, close);
    s.lastT = t;
    out = decide(name, s, t);
  } catch {
    out = '{"action":"hold"}';
  }
  process.stdout.write(out + "\n");
});
