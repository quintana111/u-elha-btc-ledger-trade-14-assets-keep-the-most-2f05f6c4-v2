// BTC Ledger v2 — dip-buy mean-reversion swing trader (protocol agent-fun/btc-ledger/v1)
//
// Reads one JSON candle per line from stdin (assets cycle ETH, SOL, RAY, one
// candle per 15 min) and answers exactly one JSON line per input line:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
// Fills happen at the NEXT candle's open (0.3% fee); an order only fills when
// the next line for that asset arrives exactly 15 min later (t + 900000 ms),
// otherwise it was rejected. A buy is never decided unless it can be funded
// from current cash minus pending buy spends (full rotation takes two steps).
// Stdlib only, no imports. Deterministic: no randomness, no wall-clock.

const LOOKBACK = 12;
const DIP = 0.99;
const RIP = 1.01;
const FAST_SPAN = 12;
const SLOW_SPAN = 48;
const BUY_PCT = 100;
const SELL_PCT = 100;
const MAX_HOLD_STEPS = 48;
const MAX_POSITIONS = 1;
const DD_GUARD = 0.97;
const DD_COOLDOWN_STEPS = 48;

const STEP_MS = 900000;
const FEE_NUM = 997n;
const FEE_DEN = 1000n;
const QTY_SCALE = 1000000000000n; // qty stored scaled by 1e12 (fractional units)
const START_CASH = 1000000000000n; // 1 BTC in pBTC

const ASSETS = ["ETH", "SOL", "RAY"];
const HOLD_LINE = '{"action":"hold"}';

type PendingOrder = { kind: "buy" | "sell"; t: number; spend: bigint };

type AssetState = {
  closes: number[]; // log-close series (floats, indicators only)
  emaFast: number;
  emaSlow: number;
  step: number; // per-asset candle count
  entryStep: number; // step at which the current position filled
  holding: boolean;
  qty: bigint; // scaled by QTY_SCALE
  latestClose: bigint; // pBTC per whole unit
  coolUntil: number; // per-asset step; no new entries while step < coolUntil
  pending: PendingOrder | null;
};

function newState(): AssetState {
  return {
    closes: [],
    emaFast: 0,
    emaSlow: 0,
    step: 0,
    entryStep: 0,
    holding: false,
    qty: 0n,
    latestClose: 0n,
    coolUntil: 0,
    pending: null,
  };
}

const states: Record<string, AssetState> = {};
for (const a of ASSETS) states[a] = newState();

let cash: bigint = START_CASH;
let peakEquity: bigint = START_CASH;

function smaLog(closes: number[]): number {
  const n = Math.min(LOOKBACK, closes.length);
  let s = 0;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
  return s / n;
}

function equityNow(): bigint {
  let e: bigint = cash;
  for (const a of ASSETS) {
    const st = states[a];
    if (st.qty > 0n && st.latestClose > 0n) {
      e += (st.qty * st.latestClose) / QTY_SCALE;
    }
  }
  return e;
}

function openPositions(): number {
  let n = 0;
  for (const a of ASSETS) if (states[a].holding) n++;
  return n;
}

function pendingBuySpends(): bigint {
  let s = 0n;
  for (const a of ASSETS) {
    const p = states[a].pending;
    if (p !== null && p.kind === "buy") s += p.spend;
  }
  return s;
}

function handleLine(raw: string): string {
  let obj: any = null;
  try {
    obj = JSON.parse(raw);
  } catch (_e) {
    return HOLD_LINE;
  }
  if (obj === null || typeof obj !== "object") return HOLD_LINE;

  const asset = String(obj.asset ?? obj.symbol ?? obj.pair ?? "");
  if (ASSETS.indexOf(asset) < 0) return HOLD_LINE;
  const st = states[asset];

  const t = Number(obj.t ?? obj.timestamp ?? obj.time ?? obj.ts ?? 0);
  let openPx: bigint;
  let closePx: bigint;
  try {
    openPx = BigInt(String(obj.open ?? obj.o ?? obj.close ?? obj.price ?? "0"));
    closePx = BigInt(String(obj.close ?? obj.c ?? obj.price ?? obj.open ?? "0"));
  } catch (_e) {
    return HOLD_LINE;
  }
  if (openPx <= 0n || closePx <= 0n) return HOLD_LINE;

  st.step += 1;

  // --- Resolve the pending order for this asset (mirror of the replay). ---
  // It fills at THIS candle's open only when this line arrives exactly one
  // 15-min step after the decision line; a later line means it was rejected.
  if (st.pending !== null) {
    const p = st.pending;
    st.pending = null;
    if (t === p.t + STEP_MS) {
      if (p.kind === "buy") {
        const spend = p.spend;
        if (spend > 0n && spend <= cash) {
          cash -= spend;
          st.qty += (spend * FEE_NUM * QTY_SCALE) / (FEE_DEN * openPx);
          if (st.qty > 0n) {
            st.holding = true;
            st.entryStep = st.step;
          }
        }
      } else {
        const proceeds = (st.qty * openPx * FEE_NUM) / (QTY_SCALE * FEE_DEN);
        cash += proceeds;
        st.qty = 0n;
        st.holding = false;
      }
    }
    // Otherwise rejected: holding / qty unchanged, order discarded.
  }

  // --- Update indicators with this candle's close (fully causal). ---
  const logClose = Math.log(Number(closePx));
  st.closes.push(logClose);
  const alphaFast = 2 / (FAST_SPAN + 1);
  const alphaSlow = 2 / (SLOW_SPAN + 1);
  if (st.closes.length === 1) {
    st.emaFast = logClose;
    st.emaSlow = logClose;
  } else {
    st.emaFast += alphaFast * (logClose - st.emaFast);
    st.emaSlow += alphaSlow * (logClose - st.emaSlow);
  }
  st.latestClose = closePx;

  // --- Equity / drawdown guard. ---
  const eq = equityNow();
  if (eq > peakEquity) peakEquity = eq;
  // 3% drawdown from peak: equity < peak * 0.97, computed in exact integer
  // math (strict comparison, so equity exactly on the line does not trip).
  const guardTripped = eq * 1000n < peakEquity * 970n;
  if (guardTripped) {
    for (const a of ASSETS) {
      states[a].coolUntil = states[a].step + DD_COOLDOWN_STEPS;
    }
  }

  // --- Decide this asset's action. ---
  let action = HOLD_LINE;
  if (st.pending === null) {
    if (st.holding) {
      // EXIT: recovered to 1% above the 12-candle mean, held >= 48 steps
      // (12h), or the drawdown guard tripped.
      const sma = smaLog(st.closes);
      const recovered =
        st.closes.length >= LOOKBACK && logClose >= sma + Math.log(RIP);
      const timedOut = st.step - st.entryStep >= MAX_HOLD_STEPS;
      if (recovered || timedOut || guardTripped) {
        st.pending = { kind: "sell", t: t, spend: 0n };
        action = '{"action":"sell","pct":' + SELL_PCT + "}";
      }
    } else {
      // ENTRY: dip 1% below the 12-candle mean, trend filter once enough
      // history exists, at most one open position, no cooldown, guard clear,
      // and fundable from cash minus pending buy spends.
      const cooled = st.step < st.coolUntil;
      if (openPositions() < MAX_POSITIONS && !cooled && !guardTripped) {
        if (st.closes.length >= LOOKBACK) {
          const sma = smaLog(st.closes);
          const dip = logClose <= sma + Math.log(DIP);
          let trendOk = true;
          if (st.closes.length >= SLOW_SPAN + 1) {
            trendOk = st.emaFast > st.emaSlow;
          }
          if (dip && trendOk) {
            const spend = (equityNow() * BigInt(BUY_PCT)) / 100n;
            if (spend > 0n && spend <= cash - pendingBuySpends()) {
              st.pending = { kind: "buy", t: t, spend: spend };
              action = '{"action":"buy","pct":' + BUY_PCT + "}";
            }
          }
        }
      }
    }
  }
  return action;
}

// --- stdin line-by-line, one JSON answer per line, exit cleanly at EOF. ---
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx = buf.indexOf("\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.trim() !== "") {
      process.stdout.write(handleLine(line) + "\n");
    }
    idx = buf.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buf.trim() !== "") {
    process.stdout.write(handleLine(buf) + "\n");
  }
});
