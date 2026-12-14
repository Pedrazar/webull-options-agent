/** Pure helper: which sold options have expired without any closing event.
 * FOUND 2026-12-14: an option that expires and disappears from the account
 * over a weekend is never seen again by tick(), so its expiry (and credit)
 * was never logged. The trade log is the memory of what was sold. */

export interface TradeEvent {
  event: string;
  optionSymbol?: string;
  expiration?: string;
  contracts?: number;
  totalCredit?: number;
  strike?: number;
  costBasis?: number;
  [key: string]: unknown;
}

const RESOLVED = new Set([
  "put_closed_early",
  "call_closed_early",
  "put_expired_worthless",
  "call_expired_worthless",
  "put_assigned",
  "call_assigned",
]);

/** Sold options (latest sale per contract symbol) whose expiration date is
 * before `todayNy` (YYYY-MM-DD), within `windowDays`, and that have no
 * closing/expiry/assignment event for the same symbol. */
export function findUnresolvedExpiry(events: TradeEvent[], todayNy: string, windowDays = 14): TradeEvent[] {
  const cutoff = new Date(todayNy + "T00:00:00Z");
  cutoff.setUTCDate(cutoff.getUTCDate() - windowDays);
  const cutoffStr = cutoff.toISOString().slice(0, 10);

  const resolved = new Set(events.filter((e) => RESOLVED.has(e.event) && e.optionSymbol).map((e) => e.optionSymbol));
  const latestSale = new Map<string, TradeEvent>();
  for (const e of events) {
    if ((e.event === "put_sold" || e.event === "call_sold") && e.optionSymbol) latestSale.set(e.optionSymbol, e);
  }
  return [...latestSale.values()].filter(
    (e) => !!e.expiration && e.expiration < todayNy && e.expiration >= cutoffStr && !resolved.has(e.optionSymbol)
  );
}
