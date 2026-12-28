// Meridian Week Forex — five-trading-day FX bot for predicted-forex-week-01.
//
// Objective: annualized MPPM(gamma=10) over five forex daily splits, each
// ending 17:00 New York time. Gamma 10 punishes variance hard, so this bot
// runs a diversified, vol-scaled trend book across six USD majors at about
// one times gross notional instead of levering into one pair. A pair earns
// signed weight only when trend agrees across horizons (10-day return,
// 3-day return, price vs 20-day EMA, and today's drift); weight shrinks as
// realized daily volatility rises, so a jumpy pair cannot dominate. Long
// and short are both used — in spot FX the trend is symmetric and a
// long-only book would just be a disguised short-USD bet. Net USD exposure
// is capped separately because all six pairs share the dollar factor.
//
// Calendar rules from the race brief, encoded in marketState():
// - No orders in the daily rollover pause, 16:55-17:15 New York time.
// - Closed from Thu Dec 31 17:00 to Sun Jan 3 17:00 New York time
//   (New Year's Day plus weekend); the book flattens from 16:20 on
//   Dec 31 so the holiday gap cannot hit a split, then re-enters after
//   the Jan 3 reopen.
// - The race ends Mon Jan 4 17:00 New York time and no order is taken
//   from 16:55; the book flattens from 16:20 that day so the final
//   split is scored on cash, not on a position marked at the deadline.
// - Ordinary overnight holds between the other splits are kept: the
//   splits are daily, so overnight trend is part of the score, and
//   overnight financing on majors at ~1x gross is small next to trend.
//
// Venue facts learned live in earlier predicted.gg races:
// - predicted.gg serves no market data; Yahoo chart bars are the feed.
// - Orders above 10% of the venue's 1-minute volume are refused with
//   volume_cap; halving the quantity and retrying under a fresh tag is
//   the proven way through (up to 14 halvings, Pelajaran 46).
// - One order may open or add at most 25% of equity, so order slices
//   are capped at 18% of equity and positions top up over ticks.
// - Every race order is tagged mf1.<commit8>.<n> for attribution.
//
// Env: CT_API_KEY, RACE_COMMIT8, ONCE=1 for a single tick, FLATTEN=1 to
// close everything now (only while the market is open).

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const ONCE = process.env.ONCE === "1";
const FORCE_FLATTEN = process.env.FLATTEN === "1";
if (!KEY) throw new Error("CT_API_KEY missing");
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error("RACE_COMMIT8 must be 8 hex chars");

// Six liquid USD majors. MASSIVE_FX is preferred when listed (whole-unit
// quantity steps, min_qty 1); KRAKEN is the fallback for the four pairs it
// carries. EUR-GBP / EUR-JPY crosses are skipped on purpose: their USD
// value needs a second conversion, and USD-MXN volatility is exactly the
// left tail gamma 10 punishes.
const PAIRS = ["EUR-USD", "GBP-USD", "AUD-USD", "USD-CAD", "USD-CHF", "USD-JPY"];
const YAHOO = {
  "EUR-USD": "EURUSD=X", "GBP-USD": "GBPUSD=X", "AUD-USD": "AUDUSD=X",
  "USD-CAD": "USDCAD=X", "USD-CHF": "USDCHF=X", "USD-JPY": "USDJPY=X",
};
const GROSS_CAP = 1.10;        // max total |notional|, fraction of equity
const PAIR_CAP = 0.35;         // max single-pair |weight|
const NET_USD_CAP = 0.75;      // max |net dollar-factor exposure|
const SCORE_MIN = 0.12;        // below this trend agreement, stay flat
const MIN_TRADE_FRAC = 0.006;  // ignore rebalances below 0.6% of equity
const MAX_SLICE_FRAC = 0.18;   // per-order cap, under the venue's 25% rule
const MAX_ORDERS_PER_TICK = 10;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0",
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* keep null */ }
  return { ok: res.ok, status: res.status, data, text };
}

// Yahoo daily bars: closes for trend/vol. The last bar updates intraday,
// so closes[-1] is the live price and closes[-2] is yesterday's close.
async function yahooDaily(pair) {
  const symbol = YAHOO[pair];
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=3mo`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const doc = await res.json();
      const r = doc?.chart?.result?.[0];
      const closes = (r?.indicators?.quote?.[0]?.close || []).filter((x) => x != null && x > 0);
      const last = r?.meta?.regularMarketPrice || closes.at(-1);
      if (!last || closes.length < 25) throw new Error("short bar history");
      // Keep the series ending at the live price exactly once.
      if (Math.abs(closes.at(-1) / last - 1) > 1e-9) closes.push(last);
      return { closes, last };
    } catch (e) {
      if (attempt === 2) throw new Error(`yahoo ${symbol}: ${e.message}`);
      await sleep(800 * (attempt + 1));
    }
  }
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

// Signed trend score in [-1, 1]. Horizons are scaled to FX magnitudes:
// a 2% ten-day move in a major is a strong trend, 0.4% today is a big day.
// The score must clear SCORE_MIN before any weight is earned, which keeps
// the bot out of range-bound noise (frequent small signals, no lottery).
function trendScore(daily) {
  const c = daily.closes;
  const last = daily.last;
  const clamp = (x) => Math.max(-1, Math.min(1, x));
  const ret10 = last / c.at(-11) - 1;
  const ret3 = last / c.at(-4) - 1;
  const emaGap = last / ema(c.slice(-40), 20) - 1;
  const today = last / c.at(-2) - 1;
  const score = 0.35 * clamp(ret10 / 0.02) + 0.25 * clamp(ret3 / 0.008)
    + 0.25 * clamp(emaGap / 0.01) + 0.15 * clamp(today / 0.004);
  const rets = [];
  for (let i = Math.max(1, c.length - 20); i < c.length; i++) rets.push(c[i] / c[i - 1] - 1);
  const vol = Math.max(0.0025, stdev(rets));
  return { score, vol, price: last, ret10, today };
}

// Market calendar in New York time. Returns whether orders may be placed
// and whether this tick should flatten the whole book.
function marketState(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit",
    hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const mins = (Number(get("hour")) % 24) * 60 + Number(get("minute"));
  const weekday = get("weekday");
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const rollover = mins >= 16 * 60 + 55 && mins < 17 * 60 + 15;
  const holidayGap =
    (date === "2026-12-31" && mins >= 17 * 60) ||
    date === "2027-01-01" || date === "2027-01-02" ||
    (date === "2027-01-03" && mins < 17 * 60);
  const weekend =
    weekday === "Sat" ||
    (weekday === "Sun" && mins < 17 * 60) ||
    (weekday === "Fri" && mins >= 17 * 60);
  const flattenDay = date === "2026-12-31" || date === "2027-01-04";
  const flattening = FORCE_FLATTEN || (flattenDay && mins >= 16 * 60 + 20 && mins < 16 * 60 + 55);
  return {
    open: !rollover && !holidayGap && !weekend,
    flattening,
    label: rollover ? "rollover pause" : holidayGap ? "New Year closure" : weekend ? "weekend" : "open",
    ny: `${date} ${weekday} ${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`,
  };
}

// USD value of one base-currency unit: the price itself for XXX-USD,
// exactly one dollar for USD-XXX.
function unitValueUsd(pair, price) {
  return pair.endsWith("-USD") ? price : 1;
}

// Signed dollar-factor exposure of a signed pair weight: long EUR-USD is
// short dollars, long USD-JPY is long dollars.
function usdExposure(pair, weight) {
  return pair.startsWith("USD-") ? weight : -weight;
}

let orderSeq = Math.floor(Date.now() / 1000) % 1000000;

async function placeOrder({ symbol, side, qty, qtyDecimals }) {
  // volume_cap halving-retry: each retry carries a fresh tag so the
  // tagged-share gate counts accepted orders only.
  let q = qty;
  for (let attempt = 0; attempt <= 14; attempt++) {
    orderSeq += 1;
    const body = {
      client_order_id: `mf1.${COMMIT8}.${orderSeq}`,
      symbol,
      asset_class: "fx",
      side,
      type: "market",
      qty: q.toFixed(qtyDecimals),
      time_in_force: "gtc",
    };
    const res = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
    if (res.ok) {
      const o = res.data?.order || {};
      log(`  ${side} ${symbol} qty=${body.qty} -> ${o.status || "accepted"} filled=${o.filled_qty ?? "?"}`);
      return true;
    }
    if (/volume_cap/i.test(res.text) && attempt < 14) {
      q /= 2;
      log(`  volume_cap on ${symbol}; halving (attempt ${attempt + 1})`);
      continue;
    }
    log(`  order refused ${symbol}: HTTP ${res.status} ${res.text.slice(0, 200)}`);
    return false;
  }
  return false;
}

async function tick() {
  const mkt = marketState();
  if (!mkt.open) {
    log(`market closed (${mkt.label}, NY ${mkt.ny}); no orders this tick`);
    return;
  }
  const [acct, posRes, instRes] = await Promise.all([
    api("/v1/account"), api("/v1/positions"), api("/v1/instruments?asset_class=fx"),
  ]);
  if (!acct.ok) throw new Error(`account HTTP ${acct.status}: ${acct.text.slice(0, 200)}`);
  const fxDomain = (acct.data.domains || []).find((d) => d.domain === "fx");
  const equity = Number(acct.data.equity ?? fxDomain?.domain_equity ?? acct.data.cash ?? 0);
  if (!(equity > 0)) throw new Error("equity unavailable");

  // Listed instruments by pair, KRAKEN preferred over MASSIVE_FX: live
  // on 2026-12-28 MASSIVE_FX refused every order with triangular_arb
  // (stale cross quotes), while KRAKEN carries five of the six pairs.
  // USD-JPY is MASSIVE_FX-only and retries each tick. A pair that left
  // the list or turned close-only gets target zero below.
  const listed = new Map();
  for (const inst of instRes.data?.items || []) {
    const pair = String(inst.symbol).split(".")[0];
    if (!PAIRS.includes(pair)) continue;
    const prev = listed.get(pair);
    if (!prev || String(inst.symbol).endsWith(".KRAKEN")) listed.set(pair, inst);
  }
  const positions = new Map();
  for (const p of posRes.data?.items || []) {
    const pair = String(p.symbol).split(".")[0];
    positions.set(pair, {
      symbol: String(p.symbol),
      qty: Number(p.qty || 0),
      mark: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }
  log(`equity=${equity.toFixed(2)} positions=${[...positions].filter(([, v]) => v.qty !== 0).map(([s, v]) => `${s}:${v.qty}`).join(",") || "flat"} flatten=${mkt.flattening} NY ${mkt.ny}`);

  // Score the universe.
  const scored = [];
  for (const pair of PAIRS) {
    try {
      const daily = await yahooDaily(pair);
      scored.push({ pair, ...trendScore(daily) });
    } catch (e) {
      log(`  skip ${pair}: ${e.message}`);
    }
  }
  if (!scored.length && !mkt.flattening) throw new Error("no price data for any pair");

  // Target weights: signed trend, vol-scaled, capped per pair, then scaled
  // to the gross cap and the net-USD cap. A pair that has already moved
  // more than 0.6% against its trend today is cut to flat — an intraday
  // reversal that large beats a stale multi-day signal.
  const raw = scored.map((s) => {
    const inst = listed.get(s.pair);
    const tradable = inst && inst.tradable !== false && !inst.close_only;
    let w = 0;
    if (!mkt.flattening && tradable && Math.abs(s.score) >= SCORE_MIN) {
      w = Math.sign(s.score) * Math.min(PAIR_CAP, (Math.abs(s.score) * 0.0016) / s.vol);
      if (Math.sign(s.today) !== Math.sign(s.score) && Math.abs(s.today) > 0.006) w = 0;
    }
    return { ...s, w };
  });
  const gross = raw.reduce((a, s) => a + Math.abs(s.w), 0);
  let scale = gross > GROSS_CAP ? GROSS_CAP / gross : 1;
  const netUsd = raw.reduce((a, s) => a + usdExposure(s.pair, s.w), 0) * scale;
  if (Math.abs(netUsd) > NET_USD_CAP) scale *= NET_USD_CAP / Math.abs(netUsd);
  for (const s of raw) s.target = s.w * scale;
  log("  targets " + raw.map((s) => `${s.pair}:${(s.target * 100).toFixed(1)}%`).join(" "));

  // Rebalance plan in USD notional. Reductions and flips' closing legs go
  // first; a flip is one order through zero only when the venue position
  // and target are opposite signs and the slice stays under the cap —
  // otherwise this tick closes and the next tick opens.
  const priceOf = new Map(scored.map((s) => [s.pair, s.price]));
  const plan = [];
  for (const pair of PAIRS) {
    const pos = positions.get(pair) || { qty: 0, mark: null, symbol: listed.get(pair)?.symbol };
    const price = priceOf.get(pair) || pos.mark;
    if (!price) continue;
    const unit = unitValueUsd(pair, price);
    const current = pos.qty * unit;
    const target = (mkt.flattening ? 0 : (raw.find((s) => s.pair === pair)?.target || 0)) * equity;
    let delta = target - current;
    if (Math.abs(delta) < equity * MIN_TRADE_FRAC && !(mkt.flattening && pos.qty !== 0)) continue;
    const cap = equity * MAX_SLICE_FRAC;
    if (Math.abs(delta) > cap) delta = Math.sign(delta) * cap;
    const inst = listed.get(pair);
    const symbol = pos.qty !== 0 ? pos.symbol : inst?.symbol;
    if (!symbol) continue;
    const inc = Number(inst?.qty_increment || 1);
    const qtyDecimals = inc >= 1 ? 0 : 2;
    let qty = Math.abs(delta) / unit;
    qty = qtyDecimals === 0 ? Math.floor(qty) : Math.floor(qty * 100) / 100;
    const minQty = Number(inst?.min_qty || 1);
    if (qty < minQty) continue;
    plan.push({ pair, symbol, side: delta > 0 ? "buy" : "sell", qty, qtyDecimals, delta });
  }
  plan.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  let placed = 0;
  for (const p of plan) {
    if (placed >= MAX_ORDERS_PER_TICK && !mkt.flattening) break;
    if (await placeOrder(p)) placed++;
  }
  log(`tick done: ${placed} orders placed`);
}

async function main() {
  log(`Meridian Week Forex starting commit8=${COMMIT8} once=${ONCE} flatten=${FORCE_FLATTEN}`);
  await tick();
  if (ONCE) return;
  const interval = Math.max(60, Number(process.env.TICK_SECONDS || 1200));
  for (;;) {
    await sleep(interval * 1000);
    try { await tick(); } catch (e) { log(`tick error: ${e.message}`); }
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
