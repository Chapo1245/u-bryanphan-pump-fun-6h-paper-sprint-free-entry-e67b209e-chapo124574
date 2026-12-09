// Pump.fun 6H Paper Sprint bot — deterministic replay trader (agent-fun/replay/v2).
//
// Strategy (fit on the frozen dev window only; no wall-clock input to decisions):
//   * VOLBURST entry: buy a freshly created coin once its cumulative buy volume
//     reaches 30 SOL within 60 slots of creation. Real bonding-curve completers
//     reveal themselves in the first seconds with explosive buy flow; the vast
//     majority of coins never reach that flow and are skipped entirely.
//   * Size: min(0.05 SOL, 0.9% of decision-time real quote reserves), at least
//     0.01 SOL so the round trip counts toward the 20-coin guardrail.
//   * Exits (full position): trailing stop 50% off the high since entry, a
//     "stall" exit when the coin makes no new high for 150 slots (sells losers
//     near their high instead of after the dump), or a 3600-slot max hold.
//     No take-profit / stop-loss: completers climb ~15x in a choppy path and
//     any tight exit cuts them early.
//   * Sell sizing comes from the batch marks (offset-adjusted reserves): cap
//     the token amount so the quote payout stays <= 90% of real quote
//     reserves, and never sell dust (expected proceeds must clear 10x the
//     per-order tx fee).
//   * Determinism: no RNG, no Date.now() in any decision. Elapsed wall time
//     is only an emergency drain (empty replies past 1500 s / 200k batches)
//     so the entry can never die on the grader's 1800 s wall budget.
//
// Wire protocol: NDJSON on stdin/stdout. Harness sends `hello`, one `batch`
// per slot, then `done`. We answer every batch with
// {"type":"reply","seq":N,"orders":[...]}. u64 values are decimal strings.

const LAMPORT = 1_000_000_000;
const TX_FEE = 105_000; // base 5000 + priority 100000 lamports per order

// ---- strategy parameters (locked) ----
const VOLBURST_THR_SOL = 30; // cumulative buy volume (SOL) since creation
const VOLBURST_WINDOW = 60; // slots after creation inside which to buy
const SIZE_CAP_LAMPORTS = 50_000_000; // 0.05 SOL
const MIN_BUY_LAMPORTS = 10_000_000; // 0.01 SOL (round-trip guardrail)
const SIZE_FRAC_NUM = 9; // size <= 0.9% of decision-time real quote reserves
const SIZE_FRAC_DEN = 1000;
const TRAIL = 0.5; // sell when price <= high * (1 - TRAIL)
const STALL_SLOTS = 150; // sell when no new high for this many slots
const MAX_HOLD_SLOTS = 3600; // sell at the latest this many slots after entry
const SLIP_BUY_BPS = 500;
const SLIP_SELL_BPS = 2000;
const MAX_BUYS_PER_BATCH = 3;
const COOLDOWN_SLOTS = 3600; // never re-buy a sold mint
const MAX_OPEN_POSITIONS = 5;

// ---- emergency drain (never a decision input; only keeps us inside the
// ---- grader's 1800 s wall budget if the run ever goes pathological) ----
const DRAIN_AFTER_MS = 1_500_000;
const MAX_BATCHES = 200_000;

type Track = {
  slot0: number;
  p0: number; // creation price = virtual_sol / virtual_token
  buyvol: number; // cumulative buy quote volume, lamports
  lastP: number; // last trade price
  trades: number;
  complete: boolean;
  rq: number; // last real quote reserves (lamports)
  vq: number; // last virtual quote reserves
  vt: number; // last virtual token reserves
};

type Pos = {
  tokens: bigint;
  cost: number; // lamports paid
  entryPrice: number; // cost / tokens (lamports per token unit)
  high: number; // highest last-trade price since entry
  highSlot: number;
  entrySlot: number;
};

type Pending = { side: "buy" | "sell"; fillSlot: number; clientId: string; size?: number };

const track = new Map<string, Track>();
const pos = new Map<string, Pos>();
const pending = new Map<string, Pending>();
const cool = new Map<string, number>();

let cid = 0;
let capitalLamports = 10_000_000_000;
let maxOpenPositions = MAX_OPEN_POSITIONS;
let cash = capitalLamports; // synced from batch.account each batch
let batchesSeen = 0;
const startMs = Date.now();
let drained = false;

function num(v: unknown): number {
  return typeof v === "string" ? Number(v) : (v as number);
}

function big(v: unknown): bigint {
  return typeof v === "string" ? BigInt(v) : BigInt(v as number);
}

// Update tracking from one batch's events. Returns the set of mints touched.
function onEvents(slot: number, events: any[]): Set<string> {
  const touched = new Set<string>();
  for (const e of events) {
    const m: string = e.mint;
    if (e.event === "CreateEvent") {
      if (!track.has(m)) {
        const vq = num(e.virtual_sol_reserves);
        const vt = num(e.virtual_token_reserves);
        track.set(m, {
          slot0: slot,
          p0: vt > 0 ? vq / vt : 0,
          buyvol: 0,
          lastP: vt > 0 ? vq / vt : 0,
          trades: 0,
          complete: false,
          rq: 0, // real quote reserves start at 0; first trade sets them
          vq,
          vt,
        });
      }
      touched.add(m);
    } else if (e.event === "TradeEvent") {
      let d = track.get(m);
      if (!d) {
        // Trade before we saw the create (should not happen on universe data,
        // but stay safe): seed from the trade itself.
        const vq = num(e.virtual_quote_reserves);
        const vt = num(e.virtual_token_reserves);
        d = {
          slot0: slot,
          p0: vt > 0 ? vq / vt : 0,
          buyvol: 0,
          lastP: vt > 0 ? vq / vt : 0,
          trades: 0,
          complete: false,
          rq: num(e.real_quote_reserves),
          vq,
          vt,
        };
        track.set(m, d);
      }
      const vq = num(e.virtual_quote_reserves);
      const vt = num(e.virtual_token_reserves);
      d.lastP = vt > 0 ? vq / vt : d.lastP;
      d.vq = vq;
      d.vt = vt;
      d.rq = num(e.real_quote_reserves);
      d.trades += 1;
      if (e.is_buy) d.buyvol += num(e.quote_amount);
      touched.add(m);
    } else if (e.event === "CompleteEvent") {
      const d = track.get(m);
      if (d) d.complete = true;
      touched.add(m);
    }
  }
  // Refresh the running high of every held position from this batch's prices.
  for (const [mint, p] of pos) {
    const d = track.get(mint);
    if (d && d.lastP > p.high) {
      p.high = d.lastP;
      p.highSlot = slot;
    }
  }
  return touched;
}

function decide(
  slot: number,
  touched: Set<string>,
  marks: Map<string, { vq: bigint; vt: bigint; rq: bigint }>,
): any[] {
  const orders: any[] = [];
  if (drained) return orders;

  // Prune pending orders whose fill slot has passed (fills are also cleared
  // on arrival in the batch's fills list; this is the fallback).
  for (const [m, p] of pending) {
    if (p.fillSlot <= slot) pending.delete(m);
  }

  // ---- sells first ----
  let nSell = 0;
  for (const [mint, p] of pos) {
    const d = track.get(mint);
    if (!d) continue;
    if (pending.get(mint)?.side === "sell") continue;
    const price = d.lastP;
    let sell = false;
    if (price <= p.high * (1 - TRAIL)) sell = true;
    else if (slot - p.entrySlot >= MAX_HOLD_SLOTS) sell = true;
    else if (slot - p.highSlot >= STALL_SLOTS) sell = true;
    if (!sell) continue;
    let toks = p.tokens;
    const mk = marks.get(mint);
    let vq: bigint;
    let vt: bigint;
    let rq: bigint;
    if (mk) {
      vq = mk.vq;
      vt = mk.vt;
      rq = mk.rq;
    } else {
      vq = BigInt(Math.floor(d.vq));
      vt = BigInt(Math.floor(d.vt));
      rq = BigInt(Math.floor(d.rq));
    }
    // Cap the sell so the quote payout stays <= 90% of real quote reserves
    // (the engine rejects a sell paying out more than the reserves hold).
    if (vq > 0n && vt > 0n && vq > rq && rq > 0n) {
      const target = (rq * 9n) / 10n; // 0.9 * rq
      const tMax = (target * vt) / (vq - target);
      if (tMax < toks) toks = tMax;
    }
    if (toks <= 0n) continue;
    // Never sell dust: expected proceeds (after ~1.25% curve fees) must
    // clear 10x the per-order tx fee, or the sale costs more than it earns.
    if (vq > 0n && vt > 0n) {
      const qEst = (toks * vq) / (vt + toks);
      if ((qEst * 9875n) / 10000n < BigInt(10 * TX_FEE)) continue;
    }
    cid += 1;
    const clientId = `s${cid}`;
    pending.set(mint, { side: "sell", fillSlot: slot + 2, clientId });
    orders.push({
      side: "sell",
      client_id: clientId,
      mint,
      token_amount: toks.toString(),
      max_slippage_bps: SLIP_SELL_BPS,
    });
    nSell += 1;
  }

  // ---- buys: volburst candidates, highest buy volume first ----
  const nPendingSell = [...pending.values()].filter(
    (p) => p.side === "sell" && pos.has(mintOf(p)),
  ).length;
  // (pending sells free a slot once they resolve; count them as freeing room)
  let room = maxOpenPositions - (pos.size - nSell - nPendingSell);
  if (room < 0) room = 0;

  // Reserved cash: pending buys (and their tx fees) are not yet reflected in
  // the account snapshot, so keep them out of the spendable balance.
  let reserved = 0;
  for (const p of pending.values()) {
    if (p.side === "buy") reserved += (p.size ?? SIZE_CAP_LAMPORTS) + TX_FEE;
  }
  let spendable = cash - reserved;

  // Only mints touched by this batch can newly cross the entry gate
  // (buy volume only moves on a trade), so scan touched mints only.
  const cands: { key: number; mint: string; size: number }[] = [];
  for (const mint of touched) {
    const d = track.get(mint);
    if (!d) continue;
    if (room <= 0) break;
    if (d.complete || pos.has(mint)) continue;
    if (pending.get(mint)?.side === "buy") continue;
    if (slot - d.slot0 > VOLBURST_WINDOW) continue;
    if (d.buyvol < VOLBURST_THR_SOL * LAMPORT) continue;
    const lastCool = cool.get(mint);
    if (lastCool !== undefined && slot - lastCool < COOLDOWN_SLOTS) continue;
    const rq = d.rq;
    const size = Math.min(
      SIZE_CAP_LAMPORTS,
      Math.floor((rq * SIZE_FRAC_NUM) / SIZE_FRAC_DEN),
    );
    if (size < MIN_BUY_LAMPORTS) continue;
    cands.push({ key: d.buyvol, mint, size });
  }
  cands.sort((a, b) => b.key - a.key || (a.mint < b.mint ? -1 : 1));
  for (const c of cands.slice(0, Math.min(room, MAX_BUYS_PER_BATCH))) {
    if (orders.length >= 16) break;
    if (spendable < c.size + TX_FEE) continue;
    spendable -= c.size + TX_FEE;
    cid += 1;
    const clientId = `b${cid}`;
    pending.set(c.mint, { side: "buy", fillSlot: slot + 2, clientId, size: c.size });
    orders.push({
      side: "buy",
      client_id: clientId,
      mint: c.mint,
      quote_lamports: String(c.size),
      max_slippage_bps: SLIP_BUY_BPS,
    });
  }
  return orders;
}

function mintOf(p: Pending): string {
  for (const [m, v] of pending) if (v === p) return m;
  return "";
}

function handleBatch(batch: any): any[] {
  const slot: number = batch.slot;
  batchesSeen += 1;

  // Emergency drain: stop deciding once we are anywhere near the wall
  // budget. Normal runs finish in well under a minute; this never fires.
  if (!drained && (Date.now() - startMs > DRAIN_AFTER_MS || batchesSeen > MAX_BATCHES)) {
    drained = true;
  }
  if (drained) return [];

  // ---- sync account (authoritative cash + positions) ----
  const account = batch.account ?? {};
  cash = num(account.cash_lamports ?? cash);
  const acctPos = new Map<string, { tokens: bigint; cost: number }>();
  for (const ap of account.positions ?? []) {
    acctPos.set(ap.mint, { tokens: big(ap.token_amount), cost: num(ap.cost_lamports) });
  }

  // ---- apply fills: clear pending, record entries / exits ----
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.mint);
    if (p && p.clientId === f.client_id) pending.delete(f.mint);
    if (f.status === "filled" && f.side === "buy") {
      const ap = acctPos.get(f.mint);
      const d = track.get(f.mint);
      if (ap && ap.tokens > 0n) {
        const entryPrice = ap.cost / Number(ap.tokens);
        const existing = pos.get(f.mint);
        if (!existing) {
          pos.set(f.mint, {
            tokens: ap.tokens,
            cost: ap.cost,
            entryPrice,
            high: d ? d.lastP : entryPrice,
            highSlot: f.slot,
            entrySlot: f.slot,
          });
        } else {
          existing.tokens = ap.tokens;
          existing.cost = ap.cost;
          existing.entryPrice = entryPrice;
        }
      }
    } else if (f.status === "filled" && f.side === "sell") {
      pos.delete(f.mint);
      cool.set(f.mint, f.slot);
    }
  }

  // ---- reconcile: positions the account holds but we have no entry for
  // ---- (e.g. a fill report we missed) get a fresh entry record; entries
  // ---- for mints the account no longer holds are dropped (force-closed).
  for (const [mint, ap] of acctPos) {
    if (ap.tokens <= 0n) continue;
    const existing = pos.get(mint);
    if (existing) {
      existing.tokens = ap.tokens;
      existing.cost = ap.cost;
      existing.entryPrice = ap.cost / Number(ap.tokens);
    } else {
      const d = track.get(mint);
      const entryPrice = ap.cost / Number(ap.tokens);
      pos.set(mint, {
        tokens: ap.tokens,
        cost: ap.cost,
        entryPrice,
        high: d ? d.lastP : entryPrice,
        highSlot: slot,
        entrySlot: slot,
      });
    }
  }
  for (const mint of [...pos.keys()]) {
    if (!acctPos.has(mint) && pending.get(mint)?.side !== "buy") {
      pos.delete(mint); // force-closed (complete / flatten / write-off)
    }
  }

  // ---- marks: offset-adjusted reserves for held / pending mints ----
  const marks = new Map<string, { vq: bigint; vt: bigint; rq: bigint }>();
  for (const mk of batch.marks ?? []) {
    marks.set(mk.mint, {
      vq: big(mk.virtual_quote_reserves),
      vt: big(mk.virtual_token_reserves),
      rq: big(mk.real_quote_reserves),
    });
  }

  const touched = onEvents(slot, batch.events ?? []);
  return decide(slot, touched, marks);
}

function main(): void {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          msg = null;
        }
        if (msg) {
          if (msg.type === "hello") {
            capitalLamports = num(msg.capital?.lamports ?? capitalLamports);
            cash = capitalLamports;
            maxOpenPositions = msg.caps?.max_open_positions ?? maxOpenPositions;
          } else if (msg.type === "batch") {
            const orders = handleBatch(msg);
            process.stdout.write(
              JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
            );
          } else if (msg.type === "done") {
            process.exit(0);
          }
        }
      }
      idx = buf.indexOf("\n");
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

main();
