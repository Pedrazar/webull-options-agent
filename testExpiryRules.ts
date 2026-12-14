/** Offline checks: npx tsx testExpiryRules.ts */
import assert from "assert";
import { findUnresolvedExpiry, TradeEvent } from "./expiryRules";

const call: TradeEvent = { event: "call_sold", optionSymbol: "NVDA261211C00215000", expiration: "2026-12-11", contracts: 5, totalCredit: 280 };
const put: TradeEvent = { event: "put_sold", optionSymbol: "NVDA261113P00195000", expiration: "2026-11-13", totalCredit: 580 };
const oldPut: TradeEvent = { event: "put_sold", optionSymbol: "NVDA260101P00100000", expiration: "2026-01-01", totalCredit: 1 };

// Friday's call expired over the weekend, nothing logged -> found on Monday.
assert.deepStrictEqual(findUnresolvedExpiry([call], "2026-12-14").map((e) => e.optionSymbol), ["NVDA261211C00215000"]);
// Not yet expired (expiry day itself is still live).
assert.strictEqual(findUnresolvedExpiry([call], "2026-12-11").length, 0);
// Already logged -> resolved, so no double counting.
assert.strictEqual(
  findUnresolvedExpiry([call, { event: "call_expired_worthless", optionSymbol: call.optionSymbol }], "2026-12-14").length,
  0
);
// Closed early -> resolved.
assert.strictEqual(findUnresolvedExpiry([put, { event: "put_closed_early", optionSymbol: put.optionSymbol }], "2026-12-14").length, 0);
// Ancient unresolved sale is ignored (never back-fills old history).
assert.strictEqual(findUnresolvedExpiry([oldPut], "2026-12-14").length, 0);
// Same symbol sold twice (phantom + real) is settled once.
assert.strictEqual(findUnresolvedExpiry([call, call], "2026-12-14").length, 1);

console.log("expiry rules OK");
