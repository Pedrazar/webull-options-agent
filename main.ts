/**
 * NVDA options wheel strategy — entry point, run once per weekday by
 * Task Scheduler at market open. Loops internally on a poll interval until
 * market close, then exits. See CLAUDE.md for the full design and the
 * verification steps (testOptionAuth/testOptionChain/testOptionOrderPreview)
 * that confirmed the API shapes used here against the live sandbox.
 *
 * Strategy recap:
 *   Stage PUT (no shares held): sell a cash-secured put ~10% below the
 *   current price, 2-4 weeks out. If it expires worthless, sell another.
 *   If assigned, move to stage CALL.
 *   Stage CALL (shares held): sell a covered call ~10% above the LOWER of
 *   cost basis and current price, 2-4 weeks out. If the price reaches a
 *   strike that is below cost basis, buy it back and sell a higher one
 *   (roll up). If it expires worthless, sell another. If called away,
 *   move back to stage PUT.
 *   Either stage: close early at 50% of credit captured, checked every tick.
 */

import "dotenv/config";
import fs from "fs";
import path from "path";
import { WebullClient } from "./webullClient";
import {
  getOptionChain,
  getOptionSnapshot,
  getAccountBalance,
  extractOptionBuyingPower,
  placeOptionOrder,
  pollOptionOrderFill,
  getOrderDetail,
  OptionContract,
} from "./optionsClient";
import {
  reconcile,
  addCumulativePremium,
  loadPendingClose,
  setPendingClose,
  loadPendingOpen,
  setPendingOpen,
  WheelState,
} from "./wheelState";
import { findUnresolvedExpiry, TradeEvent } from "./expiryRules";
import { logTradeEvent } from "./tradeLogger";
import { supervisorPause } from "./supervisorControl";
import { callTargetStrike, shouldRollUp } from "./callRules";
import { isMarketHoliday, isAtOrAfterMarketClose, waitForMarketOpen, todayNyDate } from "./marketHours";

const SYMBOL = process.env.WHEEL_SYMBOL ?? "NVDA";
const CONTRACTS = parseInt(process.env.WHEEL_CONTRACTS ?? "5", 10);
const PUT_OTM_PCT = parseFloat(process.env.WHEEL_PUT_OTM_PCT ?? "0.10");
const CALL_ITM_PCT = parseFloat(process.env.WHEEL_CALL_ITM_PCT ?? "0.10");
const DTE_MIN = parseInt(process.env.WHEEL_DTE_MIN ?? "14", 10);
const DTE_MAX = parseInt(process.env.WHEEL_DTE_MAX ?? "28", 10);
const PROFIT_TAKE_PCT = parseFloat(process.env.WHEEL_PROFIT_TAKE_PCT ?? "0.50");
const POLL_INTERVAL_MS = parseInt(process.env.WHEEL_POLL_INTERVAL_MS ?? "900000", 10); // 15 min default

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isoDateDaysFromNow(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function expiryAlreadyLogged(optionSymbol: string): boolean {
  try {
    return fs
      .readFileSync(path.join(__dirname, "wheel-trades.jsonl"), "utf8")
      .split("\n")
      .some((line) => line.includes(`"optionSymbol":"${optionSymbol}"`) && line.includes("_expired_worthless"));
  } catch {
    return false;
  }
}

function daysUntil(dateStr: string): number {
  const target = new Date(dateStr + "T00:00:00Z").getTime();
  return Math.round((target - Date.now()) / 86_400_000);
}

/** Picks the contract whose strike is closest to targetStrike, preferring
 * the contract AT-OR-ON-THE-CORRECT-SIDE of it (at/below for a put's OTM
 * target, at/above for a call's ITM-avoidance target) when one exists —
 * strikes only come in fixed increments, so an exact match is unlikely. */
function pickStrike(contracts: OptionContract[], targetStrike: number, preferAtOrBelow: boolean): OptionContract | null {
  if (contracts.length === 0) return null;
  const withStrike = contracts.map((c) => ({ c, strike: parseFloat(c.strike_price) }));
  const eligible = preferAtOrBelow
    ? withStrike.filter((x) => x.strike <= targetStrike)
    : withStrike.filter((x) => x.strike >= targetStrike);
  const pool = eligible.length > 0 ? eligible : withStrike; // fall back to the whole chain if nothing qualifies on the preferred side
  pool.sort((a, b) => Math.abs(a.strike - targetStrike) - Math.abs(b.strike - targetStrike));
  return pool[0].c;
}

/** Picks the expiration date closest to the midpoint of [DTE_MIN, DTE_MAX]
 * from the distinct expirations present in the chain. */
function pickExpiration(contracts: OptionContract[]): string | null {
  const dates = [...new Set(contracts.map((c) => c.expiration_date))];
  if (dates.length === 0) return null;
  const targetDte = (DTE_MIN + DTE_MAX) / 2;
  dates.sort((a, b) => Math.abs(daysUntil(a) - targetDte) - Math.abs(daysUntil(b) - targetDte));
  return dates[0];
}

async function fetchUnderlyingPrice(client: WebullClient, contracts: OptionContract[]): Promise<number | null> {
  // No dedicated stock-quote wrapper in this project (only options were
  // built out — see CLAUDE.md). Derive an approximate current price from
  // the option chain itself: for a near-the-money PUT, strike ~= price when
  // delta ~= -0.5. Simpler and good enough for picking a 10%-OTM strike:
  // take the ATM-ish middle of the available strikes as a proxy is fragile,
  // so instead pull a snapshot on the median strike and back into price
  // isn't reliable either. Use the sibling project's proven stock bars
  // endpoint instead, at v2 (already live-verified there).
  try {
    const bars = await client.get<Array<{ close: string }>>("/openapi/market-data/stock/bars", {
      symbol: SYMBOL,
      category: "US_STOCK",
      timespan: "M1",
      count: "1",
    });
    if (bars?.[0]?.close) return parseFloat(bars[0].close);
  } catch (err) {
    console.warn("[price] stock bars lookup failed, falling back to chain-implied estimate:", err);
  }
  return null;
}

interface SellResult {
  ok: boolean;
  contract?: OptionContract;
  creditPerContract?: number;
  clientOrderId?: string;
}

async function sellToOpen(
  client: WebullClient,
  accountId: string,
  optionType: "PUT" | "CALL",
  targetStrike: number,
  preferAtOrBelow: boolean,
  underlyingPrice: number,
  costBasis: number | null = null
): Promise<SellResult> {
  // Supervisor pause switch: blocks NEW puts and covered calls only.
  // Buy-to-close and everything else keep running.
  const pause = await supervisorPause("wheel");
  if (pause.paused) {
    logTradeEvent({
      event: "guard_rejected",
      symbol: SYMBOL,
      stage: optionType === "PUT" ? "PUT" : "CALL",
      reason: "supervisor_paused",
      detail: pause.reason ?? "paused by supervisor",
    });
    return { ok: false };
  }
  const chain = await getOptionChain(client, {
    underlyingSymbol: SYMBOL,
    optionType,
    startDate: isoDateDaysFromNow(DTE_MIN),
    endDate: isoDateDaysFromNow(DTE_MAX),
  });
  if (chain.length === 0) {
    logTradeEvent({
      event: "guard_rejected",
      symbol: SYMBOL,
      stage: optionType === "PUT" ? "PUT" : "CALL",
      reason: "no_suitable_contract",
      detail: `Empty ${optionType} chain for ${SYMBOL} in the ${DTE_MIN}-${DTE_MAX} DTE window`,
    });
    return { ok: false };
  }

  const expiration = pickExpiration(chain);
  const sameExpiry = chain.filter((c) => c.expiration_date === expiration);
  const contract = pickStrike(sameExpiry, targetStrike, preferAtOrBelow);
  if (!expiration || !contract) {
    logTradeEvent({
      event: "guard_rejected",
      symbol: SYMBOL,
      stage: optionType === "PUT" ? "PUT" : "CALL",
      reason: "no_suitable_contract",
      detail: `Could not pick a strike/expiration near target ${targetStrike} from ${chain.length} contracts`,
    });
    return { ok: false };
  }

  const strike = parseFloat(contract.strike_price);
  const snap = await getOptionSnapshot(client, [contract.symbol]);
  const bid = snap[0]?.bid ? parseFloat(snap[0].bid) : null;
  if (bid === null || bid <= 0) {
    logTradeEvent({
      event: "guard_rejected",
      symbol: SYMBOL,
      stage: optionType === "PUT" ? "PUT" : "CALL",
      reason: "no_suitable_contract",
      detail: `No usable bid for ${contract.symbol}`,
    });
    return { ok: false };
  }

  try {
    const result = await placeOptionOrder(client, accountId, {
      underlyingSymbol: SYMBOL,
      optionSymbol: contract.symbol,
      side: "SELL",
      quantity: CONTRACTS,
      optionType,
      strikePrice: strike,
      expirationDate: expiration,
      limitPrice: bid, // sell at the bid — matches the convention noted in CLAUDE.md for a fill-likely limit
      positionIntent: "SELL_TO_OPEN",
    });
    const clientOrderId = (result.client_order_id as string) ?? "";

    // CONFIRMED LIVE (2026-09-09, first real fill): a limit sell at the bid
    // can fill BETTER than the bid (that day's fill was $1.11 vs. a $1.08
    // bid) — logging the requested limit price as "the credit" understates
    // the real number. Poll for the actual fill (same pattern as the
    // sibling project's pollOrderFill) and prefer that over the requested
    // price.
    //
    // CONFIRMED LIVE 2026-09-21: an order can be placed successfully (a
    // client_order_id comes back) and still never fill — that day's order
    // came back CANCELLED with filled_quantity 0, but the OLD version of
    // this function returned {ok: true} unconditionally anyway, so the
    // caller logged put_sold with a fabricated $625 credit for a position
    // that never existed. Caught only because the NEXT tick's reconcile()
    // (broker truth) found no position and correctly sold again — the
    // trading behavior self-healed, but the trade log was wrong. Now
    // returns {ok: false} whenever the fill isn't confirmed FILLED, so the
    // caller logs an honest guard_rejected instead of a phantom sale.
    const fill = await pollOptionOrderFill(client, accountId, clientOrderId);
    if (!fill || fill.status !== "FILLED") {
      const detail = fill
        ? `order ${clientOrderId} for ${contract.symbol} ended in status ${fill.status} (filled_quantity ${fill.filledQuantity}), not FILLED`
        : `order ${clientOrderId} for ${contract.symbol} did not reach a terminal status within the poll window`;
      console.warn(`[order] ${detail}`);
      logTradeEvent({
        event: "guard_rejected",
        symbol: SYMBOL,
        stage: optionType === "PUT" ? "PUT" : "CALL",
        reason: "order_not_filled",
        detail,
      });
      if (!fill) {
        setPendingOpen({
          clientOrderId,
          optionSymbol: contract.symbol,
          optionType,
          strike,
          expiration,
          contracts: CONTRACTS,
          limitPrice: bid,
          targetStrike,
          underlyingPrice,
          costBasis,
          placedAt: new Date().toISOString(),
        });
      }
      return { ok: false };
    }
    return { ok: true, contract, creditPerContract: fill.filledPrice ?? bid, clientOrderId };
  } catch (err) {
    console.error(`[order] SELL_TO_OPEN ${optionType} failed:`, err);
    logTradeEvent({
      event: "guard_rejected",
      symbol: SYMBOL,
      stage: optionType === "PUT" ? "PUT" : "CALL",
      reason: "preview_failed",
      detail: String(err),
    });
    return { ok: false };
  }
}

async function buyToClose(
  client: WebullClient,
  accountId: string,
  state: WheelState,
  optionType: "PUT" | "CALL"
): Promise<{ ok: boolean; debit?: number }> {
  const opt = state.openOption!;
  const snap = await getOptionSnapshot(client, [opt.optionSymbol]);
  const ask = snap[0]?.ask ? parseFloat(snap[0].ask) : null;
  if (ask === null) return { ok: false };

  try {
    const result = await placeOptionOrder(client, accountId, {
      underlyingSymbol: SYMBOL,
      optionSymbol: opt.optionSymbol,
      side: "BUY",
      quantity: opt.contracts,
      optionType,
      strikePrice: opt.strike,
      expirationDate: opt.expiration,
      limitPrice: ask,
      positionIntent: "BUY_TO_CLOSE",
      legOutPositionId: opt.positionId,
    });
    // Same fix as the sell paths: prefer the confirmed fill over the
    // requested limit price. Same 2026-09-21 gate too — only report success
    // if the fill is actually confirmed FILLED, otherwise the caller would
    // log a closed_early event (and realized P&L) for a close that never
    // happened (see CLAUDE.md for the live incident this fixes, found on
    // the sell side but structurally identical here).
    const clientOrderId = (result.client_order_id as string) ?? "";
    const fill = await pollOptionOrderFill(client, accountId, clientOrderId);
    if (!fill || fill.status !== "FILLED") {
      const detail = fill
        ? `order ${clientOrderId} for ${opt.optionSymbol} BUY_TO_CLOSE ended in status ${fill.status} (filled_quantity ${fill.filledQuantity}), not FILLED`
        : `order ${clientOrderId} for ${opt.optionSymbol} BUY_TO_CLOSE did not reach a terminal status within the poll window`;
      console.warn(`[order] ${detail}`);
      logTradeEvent({
        event: "guard_rejected",
        symbol: SYMBOL,
        stage: optionType,
        reason: "order_not_filled",
        detail,
      });
      // CONFIRMED LIVE 2026-10-02: a genuinely unresolved order (fill===null,
      // not a definite CANCELLED/REJECTED) can still go on to fill much later
      // (that day, 13 minutes — far past any reasonable poll window) — see
      // CLAUDE.md. A definite CANCELLED/REJECTED needs no further tracking
      // (nothing more will ever happen to it), but an unresolved one gets
      // persisted so resolvePendingClose() can check it again on a later
      // tick and log the real outcome instead of silently losing it.
      if (!fill) {
        setPendingClose({
          clientOrderId,
          optionSymbol: opt.optionSymbol,
          optionType,
          contracts: opt.contracts,
          creditPerContract: opt.creditPerContract!,
          placedAt: new Date().toISOString(),
        });
      }
      return { ok: false };
    }
    return { ok: true, debit: fill.filledPrice ?? ask };
  } catch (err) {
    console.error(`[order] BUY_TO_CLOSE ${optionType} failed:`, err);
    return { ok: false };
  }
}

/** Checks a previously-unresolved BUY_TO_CLOSE order's real status, logging
 * the correct closed_early event (and updating cumulativePremium) if it
 * turns out to have FILLED, or just clearing the pending record if it's now
 * definitively CANCELLED/REJECTED. Leaves it in place (checked again next
 * tick) if still not in a terminal state — DAY orders bound this to the
 * same trading day regardless. See CLAUDE.md for the 2026-10-02 incident
 * this exists to fix. */
async function resolvePendingClose(client: WebullClient, accountId: string): Promise<void> {
  const pending = loadPendingClose();
  if (!pending) return;

  const detail = (await getOrderDetail(client, accountId, pending.clientOrderId)).orders?.[0];
  const status = detail?.status;
  if (!status || !["FILLED", "CANCELLED", "REJECTED"].includes(status)) {
    console.log(`[pending-close] ${pending.clientOrderId} still ${status ?? "unknown"}, checking again next tick`);
    return;
  }

  if (status === "FILLED") {
    const filledPrice = detail?.filled_price ? parseFloat(detail.filled_price) : null;
    const creditReceived = pending.creditPerContract * pending.contracts * 100;
    const debitPaid = (filledPrice ?? pending.creditPerContract) * pending.contracts * 100;
    const realizedPnl = creditReceived - debitPaid;
    addCumulativePremium(realizedPnl);
    logTradeEvent({
      event: pending.optionType === "PUT" ? "put_closed_early" : "call_closed_early",
      symbol: SYMBOL,
      optionSymbol: pending.optionSymbol,
      creditReceived,
      debitPaid,
      realizedPnl,
      pctOfCreditCaptured: creditReceived > 0 ? realizedPnl / creditReceived : 0,
    });
    console.log(
      `[pending-close] ${pending.clientOrderId} resolved FILLED @ ${filledPrice} — logged the real close (took ${(
        (Date.now() - new Date(pending.placedAt).getTime()) /
        60_000
      ).toFixed(1)} min to settle)`
    );
  } else {
    console.log(`[pending-close] ${pending.clientOrderId} resolved ${status} — already logged when first detected, nothing more to do`);
  }
  setPendingClose(null);
}

/** Checks a previously-unresolved SELL_TO_OPEN order. Logs the sale once the
 * broker says FILLED; clears the record on CANCELLED/REJECTED or after a day
 * (DAY orders can't outlive the session). Returns true while the order is
 * still unresolved, so the caller doesn't sell a second time. */
async function resolvePendingOpen(client: WebullClient, accountId: string): Promise<boolean> {
  const pending = loadPendingOpen();
  if (!pending) return false;

  const detail = (await getOrderDetail(client, accountId, pending.clientOrderId)).orders?.[0];
  const status = detail?.status;
  const tooOld = Date.now() - new Date(pending.placedAt).getTime() > 24 * 3_600_000;
  if (!status || !["FILLED", "CANCELLED", "REJECTED"].includes(status)) {
    if (!tooOld) {
      console.log(`[pending-open] ${pending.clientOrderId} still ${status ?? "unknown"}, not selling again this tick`);
      return true;
    }
    console.log(`[pending-open] ${pending.clientOrderId} unresolved after 24h (${status ?? "unknown"}), clearing`);
    setPendingOpen(null);
    return false;
  }

  if (status === "FILLED") {
    const filledPrice = detail?.filled_price ? parseFloat(detail.filled_price) : pending.limitPrice;
    const totalCredit = filledPrice * pending.contracts * 100;
    if (pending.optionType === "PUT") {
      logTradeEvent({
        event: "put_sold",
        symbol: SYMBOL,
        optionSymbol: pending.optionSymbol,
        strike: pending.strike,
        expiration: pending.expiration,
        contracts: pending.contracts,
        creditPerContract: filledPrice,
        totalCredit,
        clientOrderId: pending.clientOrderId,
        underlyingPrice: pending.underlyingPrice,
        targetStrike: pending.targetStrike,
      });
    } else {
      logTradeEvent({
        event: "call_sold",
        symbol: SYMBOL,
        optionSymbol: pending.optionSymbol,
        strike: pending.strike,
        expiration: pending.expiration,
        contracts: pending.contracts,
        creditPerContract: filledPrice,
        totalCredit,
        costBasis: pending.costBasis ?? 0,
        clientOrderId: pending.clientOrderId,
        targetStrike: pending.targetStrike,
      });
    }
    console.log(`[pending-open] ${pending.clientOrderId} resolved FILLED @ ${filledPrice} — logged the late sale`);
  } else {
    console.log(`[pending-open] ${pending.clientOrderId} resolved ${status} — no position, nothing to log`);
  }
  setPendingOpen(null);
  return false;
}

function readTradeEvents(): TradeEvent[] {
  try {
    return fs
      .readFileSync(path.join(__dirname, "wheel-trades.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as TradeEvent);
  } catch {
    return [];
  }
}

/** With no open option, settle anything the trade log says was sold, has
 * expired, and was never closed/expired/assigned in the log — an option that
 * expired and left the account between ticks (e.g. over a weekend) is
 * otherwise never seen again and its credit never booked. Puts with shares
 * now held were assigned; calls with no shares left were called away. */
function settleExpiredOptions(state: WheelState): void {
  for (const sold of findUnresolvedExpiry(readTradeEvents(), todayNyDate())) {
    const optionSymbol = sold.optionSymbol!;
    const isPut = sold.event === "put_sold";
    const credit = sold.totalCredit ?? 0;
    const contracts = sold.contracts ?? CONTRACTS;
    const strike = sold.strike ?? 0;
    if (isPut && state.shares > 0 && state.costBasis !== null) {
      addCumulativePremium(credit);
      logTradeEvent({
        event: "put_assigned",
        symbol: SYMBOL,
        optionSymbol,
        strike,
        contracts,
        shares: state.shares,
        costBasis: state.costBasis,
      });
    } else if (!isPut && state.shares === 0) {
      const shares = contracts * 100;
      const costBasis = sold.costBasis ?? 0;
      addCumulativePremium(credit);
      logTradeEvent({
        event: "call_assigned",
        symbol: SYMBOL,
        optionSymbol,
        strike,
        shares,
        costBasis,
        saleProceeds: strike * shares,
        capitalGain: (strike - costBasis) * shares,
        totalPremiumThisCycle: credit,
      });
    } else {
      addCumulativePremium(credit);
      logTradeEvent({
        event: isPut ? "put_expired_worthless" : "call_expired_worthless",
        symbol: SYMBOL,
        optionSymbol,
        creditReceived: credit,
      });
    }
    console.log(`[settle] ${optionSymbol} expired ${sold.expiration} with no closing event in the log — settled from the trade log`);
  }
}

export async function tick(client: WebullClient, accountId: string): Promise<void> {
  await resolvePendingClose(client, accountId);
  const openOrderPending = await resolvePendingOpen(client, accountId);
  const state = await reconcile(client, accountId, SYMBOL);
  console.log(
    `[tick] stage=${state.stage} shares=${state.shares} costBasis=${state.costBasis ?? "n/a"} openOption=${
      state.openOption ? `${state.openOption.optionSymbol} x${state.openOption.contracts}` : "none"
    }`
  );

  // --- Open short option: check 50%-profit-take and expiry every tick,
  // regardless of stage (the same logic serves both put and call legs). ---
  if (state.openOption) {
    const opt = state.openOption;
    // Expired only once the NY calendar date is PAST the expiration date.
    // The old `daysUntil(expiration) < 0` rounded (expiry 00:00Z - now), so
    // from ~noon UTC ON expiration day it already read -1: on 2026-11-13 it
    // logged "put_expired_worthless" (and added the credit to
    // cumulativePremium) on all 26 ticks of the day while the put was ~$32
    // in the money and about to be assigned.
    const expired = todayNyDate() > opt.expiration;

    if (opt.creditPerContract !== null) {
      const snap = await getOptionSnapshot(client, [opt.optionSymbol]);
      const currentPrice = snap[0]?.ask ? parseFloat(snap[0].ask) : null;
      const threshold = opt.creditPerContract * (1 - PROFIT_TAKE_PCT);
      // Explicit log every tick this runs — added 2026-09-11 after a daily
      // review flagged that "no closed_early event" was indistinguishable
      // from "the check silently failed to get a quote." Now every outcome
      // (triggered, held, or quote unavailable) leaves a line in the log.
      if (currentPrice === null) {
        console.log(`[profit-take] ${opt.optionSymbol}: no ask quote available this tick, skipping check`);
      } else {
        console.log(
          `[profit-take] ${opt.optionSymbol}: ask=$${currentPrice.toFixed(2)} vs threshold=$${threshold.toFixed(2)} (${(PROFIT_TAKE_PCT * 100).toFixed(0)}% of $${opt.creditPerContract.toFixed(2)} credit) -> ${
            currentPrice <= threshold ? "CLOSE" : "hold"
          }`
        );
      }
      // Roll up: the stock has reached a call struck below cost basis. Buy it
      // back; the next tick sells a higher one off the new price.
      let rollUp = false;
      if (opt.optionType === "CALL" && state.costBasis !== null && opt.strike < state.costBasis) {
        const price = await fetchUnderlyingPrice(client, []);
        rollUp = price !== null && shouldRollUp(opt.strike, state.costBasis, price);
        console.log(
          `[roll] ${opt.optionSymbol}: price=${price === null ? "unavailable" : "$" + price.toFixed(2)} vs strike=$${opt.strike} (cost basis $${state.costBasis.toFixed(2)}) -> ${rollUp ? "ROLL UP" : "hold"}`
        );
      }
      if (currentPrice !== null && (currentPrice <= threshold || rollUp)) {
        const result = await buyToClose(client, accountId, state, opt.optionType);
        if (result.ok) {
          const creditReceived = opt.creditPerContract * opt.contracts * 100;
          const debitPaid = (result.debit ?? 0) * opt.contracts * 100;
          const realizedPnl = creditReceived - debitPaid;
          addCumulativePremium(realizedPnl);
          logTradeEvent({
            event: opt.optionType === "PUT" ? "put_closed_early" : "call_closed_early",
            symbol: SYMBOL,
            optionSymbol: opt.optionSymbol,
            creditReceived,
            debitPaid,
            realizedPnl,
            pctOfCreditCaptured: creditReceived > 0 ? (creditReceived - debitPaid) / creditReceived : 0,
          });
          return; // re-reconcile next tick before deciding whether to sell another
        }
      }
    } else {
      console.log(`[profit-take] ${opt.optionSymbol}: no credit basis available this tick, skipping check`);
    }

    if (expired) {
      // Reconcile will reflect assignment (shares appearing) or expiry
      // (option position simply gone) on the NEXT tick, once the broker has
      // processed it — nothing to do here but log what we can infer now.
      // If shares are still absent from state.shares below, treat as
      // worthless-expiry for logging purposes; the next tick's reconcile()
      // is authoritative either way.
      // Log (and count the credit) once per contract, not once per tick
      // while the broker is still processing the expiry.
      if (opt.creditPerContract !== null && !expiryAlreadyLogged(opt.optionSymbol)) {
        const creditReceived = opt.creditPerContract * opt.contracts * 100;
        addCumulativePremium(creditReceived);
        logTradeEvent({
          event: opt.optionType === "PUT" ? "put_expired_worthless" : "call_expired_worthless",
          symbol: SYMBOL,
          optionSymbol: opt.optionSymbol,
          creditReceived,
        });
      }
      return;
    }

    // Still open, not yet at profit-take or expiry — nothing to do this tick.
    return;
  }

  // --- No open option: book any expiry that happened while nothing was
  // looking, then sell the next leg (unless an earlier sell is unconfirmed). ---
  settleExpiredOptions(state);
  if (openOrderPending) return;

  if (state.stage === "PUT") {
    if (state.shares > 0 && state.costBasis !== null) {
      // Shares appeared with no open put tracked — assignment happened
      // since the last tick. reconcile() already flips stage to CALL for
      // the object it returned, but this branch is keyed off stage==PUT
      // read from a STALE copy in theory only if reconcile didn't run —
      // it always runs above, so state.stage already reflects reality; this
      // branch is unreachable in practice and left only as a defensive log.
      logTradeEvent({
        event: "put_assigned",
        symbol: SYMBOL,
        optionSymbol: "unknown", // no longer available once the option position is gone
        strike: state.costBasis,
        contracts: CONTRACTS,
        shares: state.shares,
        costBasis: state.costBasis,
      });
    }

    const price = await fetchUnderlyingPrice(client, []);
    if (price === null) {
      logTradeEvent({
        event: "guard_rejected",
        symbol: SYMBOL,
        stage: "PUT",
        reason: "no_suitable_contract",
        detail: "Could not determine current NVDA price",
      });
      return;
    }

    const targetStrike = price * (1 - PUT_OTM_PCT);
    console.log(
      `[decision] NVDA price=$${price.toFixed(2)}, ${(PUT_OTM_PCT * 100).toFixed(0)}%-OTM target strike=$${targetStrike.toFixed(2)} (will pick the closest available strike at or below this)`
    );
    const requiredCash = targetStrike * 100 * CONTRACTS; // approximate — refined against the actual picked strike below is unnecessary since strikes near target move cash needs only marginally
    const balance = await getAccountBalance(client, accountId);
    const buyingPower = extractOptionBuyingPower(balance);
    if (buyingPower < requiredCash) {
      console.log(`[guard] insufficient cash: need ~$${requiredCash.toFixed(0)}, have $${buyingPower.toFixed(0)}`);
      logTradeEvent({
        event: "guard_rejected",
        symbol: SYMBOL,
        stage: "PUT",
        reason: "insufficient_cash",
        detail: `Need ~$${requiredCash.toFixed(0)} to cash-secure ${CONTRACTS} contract(s) at ~$${targetStrike.toFixed(2)} strike, have $${buyingPower.toFixed(0)}`,
      });
      return;
    }

    const sell = await sellToOpen(client, accountId, "PUT", targetStrike, true, price);
    if (sell.ok && sell.contract && sell.creditPerContract !== undefined) {
      const totalCredit = sell.creditPerContract * CONTRACTS * 100;
      logTradeEvent({
        event: "put_sold",
        symbol: SYMBOL,
        optionSymbol: sell.contract.symbol,
        strike: parseFloat(sell.contract.strike_price),
        expiration: sell.contract.expiration_date,
        contracts: CONTRACTS,
        creditPerContract: sell.creditPerContract,
        totalCredit,
        clientOrderId: sell.clientOrderId ?? "",
        underlyingPrice: price,
        targetStrike,
      });
    }
    return;
  }

  if (state.stage === "CALL") {
    if (state.shares === 0) {
      // Shares gone with no open call tracked — called away since the last
      // tick (same defensive-log caveat as the put branch above).
      return;
    }
    if (state.costBasis === null) {
      logTradeEvent({
        event: "guard_rejected",
        symbol: SYMBOL,
        stage: "CALL",
        reason: "no_suitable_contract",
        detail: "Holding shares but broker reported no cost basis — refusing to guess a strike floor",
      });
      return;
    }

    const price = await fetchUnderlyingPrice(client, []);
    if (price === null) {
      logTradeEvent({
        event: "guard_rejected",
        symbol: SYMBOL,
        stage: "CALL",
        reason: "no_suitable_contract",
        detail: "Could not determine current NVDA price",
      });
      return;
    }

    const targetStrike = callTargetStrike(state.costBasis, price, CALL_ITM_PCT);
    console.log(
      `[decision] NVDA price=$${price.toFixed(2)}, cost basis=$${state.costBasis.toFixed(2)}, target call strike=$${targetStrike.toFixed(2)} (closest available strike at or above this)`
    );
    const chain = await getOptionChain(client, {
      underlyingSymbol: SYMBOL,
      optionType: "CALL",
      startDate: isoDateDaysFromNow(DTE_MIN),
      endDate: isoDateDaysFromNow(DTE_MAX),
      strikePriceGte: targetStrike,
    });
    if (chain.length === 0) {
      logTradeEvent({
        event: "guard_rejected",
        symbol: SYMBOL,
        stage: "CALL",
        reason: "no_suitable_contract",
        detail: `No CALL contracts at/above $${targetStrike.toFixed(2)} in the ${DTE_MIN}-${DTE_MAX} DTE window`,
      });
      return;
    }

    const expiration = pickExpiration(chain);
    const sameExpiry = chain.filter((c) => c.expiration_date === expiration);
    const contract = pickStrike(sameExpiry, targetStrike, false);
    if (!expiration || !contract) return;

    // Never sell an in-the-money call, whatever the chain query returned.
    if (parseFloat(contract.strike_price) <= price) {
      logTradeEvent({
        event: "guard_rejected",
        symbol: SYMBOL,
        stage: "CALL",
        reason: "no_suitable_contract",
        detail: `Picked strike ${contract.strike_price} is not above the current price ${price} — refusing`,
      });
      return;
    }

    const snap = await getOptionSnapshot(client, [contract.symbol]);
    const bid = snap[0]?.bid ? parseFloat(snap[0].bid) : null;
    if (bid === null || bid <= 0) return;

    try {
      const result = await placeOptionOrder(client, accountId, {
        underlyingSymbol: SYMBOL,
        optionSymbol: contract.symbol,
        side: "SELL",
        quantity: CONTRACTS,
        optionType: "CALL",
        strikePrice: parseFloat(contract.strike_price),
        expirationDate: expiration,
        limitPrice: bid,
        positionIntent: "SELL_TO_OPEN",
      });
      const clientOrderId = (result.client_order_id as string) ?? "";
      // Same fix as sellToOpen() for puts: prefer the confirmed fill price
      // over the requested limit price. Same 2026-09-21 gate too — only log
      // call_sold if the fill is actually confirmed FILLED; a placed order
      // that ends up CANCELLED/REJECTED (or unconfirmed) must not be logged
      // as a sale (see CLAUDE.md for the live incident this fixes).
      const fill = await pollOptionOrderFill(client, accountId, clientOrderId);
      if (!fill || fill.status !== "FILLED") {
        const detail = fill
          ? `order ${clientOrderId} for ${contract.symbol} ended in status ${fill.status} (filled_quantity ${fill.filledQuantity}), not FILLED`
          : `order ${clientOrderId} for ${contract.symbol} did not reach a terminal status within the poll window`;
        console.warn(`[order] ${detail}`);
        logTradeEvent({ event: "guard_rejected", symbol: SYMBOL, stage: "CALL", reason: "order_not_filled", detail });
        if (!fill) {
          setPendingOpen({
            clientOrderId,
            optionSymbol: contract.symbol,
            optionType: "CALL",
            strike: parseFloat(contract.strike_price),
            expiration,
            contracts: CONTRACTS,
            limitPrice: bid,
            targetStrike,
            underlyingPrice: price,
            costBasis: state.costBasis,
            placedAt: new Date().toISOString(),
          });
        }
        return;
      }
      const creditPerContract = fill.filledPrice ?? bid;
      const totalCredit = creditPerContract * CONTRACTS * 100;
      logTradeEvent({
        event: "call_sold",
        symbol: SYMBOL,
        optionSymbol: contract.symbol,
        strike: parseFloat(contract.strike_price),
        expiration,
        contracts: CONTRACTS,
        creditPerContract,
        totalCredit,
        costBasis: state.costBasis,
        clientOrderId,
        targetStrike,
      });
    } catch (err) {
      console.error("[order] SELL_TO_OPEN CALL failed:", err);
      logTradeEvent({
        event: "guard_rejected",
        symbol: SYMBOL,
        stage: "CALL",
        reason: "preview_failed",
        detail: String(err),
      });
    }
  }
}

async function main() {
  if (isMarketHoliday(new Date())) {
    console.log(`[startup] ${todayNyDate()} is a weekend/holiday — nothing to do, exiting`);
    process.exit(0);
  }

  const baseUrl = process.env.WEBULL_BASE_URL ?? "https://api.sandbox.webull.com";
  const accountId = process.env.WEBULL_SANDBOX_ACCOUNT_ID!;
  if (!accountId) {
    throw new Error("WEBULL_SANDBOX_ACCOUNT_ID must be set in .env — refusing to guess an account.");
  }

  const client = new WebullClient({
    appKey: process.env.WEBULL_APP_KEY!,
    appSecret: process.env.WEBULL_APP_SECRET!,
    baseUrl,
    host: new URL(baseUrl).host,
  });

  const opened = await waitForMarketOpen();
  if (!opened) {
    console.log("[startup] market did not open today (or already closed) — exiting");
    process.exit(0);
  }

  console.log(
    `[startup] wheel agent starting: symbol=${SYMBOL} contracts=${CONTRACTS} putOtm=${PUT_OTM_PCT} callItm=${CALL_ITM_PCT} dte=${DTE_MIN}-${DTE_MAX} profitTake=${PROFIT_TAKE_PCT} pollMs=${POLL_INTERVAL_MS}`
  );

  while (!isAtOrAfterMarketClose(new Date())) {
    try {
      await tick(client, accountId);
    } catch (err) {
      console.error("[tick] unhandled error, will retry next tick:", err);
    }
    await sleep(POLL_INTERVAL_MS);
  }

  console.log("[shutdown] market closed, exiting for the day");
}

// Guarded so this module can be imported (e.g. by a one-shot manual
// verification script) without immediately starting the full wait-for-open
// + poll-until-close loop as a side effect of the import itself.
if (require.main === module) {
  main();
}
