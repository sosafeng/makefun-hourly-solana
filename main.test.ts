import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { HourlyBot, UNIVERSE, handleMessage, type Order } from "./main.ts";

const bars = (symbol: string, closes: number[]) => closes.map((close) => ({ symbol, close }));
const ramp = (from: number, step: number, n: number) =>
  Array.from({ length: n }, (_, i) => from + step * i);

function feed(bot: HourlyBot, series: Record<string, number[]>): Order[] {
  const hours = Math.max(...Object.values(series).map((s) => s.length));
  const all: Order[] = [];
  for (let t = 0; t < hours; t++) {
    const slice = Object.entries(series)
      .filter(([, s]) => t < s.length)
      .map(([symbol, s]) => ({ symbol, close: s[t] }));
    all.push(...bot.onBatch(slice));
  }
  return all;
}

test("hello handshake lists the universe", () => {
  const reply = handleMessage(new HourlyBot(), { type: "hello" });
  assert.equal(reply?.["type"], "hello");
  assert.deepEqual(reply?.["symbols"], [...UNIVERSE]);
});

test("broad uptrend goes long, weights capped and sum <= 0.98", () => {
  const series = Object.fromEntries(UNIVERSE.map((s, i) => [s, ramp(100, 0.6 + i * 0.1, 40)]));
  const orders = feed(new HourlyBot(), series);
  assert.ok(orders.some((o) => o.side === "buy"));
  const final = new Map<string, number>();
  for (const o of orders) final.set(o.symbol, o.target_weight);
  const weights = [...final.values()].filter((w) => w > 0);
  assert.ok(weights.length >= 1 && weights.length <= 3);
  assert.ok(weights.every((w) => w <= 0.45 + 1e-9));
  assert.ok(weights.reduce((a, b) => a + b, 0) <= 0.98 + 1e-9);
});

test("broad downtrend stays in cash (beats buy-and-hold)", () => {
  const series = Object.fromEntries(UNIVERSE.map((s) => [s, ramp(200, -1.5, 40)]));
  assert.deepEqual(feed(new HourlyBot(), series), []);
});

test("rotation: only rising symbols are bought", () => {
  const series: Record<string, number[]> = {};
  for (const s of UNIVERSE) series[s] = ramp(200, -1, 40);
  series["WIF"] = ramp(100, 1.2, 40);
  series["POPCAT"] = ramp(100, 0.9, 40);
  const buys = feed(new HourlyBot(), series).filter((o) => o.side === "buy");
  assert.ok(buys.length > 0);
  assert.ok(buys.every((o) => o.symbol === "WIF" || o.symbol === "POPCAT"));
});

test("deterministic replay: identical input, identical orders", () => {
  const series = Object.fromEntries(
    UNIVERSE.map((s, i) => [s, ramp(100, 0.3, 40).map((c, t) => c + Math.sin(t / 3 + i) * 2)]),
  );
  assert.deepEqual(feed(new HourlyBot(), series), feed(new HourlyBot(), series));
});

test("accepts symbol->bar maps and prices ticks", () => {
  const bot = new HourlyBot();
  for (let t = 0; t < 12; t++) {
    handleMessage(bot, { type: "batch", bars: { SOL: { close: 100 + t }, WIF: 50 + t } });
    handleMessage(bot, { type: "tick", prices: { RAY: 10 + t * 0.2 } });
  }
  const reply = handleMessage(bot, { type: "bar", symbol: "SOL", close: 120 });
  assert.equal(reply?.["type"], "orders");
});

test("stdin/stdout protocol end-to-end, garbage lines ignored", () => {
  const input = [
    "not json",
    JSON.stringify({ type: "hello" }),
    JSON.stringify({ type: "batch", bars: bars("SOL", ramp(100, 1, 20)) }),
    "",
  ].join("\n");
  const proc = spawnSync(process.execPath, ["main.ts"], { input, encoding: "utf8", timeout: 10000 });
  assert.equal(proc.status, 0, proc.stderr);
  const lines = proc.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "hello");
  assert.equal(lines[1].type, "orders");
});
