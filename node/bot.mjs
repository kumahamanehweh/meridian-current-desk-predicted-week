#!/usr/bin/env node
// Meridian Current Desk — live perp trend bot for make.fun predicted-crypto-week-02.
// Seven-day Witnessed Ghost League on predicted.gg, scored by MPPM(gamma=10)
// over UTC calendar-day splits. Design, from the Northstar post-mortem and the
// live leaderboard (winners run 2.5x-5x gross perp trend books):
//   - Rank a liquid perp universe by volatility-normalised momentum
//     (1h/4h/12h/24h returns from Kraken 5m candles), hold the top 3.
//   - Gross exposure 2.5x equity, scaling to 3.5x when trends align strongly;
//     per-coin cap 1.6x; every order chunk <= 24% of equity (venue cap 25%).
//   - Long or short perps, so downtrends are traded, not sat out in cash.
//   - Per-coin stop ~1.2% adverse from avg cost (wide enough to avoid the
//     -0.22% churn trap), trailing exit on giveback, 2h cooldown after a stop.
//   - UTC-day guards for MPPM: flatten + halt for the day at -2.5% day P&L;
//     de-risk to 1x gross after +4% day profit; equity trailing lock.
//     Guards reset at UTC midnight — never flatten for the rest of the week.
//   - Persistent state (seq saved before every order), Connection: close +
//     retry on socket errors, restart-safe with the same code/commit/state.
// Every race order is tagged mf1.<commit8>.<n>. Node stdlib only.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
// The venue lists exactly ten Hyperliquid perps (verified against
// GET /v1/instruments?asset_class=crypto&instrument_type=perp).
const UNIVERSE = ["BTC", "ETH", "SOL", "ZEC", "XRP", "DOGE", "NEAR", "HYPE", "UNI", "AAVE"];
const DRY_RUN = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const API_KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.RACE_COMMIT8 || (DRY_RUN ? "abcdef12" : "")).toLowerCase();
const POLL_MS = Math.max(30, Number(process.env.POLL_INTERVAL_SEC || 60)) * 1000;
const STATE_FILE = process.env.BOT_STATE_FILE || join(HERE, "..", ".bot-state.json");
const RACE_END = Date.parse(process.env.RACE_END_ISO || "2027-01-04T21:54:00Z");

const TOP_N = 3;
const GROSS_BASE = 2.2;      // x equity, scaled up when trends align
const GROSS_MAX = 3.2;       // x equity hard ceiling on gross exposure
const PER_COIN_CAP = 1.4;    // x equity in any single coin
const CHUNK_FRAC = 0.24;     // per order, venue cap is 0.25 of equity
const MIN_ORDER_USD = 400;
const REBALANCE_BAND = 0.25; // x equity drift before adjusting a position
const STOP_FRAC = 0.011;     // adverse move from avg cost that stops a coin
const TRAIL_ARM = 0.008;     // peak unrealised that arms the trailing exit
const TRAIL_GIVEBACK = 0.006;
const COOLDOWN_MS = 2 * 3600 * 1000;
const DAY_STOP_FRAC = -0.018;  // UTC-day loss that flattens + halts the day
const DAY_LOCK_FRAC = 0.03;    // UTC-day profit that caps gross at 0.8x
const DAY_TRAIL_FRAC = 0.012;  // giveback from day peak that flattens

if (!/^[0-9a-f]{8}$/.test(COMMIT8)) { console.error("RACE_COMMIT8 must be 8 hex chars"); process.exit(1); }
if (!DRY_RUN && !API_KEY) { console.error("CT_API_KEY is required (or set DRY_RUN=1)"); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const pct = (x) => `${(x * 100).toFixed(3)}%`;
const perpSymbol = (coin) => `${coin}-PERP.HYPERLIQUID`;

function defaultState() {
  return {
    seq: 0, fillsEst: 0, startEquity: null,
    dayKey: null, dayStartEquity: null, dayPeakEquity: null, dayHalted: false, dayLocked: false,
    peakUnrealized: {}, cooldownUntil: {}, availablePerps: null, qtyIncrements: null, firstSeenAt: null,
  };
}
function loadState() {
  try {
    if (existsSync(STATE_FILE)) return { ...defaultState(), ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
  } catch (err) { console.error(`${nowIso()} state load failed, starting fresh: ${err.message}`); }
  return defaultState();
}
function saveState(state) {
  try { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n"); }
  catch (err) { console.error(`${nowIso()} state save failed: ${err.message}`); }
}

async function api(path, options = {}) {
  // predicted.gg closes keep-alive sockets aggressively; a reused socket
  // surfaces as "fetch failed". Force a fresh connection per call and retry
  // transient socket failures. Order POSTs are safe to retry: the
  // client_order_id is the idempotency key.
  let res = null, lastErr = null;
  for (let attempt = 1; attempt <= 3 && !res; attempt++) {
    try {
      res = await fetch(`${API_BASE}${path}`, {
        ...options,
        signal: AbortSignal.timeout(30_000),
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
          Connection: "close",
          ...(options.headers || {}),
        },
      });
    } catch (err) { lastErr = err; if (attempt < 3) await sleep(1500 * attempt); }
  }
  if (!res) throw lastErr || new Error(`${path} fetch failed`);
  if (res.status === 429) {
    const waitSec = Math.min(120, Math.max(1, Number(res.headers.get("retry-after") || 30) || 30));
    console.error(`${nowIso()} rate limited (429), waiting ${waitSec}s`);
    await sleep(waitSec * 1000);
    throw new Error("rate limited (429)");
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${String(text).slice(0, 300)}`);
  return body;
}

async function fetchCandles(coin) {
  const pair = coin === "BTC" ? "XBTUSD" : `${coin}USD`;
  const url = `https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=15`;
  const res = await fetch(url, { headers: { "User-Agent": "meridian-current-desk/1.0", Connection: "close" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`kraken ${coin} HTTP ${res.status}`);
  const body = await res.json();
  if (body.error?.length) throw new Error(`kraken ${coin}: ${body.error.join(",")}`);
  const key = Object.keys(body.result).find((k) => k !== "last");
  return body.result[key].map((r) => ({ time: r[0], close: Number(r[4]) }));
}

function signalFromCandles(candles) {
  // Kraken 15m candles, 720 bars = 7.5 days. Slow horizons only: hourly
  // rotation churned to death in backtest; winners hold a trend for days.
  const closes = candles.map((c) => c.close);
  const n = closes.length;
  if (n < 320) return null;
  const last = closes[n - 1];
  const ret = (bars) => last / closes[n - 1 - bars] - 1;
  const ret1h = ret(4), ret4h = ret(16), ret12h = ret(48), ret24h = ret(96), ret72h = ret(288);
  const rets = [];
  for (let i = n - 96; i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol15m = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length) || 0.001;
  const vol24h = vol15m * Math.sqrt(96);
  const score = (0.2 * ret4h * Math.sqrt(6) + 0.3 * ret12h * Math.sqrt(2) + 0.3 * ret24h + 0.2 * ret72h / Math.sqrt(3)) / Math.max(vol24h, 0.005);
  let ema = closes[n - 96];
  const k = 2 / (16 + 1); // ~4h EMA on 15m bars
  for (let i = n - 95; i < n; i++) ema = closes[i] * k + ema * (1 - k);
  return { price: last, ret1h, ret4h, ret12h, ret24h, ret72h, vol24h, score, ema4h: ema, aboveEma: last > ema };
}

// Venue qty steps (GET /v1/instruments qty_increment, verified 29 Dec 2026).
// Partial-reduce orders MUST be floored to the instrument step: sending an
// 8-decimal qty is refused HTTP 422 qty_increment, which silently disabled
// the profit-lock trim (gross could never fall to the 0.8x cap). Live
// increments refresh from the venue in availablePerpCoins(); this table is
// the fallback when that fetch has not succeeded yet.
const FALLBACK_QTY_INCREMENTS = {
  BTC: 0.00001, ETH: 0.0001, SOL: 0.01, ZEC: 0.01, XRP: 1,
  DOGE: 1, NEAR: 0.1, HYPE: 0.01, UNI: 0.1, AAVE: 0.01,
};
function qtyIncrement(state, coin) {
  const live = Number(state?.qtyIncrements?.[coin]);
  if (Number.isFinite(live) && live > 0) return live;
  return FALLBACK_QTY_INCREMENTS[coin] || 0.01;
}
function floorQty(qty, increment) {
  const step = Number(increment) > 0 ? Number(increment) : 0.01;
  // +1e-6 of a step absorbs float error (252.15 / 0.01 = 25214.999...).
  const steps = Math.floor(Math.abs(qty) / step + 1e-6);
  return steps * step;
}
function fmtQty(qty, increment) {
  const floored = floorQty(qty, increment);
  if (!(floored > 0)) return "0";
  const decimals = Math.min(8, Math.max(0, Math.ceil(-Math.log10(increment || 0.01))));
  return floored.toFixed(decimals).replace(/\.?0+$/, "") || "0";
}

async function sendOrder(state, decisions, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState(state); // persist seq before sending so ids never repeat
  const body = {
    client_order_id: clientOrderId,
    symbol: order.symbol,
    asset_class: "crypto",
    side: order.side,
    type: "market",
    time_in_force: "gtc",
    ...(order.notional != null ? { notional: order.notional.toFixed(2) } : { qty: order.qty }),
  };
  const label = `${order.side.toUpperCase()} ${order.symbol} ${order.notional != null ? "$" + body.notional : "qty " + body.qty}`;
  if (DRY_RUN) { decisions.push(`${label} [dry ${clientOrderId}] ${order.reason}`); state.fillsEst += 1; return true; }
  try {
    const accepted = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
    state.fillsEst += 1;
    decisions.push(`${label} [${clientOrderId}] ${order.reason} status=${accepted.order?.status ?? "accepted"}`);
    return true;
  } catch (err) {
    decisions.push(`${label} FAILED ${err.message}`);
    if (/HTTP 403/.test(err.message)) decisions.push("APPROVAL-GATE-SUSPECT: 403 on order path");
    return false;
  }
}

async function availablePerpCoins(state) {
  if (state.availablePerps && state.qtyIncrements) return state.availablePerps;
  if (DRY_RUN) return UNIVERSE;
  try {
    const body = await api("/v1/instruments?asset_class=crypto&instrument_type=perp&limit=100");
    const items = Array.isArray(body?.items) ? body.items : [];
    const syms = new Set(items.map((i) => String(i.symbol)));
    const increments = {};
    for (const i of items) {
      const coin = String(i.symbol).split("-")[0];
      const inc = Number(i.qty_increment);
      if (UNIVERSE.includes(coin) && Number.isFinite(inc) && inc > 0) increments[coin] = inc;
    }
    if (Object.keys(increments).length) state.qtyIncrements = increments;
    const coins = UNIVERSE.filter((c) => syms.has(perpSymbol(c)));
    if (coins.length >= 5) { state.availablePerps = coins; saveState(state); return coins; }
    if (state.availablePerps) { saveState(state); return state.availablePerps; }
    console.error(`${nowIso()} instruments list gave ${coins.length} known perps; using full universe`);
  } catch (err) { console.error(`${nowIso()} instruments fetch failed (${err.message}); using full universe`); }
  return UNIVERSE;
}

async function runCycle(state) {
  const now = Date.now();
  const decisions = [];
  let equity = 100000, positions = [];
  if (!DRY_RUN) {
    const account = await api("/v1/account");
    equity = Number(account.equity);
    const posBody = await api("/v1/positions");
    positions = (Array.isArray(posBody?.items) ? posBody.items : [])
      .filter((p) => String(p.symbol).endsWith("-PERP.HYPERLIQUID") && Number(p.qty) !== 0)
      .map((p) => ({
        symbol: String(p.symbol), coin: String(p.symbol).split("-")[0],
        qty: Number(p.qty), qtyStr: String(p.qty),
        mark: Number(p.mark_price || 0), avgCost: Number(p.avg_cost || 0),
        marketValue: Number(p.market_value ?? (Number(p.qty) * Number(p.mark_price || 0))),
      }));
  }
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity: ${equity}`);
  if (!state.firstSeenAt) state.firstSeenAt = now;
  if (state.startEquity == null) state.startEquity = equity;

  // UTC day bookkeeping for the MPPM daily-split guards.
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    state.dayPeakEquity = equity;
    state.dayHalted = false;
    state.dayLocked = false;
    decisions.push(`UTC day ${dayKey} started, day-start equity $${equity.toFixed(2)}`);
  }
  if (equity > state.dayPeakEquity) state.dayPeakEquity = equity;
  const dayPnlFrac = (equity - state.dayStartEquity) / state.dayStartEquity;

  const coins = await availablePerpCoins(state);
  const signals = {};
  // Parallel candle fetch: sequential fetches let one slow Kraken response
  // stall the whole cycle past its poll interval.
  const fetched = await Promise.allSettled(coins.map(async (coin) => [coin, signalFromCandles(await fetchCandles(coin))]));
  fetched.forEach((result, i) => {
    if (result.status === "fulfilled" && result.value[1]) signals[result.value[0]] = result.value[1];
    else if (result.status === "rejected") decisions.push(`${coins[i]} candle error: ${result.reason.message}`);
  });
  if (Object.keys(signals).length === 0) throw new Error("no candle data for any coin");

  const posByCoin = Object.fromEntries(positions.map((p) => [p.coin, p]));
  const notionalOf = (coin) => {
    const p = posByCoin[coin];
    if (!p) return 0;
    const price = p.mark || signals[coin]?.price || 0;
    return p.qty * price; // signed
  };

  const ordered = new Set();
  // Move a coin's signed notional toward target in <=24%-of-equity chunks.
  const adjust = async (coin, targetNotional, reason) => {
    const symbol = perpSymbol(coin);
    const price = signals[coin]?.price || posByCoin[coin]?.mark || 0;
    if (!price) return false;
    let current = notionalOf(coin);
    let delta = targetNotional - current;
    let moved = false;
    let guard = 0;
    while (Math.abs(delta) >= MIN_ORDER_USD && guard++ < 20) {
      const chunk = Math.sign(delta) * Math.min(Math.abs(delta), CHUNK_FRAC * equity);
      const reducing = current !== 0 && Math.sign(chunk) !== Math.sign(current);
      let ok;
      if (reducing && Math.abs(chunk) >= Math.abs(current) - MIN_ORDER_USD && targetNotional === 0) {
        // Full close: held qty floored to the instrument step (venue fills
        // already land on the step, so this is the exact held qty).
        const p = posByCoin[coin];
        const qty = fmtQty(p.qty, qtyIncrement(state, coin));
        if (qty === "0") { decisions.push(`${coin} close skipped: qty below step`); break; }
        ok = await sendOrder(state, decisions, { symbol, side: p.qty > 0 ? "sell" : "buy", qty, reason });
        if (ok) { current = 0; delete posByCoin[coin]; }
      } else if (reducing) {
        // Partial reduce: floor qty to the instrument step or the venue
        // refuses it (HTTP 422 qty_increment).
        const qty = fmtQty(Math.abs(chunk) / price, qtyIncrement(state, coin));
        if (qty === "0") { decisions.push(`${coin} reduce skipped: qty below step`); break; }
        ok = await sendOrder(state, decisions, {
          symbol, side: current > 0 ? "sell" : "buy", qty, reason,
        });
        if (ok) current += chunk;
      } else {
        ok = await sendOrder(state, decisions, {
          symbol, side: chunk > 0 ? "buy" : "sell", notional: Math.abs(chunk), reason,
        });
        if (ok) current += chunk;
      }
      if (!ok) break;
      moved = true;
      delta = targetNotional - current;
      if (targetNotional === 0 && current === 0) break;
    }
    if (moved) ordered.add(coin);
    return moved;
  };
  const flattenAll = async (reason) => {
    for (const coin of Object.keys(posByCoin)) await adjust(coin, 0, reason);
  };

  const msToEnd = RACE_END - now;
  const flattenNow = msToEnd <= 30 * 60 * 1000;
  const noNewEntries = msToEnd <= 60 * 60 * 1000;

  // --- Day guards and race-end flatten take priority. ---
  if (flattenNow) {
    await flattenAll("race end: flatten");
    state.dayHalted = true;
  } else if (!state.dayHalted && dayPnlFrac <= DAY_STOP_FRAC) {
    await flattenAll(`day stop: day P&L ${pct(dayPnlFrac)} <= ${pct(DAY_STOP_FRAC)}`);
    state.dayHalted = true;
    decisions.push("halted for the UTC day");
  } else if (!state.dayHalted && dayPnlFrac >= DAY_LOCK_FRAC && !state.dayLocked) {
    state.dayLocked = true;
    decisions.push(`day profit lock armed at ${pct(dayPnlFrac)}: gross capped at 0.8x`);
  } else if (!state.dayHalted && state.dayLocked &&
             (state.dayPeakEquity - equity) / state.dayStartEquity >= DAY_TRAIL_FRAC) {
    await flattenAll("day trailing lock: gave back 1.2% from day peak after +3%");
    state.dayHalted = true;
  }

  // --- Per-position exits: stop and trailing, on venue mark vs avg cost. ---
  for (const coin of Object.keys(posByCoin)) {
    const p = posByCoin[coin];
    if (!p.avgCost || !(p.mark || signals[coin]?.price)) continue;
    const mark = p.mark || signals[coin].price;
    const dir = Math.sign(p.qty);
    const unrealized = dir * (mark / p.avgCost - 1);
    const peak = Math.max(state.peakUnrealized[coin] ?? unrealized, unrealized);
    state.peakUnrealized[coin] = peak;
    if (unrealized <= -STOP_FRAC) {
      if (await adjust(coin, 0, `stop ${pct(unrealized)} <= -${pct(STOP_FRAC)}`)) {
        state.cooldownUntil[coin] = now + COOLDOWN_MS;
        delete state.peakUnrealized[coin];
      }
    } else if (peak >= TRAIL_ARM && peak - unrealized >= TRAIL_GIVEBACK) {
      if (await adjust(coin, 0, `trailing exit: peak ${pct(peak)}, now ${pct(unrealized)}`)) {
        state.cooldownUntil[coin] = now + COOLDOWN_MS / 2;
        delete state.peakUnrealized[coin];
      }
    }
  }
  for (const coin of Object.keys(state.peakUnrealized)) {
    if (!posByCoin[coin]) delete state.peakUnrealized[coin];
  }

  // --- Target book: top-N momentum, gross scaled by trend strength. ---
  if (!state.dayHalted && !noNewEntries) {
    const ranked = Object.entries(signals)
      .filter(([coin, s]) => Math.abs(s.score) >= (s.score < 0 ? 0.55 : 0.4) && (now >= (state.cooldownUntil[coin] || 0) || posByCoin[coin]))
      .sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score))
      .slice(0, TOP_N);
    const strength = ranked.length ? ranked.reduce((a, [, s]) => a + Math.abs(s.score), 0) / ranked.length : 0;
    let gross = GROSS_BASE + Math.min(1, Math.max(0, strength - 0.6)) * (GROSS_MAX - GROSS_BASE);
    if (state.dayLocked) gross = Math.min(gross, 0.8);
    const weights = ranked.map(([, s]) => Math.abs(s.score));
    const wSum = weights.reduce((a, b) => a + b, 0) || 1;
    const targets = {};
    ranked.forEach(([coin, s], i) => {
      const frac = Math.min(PER_COIN_CAP, gross * weights[i] / wSum);
      targets[coin] = Math.sign(s.score) * frac * equity;
    });
    // Hysteresis: a held coin is only closed when its trend actually dies
    // (score flips sign or fades below 0.15), not when it slips to #4.
    for (const coin of Object.keys(posByCoin)) {
      if (!(coin in targets) && !ordered.has(coin)) {
        const s = signals[coin];
        const heldDir = Math.sign(notionalOf(coin));
        if (!s || Math.sign(s.score) !== heldDir || Math.abs(s.score) < 0.15) {
          await adjust(coin, 0, "trend died: score faded or flipped");
          delete state.peakUnrealized[coin];
        }
      }
    }
    for (const [coin, target] of Object.entries(targets)) {
      if (ordered.has(coin)) continue;
      const current = notionalOf(coin);
      if (Math.abs(target - current) < REBALANCE_BAND * equity && current !== 0) continue;
      const s = signals[coin];
      await adjust(coin, target,
        `trend ${target > 0 ? "long" : "short"} ${(Math.abs(target) / equity).toFixed(2)}x score ${s.score.toFixed(2)} ret4h ${pct(s.ret4h)} ret24h ${pct(s.ret24h)} vol24h ${pct(s.vol24h)}`);
    }
  }

  saveState(state);
  const grossNow = positions.reduce((a, p) => a + Math.abs(notionalOf(p.coin)), 0) / equity;
  const posSummary = positions.length
    ? positions.map((p) => `${p.coin} ${(notionalOf(p.coin) / equity).toFixed(2)}x`).join(", ")
    : "flat";
  const top = Object.entries(signals).sort((a, b) => Math.abs(b[1].score) - Math.abs(a[1].score)).slice(0, 5)
    .map(([c, s]) => `${c} ${s.score.toFixed(2)}`).join(" | ");
  console.log(
    `${nowIso()} equity $${equity.toFixed(2)} dayPnl ${pct(dayPnlFrac)} gross ${grossNow.toFixed(2)}x ` +
    `fillsEst ${state.fillsEst} halted ${state.dayHalted} locked ${state.dayLocked} ` +
    `positions [${posSummary}] top [${top}] decisions: ${decisions.length ? decisions.join("; ") : "hold"}`,
  );
  return { equity, flat: positions.length === 0 };
}

async function main() {
  const state = loadState();
  console.log(`${nowIso()} meridian-current-desk starting dryRun=${DRY_RUN} once=${ONCE} commit8=${COMMIT8} pollSec=${POLL_MS / 1000} raceEnd=${new Date(RACE_END).toISOString()}`);
  for (;;) {
    let result = null;
    try { result = await runCycle(state); }
    catch (err) { console.error(`${nowIso()} cycle error: ${err.message}`); saveState(state); if (ONCE) process.exit(1); }
    if (ONCE) process.exit(0);
    if (Date.now() > RACE_END + 5 * 60 * 1000 && result?.flat) { console.log(`${nowIso()} race over and flat, exiting`); process.exit(0); }
    await sleep(POLL_MS);
  }
}

main();
