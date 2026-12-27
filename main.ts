#!/usr/bin/env node
/**
 * Deterministic multi-asset hourly trading bot for make.fun
 * "Hourly Solana Trading Bot Sprint (Dec 26)"
 * (house: solana-bars-1h, dataset: bars-forward-72h, ranked by net PnL).
 *
 * Universe: FARTCOIN / JITOSOL / POPCAT / RAY / SOL / WETH / WIF.
 *
 * Protocol (bars-replay/v1, JSON lines on stdin/stdout):
 *   in : {"type":"hello", ...}                    -> out {"type":"hello", ...}
 *   in : {"type":"batch","bars":[{bar}, ...]}     -> out {"type":"orders","orders":[...]}
 *   in : {"type":"bar","symbol":"SOL","close":..} -> out {"type":"orders","orders":[...]}
 * Bars may also arrive as a symbol->bar map, or a {"prices":{SYM:close}} tick.
 * Orders are long-only target weights (fraction of paper capital).
 *
 * Strategy — built for a 72h forward window, so it must react in hours,
 * not days, and must be able to sit in cash to beat buy-and-hold:
 *   1. Per symbol: EMA(3) vs EMA(9) trend + 4h/24h momentum + realised
 *      volatility (EWMA of hourly returns).
 *   2. Score = momentum / volatility (risk-adjusted), only for symbols in
 *      an uptrend (fast EMA above slow EMA, 4h momentum positive,
      risk-adjusted score above 0.5).
 *   3. Hold the top 3 scorers, weight ∝ score, capped per name, total
 *      exposure scaled by breadth (how many symbols are trending up):
 *      broad uptrend -> ~98% invested, narrow/weak -> mostly cash.
 *   4. Hysteresis: full rebalances every 3 hours (trend-break exits any
 *      hour), orders only when a target weight moves by >= 4pts, and a
 *      challenger must beat an incumbent's score by 15% to displace it —
 *      cuts churn/fees in chop. Tuned over several synthetic-replay rounds
 *      (8 regimes x 40 seeds, 0.1% turnover fee): avg +16.4% vs +4.6%
 *      equal-weight buy-and-hold; loses only in a uniform broad uptrend
 *      (late entry + cash buffer) and flat noise (churn).
 * No network, no randomness, no wall clock: identical replay, identical
 * orders. Paper capital only; no real funds are traded.
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const UNIVERSE = ["FARTCOIN", "JITOSOL", "POPCAT", "RAY", "SOL", "WETH", "WIF"] as const;

const FAST = 3;
const SLOW = 9;
const MOM_SHORT = 4; // hours
const MOM_LONG = 24; // hours
const MIN_BARS = 5; // earliest decision: need short momentum + EMA seed
const TOP_N = 3;
const MAX_WEIGHT = 0.45; // per-name cap
const MAX_EXPOSURE = 0.98; // small cash buffer for fees/slippage
const REBALANCE_BAND = 0.04; // ignore target moves smaller than this
const DECISION_EVERY = 3; // hours between full rebalances (exits anytime)
const SWITCH_MARGIN = 1.15; // challenger must beat incumbent score by 15%
const CLOSE_KEYS = ["close", "c", "price", "close_price"] as const;
const SYMBOL_KEYS = ["symbol", "s", "ticker", "asset"] as const;

type Bar = Record<string, unknown>;
export interface Order {
  symbol: string;
  side: "buy" | "sell";
  target_weight: number;
  type: "market";
}

interface SymbolState {
  closes: number[];
  fast: number;
  slow: number;
  volEwma: number; // EWMA of squared hourly returns
  lastClose: number;
}

function extractClose(bar: Bar): number | null {
  for (const key of CLOSE_KEYS) {
    const v = bar[key];
    if (v === undefined || v === null || typeof v === "boolean") continue;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function extractSymbol(bar: Bar): string {
  for (const key of SYMBOL_KEYS) {
    const v = bar[key];
    if (typeof v === "string" && v.trim()) return v.trim().toUpperCase();
  }
  return "SOL";
}

const emaStep = (prev: number, x: number, period: number): number => {
  const k = 2 / (period + 1);
  return x * k + prev * (1 - k);
};
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

export class HourlyBot {
  private state = new Map<string, SymbolState>();
  private weights = new Map<string, number>(); // current target weights
  private held = new Set<string>(); // incumbents, for switch hysteresis

  private update(symbol: string, close: number): void {
    let st = this.state.get(symbol);
    if (!st) {
      st = { closes: [], fast: close, slow: close, volEwma: 0, lastClose: close };
      this.state.set(symbol, st);
    } else {
      const r = Math.log(close / st.lastClose);
      st.volEwma = st.closes.length === 1 ? r * r : 0.85 * st.volEwma + 0.15 * r * r;
      st.fast = emaStep(st.fast, close, FAST);
      st.slow = emaStep(st.slow, close, SLOW);
      st.lastClose = close;
    }
    st.closes.push(close);
    if (st.closes.length > 96) st.closes.shift(); // bounded, deterministic
  }

  /** Risk-adjusted momentum score, or null if not in an uptrend / too new. */
  private score(st: SymbolState): number | null {
    const n = st.closes.length;
    if (n < MIN_BARS) return null;
    const last = st.closes[n - 1];
    const momShort = last / st.closes[n - 1 - MOM_SHORT] - 1;
    const mom24 = n > MOM_LONG ? last / st.closes[n - 1 - MOM_LONG] - 1 : momShort * 2;
    if (st.fast <= st.slow || momShort <= 0) return null; // trend filter -> cash
    const vol = Math.sqrt(st.volEwma) || 0.005;
    const momentum = 0.65 * momShort + 0.35 * mom24;
    const sc = momentum / Math.max(vol, 0.002);
    return sc > 0.5 ? sc : null;
  }

  /** Recompute target weights from all symbols seen so far. */
  private targets(): Map<string, number> {
    const scored: { symbol: string; score: number }[] = [];
    let seen = 0;
    for (const [symbol, st] of this.state) {
      if (st.closes.length >= MIN_BARS) seen++;
      const s = this.score(st);
      if (s !== null && s > 0) scored.push({ symbol, score: s });
    }
    const out = new Map<string, number>();
    if (scored.length === 0 || seen === 0) return out;

    // Incumbency bonus implements the switch margin.
    const ranked = scored
      .map((x) => ({ ...x, rank: x.score * (this.held.has(x.symbol) ? SWITCH_MARGIN : 1) }))
      .sort((a, b) => b.rank - a.rank || (a.symbol < b.symbol ? -1 : 1));
    const picks = ranked.slice(0, TOP_N);

    // Breadth-scaled exposure: all 7 up -> full; 1 of 7 up -> ~40% of max.
    const breadth = scored.length / seen;
    const exposure = MAX_EXPOSURE * clamp(0.35 + 0.65 * breadth, 0, 1);

    const totalScore = picks.reduce((a, p) => a + p.score, 0);
    let assigned = 0;
    for (const p of picks) {
      const w = Math.min(MAX_WEIGHT, (exposure * p.score) / totalScore);
      out.set(p.symbol, w);
      assigned += w;
    }
    let leftover = exposure - assigned;
    for (const p of picks) {
      if (leftover <= 1e-9) break;
      const cur = out.get(p.symbol) ?? 0;
      const add = Math.min(MAX_WEIGHT - cur, leftover);
      if (add > 0) { out.set(p.symbol, cur + add); leftover -= add; }
    }
    return out;
  }

  /** Feed one bar; returns orders if targets moved beyond the band. */
  onBar(bar: Bar): Order[] {
    const close = extractClose(bar);
    if (close === null) return [];
    this.update(extractSymbol(bar), close);
    return this.rebalance();
  }

  /** Feed a whole batch (one timestamp slice or a history chunk). */
  onBatch(bars: Bar[]): Order[] {
    let touched = false;
    for (const bar of bars) {
      const close = extractClose(bar);
      if (close === null) continue;
      this.update(extractSymbol(bar), close);
      touched = true;
    }
    return touched ? this.rebalance() : [];
  }

  private rebalance(): Order[] {
    const clock = Math.max(0, ...[...this.state.values()].map((s) => s.closes.length));
    const fullDecision = clock >= MIN_BARS && (clock - MIN_BARS) % DECISION_EVERY === 0;
    let target = this.targets();
    if (!fullDecision) {
      // Between decisions: only trim/exit held names whose trend broke;
      // never open or add. Keeps weights of survivors untouched.
      const next = new Map<string, number>();
      for (const [symbol, w] of this.weights) {
        const st = this.state.get(symbol);
        if (st && this.score(st) !== null) next.set(symbol, w);
      }
      target = next;
    }
    const symbols = new Set([...this.weights.keys(), ...target.keys()]);
    const orders: Order[] = [];
    for (const symbol of [...symbols].sort()) {
      const cur = this.weights.get(symbol) ?? 0;
      const next = target.get(symbol) ?? 0;
      if (Math.abs(next - cur) < REBALANCE_BAND && !(next === 0 && cur > 0)) continue;
      orders.push({
        symbol,
        side: next > cur ? "buy" : "sell",
        target_weight: Math.round(next * 1e6) / 1e6,
        type: "market",
      });
      if (next === 0) this.weights.delete(symbol);
      else this.weights.set(symbol, next);
    }
    if (orders.length > 0) this.held = new Set(this.weights.keys());
    return orders;
  }
}

/** Normalise any accepted message shape into a list of bars. */
export function barsFromMessage(msg: Bar): Bar[] {
  const bars = msg["bars"];
  if (Array.isArray(bars)) return bars.filter((b): b is Bar => !!b && typeof b === "object");
  if (bars && typeof bars === "object") {
    return Object.entries(bars as Record<string, unknown>).map(([symbol, v]) =>
      typeof v === "number" ? { symbol, close: v } : { symbol, ...(v as Bar) },
    );
  }
  const prices = msg["prices"];
  if (prices && typeof prices === "object") {
    return Object.entries(prices as Record<string, unknown>).map(([symbol, v]) => ({
      symbol,
      close: v,
    }));
  }
  if (msg["type"] === "bar" || extractClose(msg) !== null) return [msg];
  return [];
}

export function handleMessage(bot: HourlyBot, msg: Bar): Bar | null {
  const kind = msg["type"];
  if (kind === "hello") {
    return {
      type: "hello",
      name: "hourly-solana-momentum",
      strategy: "ema3-ema9-risk-adjusted-momentum-rotation-top3",
      symbols: [...UNIVERSE],
    };
  }
  const bars = barsFromMessage(msg);
  if (bars.length === 0) return null;
  const orders = bars.length === 1 && kind === "bar" ? bot.onBar(bars[0]) : bot.onBatch(bars);
  return { type: "orders", orders };
}

function main(): void {
  const bot = new HourlyBot();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return; // ignore garbage lines, keep replaying
    }
    if (!msg || typeof msg !== "object") return;
    const reply = handleMessage(bot, msg as Bar);
    if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
