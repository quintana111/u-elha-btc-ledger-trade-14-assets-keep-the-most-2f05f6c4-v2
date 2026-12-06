// BTC Ledger bot v1 — dip-buy mean-reversion swing trader.
// One file, no imports, erasable TypeScript. BigInt for all money math;
// floats only for log-price indicators. Deterministic: no randomness,
// no clock, no network, no env reads.

// ---- Parameters (tune these) ----
const LOOKBACK = 12; // SMA lookback in candles (3h)
const DIP = 0.99; // buy when close <= SMA(12) * DIP
const RIP = 1.01; // sell when close >= SMA(12) * RIP
const FAST_SPAN = 12; // fast EMA span (log close)
const SLOW_SPAN = 48; // slow EMA span (log close)
const BUY_PCT = 100; // buy size (% of total holdings E)
const SELL_PCT = 100; // sell size (% of total holdings E)
const MAX_HOLD_STEPS = 48; // max hold, steps (12h)
const MAX_POSITIONS = 1; // max concurrent positions
const DD_GUARD = 0.97; // drawdown guard: equity < peak * DD_GUARD trips
const DD_COOLDOWN_STEPS = 48; // entry block after a guard trip, steps

// ---- Constants ----
const START_CASH = 1000000000000n; // 1 BTC in pBTC
const SCALE = 1000000000000n; // 10^12, pBTC per BTC / qty units per whole unit
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;
const STEP_MS = 900000; // 15 minutes in ms
const LOG_DIP = Math.log(DIP);
const LOG_RIP = Math.log(RIP);

// ---- State ----
type Pending = {
  kind: "buy" | "sell";
  fillT: number; // expected fill time = decision t + STEP_MS
  spend: bigint; // buy: pBTC committed (0 for sells)
  qty: bigint; // sell: qty to sell (0 for buys)
};

type AssetState = {
  closes: number[]; // log-close series
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // position qty in 10^-12 units
  holding: boolean;
  entryStep: number;
  latestClose: bigint; // latest close in pBTC per whole unit
  pending: Pending | null;
};

const states: Record<string, AssetState> = {};

function getState(asset: string): AssetState {
  let st = states[asset];
  if (st === undefined) {
    st = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      qty: 0n,
      holding: false,
      entryStep: 0,
      latestClose: 0n,
      pending: null,
    };
    states[asset] = st;
  }
  return st;
}

let cash: bigint = START_CASH;
let peakEquity: bigint = START_CASH;
let coolUntilStep: number = -1; // entries blocked while currentStep < this
let currentStep: number = -1;
let lastT: number | null = null;

function approxEquity(): bigint {
  let e: bigint = cash;
  for (const k in states) {
    const st = states[k]!;
    if (st.qty > 0n && st.latestClose > 0n) {
      e += (st.qty * st.latestClose) / SCALE;
    }
  }
  return e;
}

function openPositions(): number {
  let n = 0;
  for (const k in states) {
    const st = states[k]!;
    if (st.holding || (st.pending !== null && st.pending.kind === "buy")) n++;
  }
  return n;
}

function pendingBuySpend(): bigint {
  let s = 0n;
  for (const k in states) {
    const st = states[k]!;
    if (st.pending !== null && st.pending.kind === "buy") s += st.pending.spend;
  }
  return s;
}

const HOLD = '{"action":"hold"}';

function decide(line: string): string {
  let obj: any;
  try {
    obj = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (
    obj === null ||
    typeof obj !== "object" ||
    typeof obj.asset !== "string" ||
    typeof obj.t !== "number" ||
    typeof obj.open !== "string" ||
    typeof obj.close !== "string"
  ) {
    return HOLD;
  }
  const asset: string = obj.asset;
  const t: number = obj.t;
  let open: bigint;
  let close: bigint;
  try {
    open = BigInt(obj.open);
    close = BigInt(obj.close);
  } catch {
    return HOLD;
  }
  if (open <= 0n || close <= 0n) return HOLD;

  const st = getState(asset);

  // Step counter: one step per distinct close time t.
  if (lastT === null || t > lastT) {
    currentStep++;
    lastT = t;
  }

  // 1. Pending-order fill: fills at this candle's open only when this line
  // arrives exactly 15 min after the decision. A later line means the
  // order was rejected (missing candle) — discard it.
  if (st.pending !== null) {
    if (t === st.pending.fillT) {
      if (st.pending.kind === "buy") {
        const spend = st.pending.spend;
        const net = (spend * FEE_NUM) / FEE_DEN;
        const q = (net * SCALE) / open;
        if (q > 0n) {
          cash -= spend;
          st.qty += q;
          st.holding = true;
          st.entryStep = currentStep;
        }
        // q == 0: buy rejected at fill, nothing changes.
      } else {
        const q = st.pending.qty;
        const proceeds = ((q * open) / SCALE) * FEE_NUM / FEE_DEN;
        cash += proceeds;
        st.qty -= q;
        if (st.qty <= 0n) {
          st.qty = 0n;
          st.holding = false;
        }
      }
    } else if (t > st.pending.fillT) {
      // Missed the fill window: order rejected, position unchanged.
    }
    st.pending = null;
  }

  // 2. Update indicators with this close (log price, float is fine here).
  const logC = Math.log(Number(close));
  st.closes.push(logC);
  st.latestClose = close;
  if (st.emaFast === null || st.emaSlow === null) {
    st.emaFast = logC;
    st.emaSlow = logC;
  } else {
    const aF = 2 / (FAST_SPAN + 1);
    const aS = 2 / (SLOW_SPAN + 1);
    st.emaFast = st.emaFast + aF * (logC - st.emaFast);
    st.emaSlow = st.emaSlow + aS * (logC - st.emaSlow);
  }

  // 3. Approximate equity + drawdown guard.
  const equity = approxEquity();
  if (equity > peakEquity) peakEquity = equity;
  let guardTripped = false;
  if (peakEquity > 0n && equity * 100n < (peakEquity * 97n) / 1n) {
    // equity < peak * 0.97  (DD_GUARD = 0.97, integer math)
    guardTripped = true;
    coolUntilStep = currentStep + DD_COOLDOWN_STEPS;
  }

  const n = st.closes.length;

  // SMA(12) of log closes.
  let sma = 0;
  if (n >= LOOKBACK) {
    let sum = 0;
    for (let i = n - LOOKBACK; i < n; i++) sum += st.closes[i]!;
    sma = sum / LOOKBACK;
  }

  // 4. Decide.
  if (st.holding) {
    const holdSteps = currentStep - st.entryStep;
    const recovered = n >= LOOKBACK && logC >= sma + LOG_RIP;
    const timedOut = holdSteps >= MAX_HOLD_STEPS;
    if (guardTripped || recovered || timedOut) {
      // Sell 100% of total holdings: qty to sell, capped at the position.
      const e = approxEquity();
      let amount = ((e * BigInt(SELL_PCT)) / 100n) * SCALE / close;
      if (amount >= st.qty) amount = st.qty;
      if (amount <= 0n) return HOLD;
      st.pending = { kind: "sell", fillT: t + STEP_MS, spend: 0n, qty: amount };
      return '{"action":"sell","pct":' + SELL_PCT + "}";
    }
    return HOLD;
  }

  // Not holding this asset.
  if (guardTripped || currentStep < coolUntilStep) return HOLD;
  if (openPositions() >= MAX_POSITIONS) return HOLD;
  if (st.pending !== null) return HOLD; // a buy/sell for this asset is in flight

  // Entry: dip vs the 3h mean + uptrend filter (once >= 49 closes exist).
  if (n < LOOKBACK) return HOLD;
  if (logC > sma + LOG_DIP) return HOLD;
  if (n >= SLOW_SPAN + 1 && st.emaFast !== null && st.emaSlow !== null) {
    if (!(st.emaFast > st.emaSlow)) return HOLD;
  }

  const e = approxEquity();
  const spend = (e * BigInt(BUY_PCT)) / 100n;
  // Cash discipline: never fund a buy from a sell still waiting to fill.
  // (We only reach here with no position and no pending buy, so spend
  // equals cash; the check below is a hard safety net.)
  if (spend <= 0n) return HOLD;
  if (spend > cash - pendingBuySpend()) return HOLD;

  st.pending = { kind: "buy", fillT: t + STEP_MS, spend: spend, qty: 0n };
  return '{"action":"buy","pct":' + BUY_PCT + "}";
}

// ---- Line-by-line stdin/stdout loop ----
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx = buf.indexOf("\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.length > 0) {
      process.stdout.write(decide(line) + "\n");
    }
    idx = buf.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buf.length > 0) {
    process.stdout.write(decide(buf) + "\n");
    buf = "";
  }
});
