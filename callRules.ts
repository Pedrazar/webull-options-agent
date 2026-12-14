/** Pure covered-call rules, split out so testCallRules.ts can check them
 * without the broker. */

/** Target strike for a new covered call: `otmPct` above the LOWER of cost
 * basis and the current price. At/above basis this is the original rule;
 * under water it follows the price down so the call still earns premium. */
export function callTargetStrike(costBasis: number, price: number, otmPct: number): number {
  return Math.min(costBasis, price) * (1 + otmPct);
}

/** Roll up when the price has reached a call struck BELOW cost basis: being
 * called away there would realize a loss on the shares. A call at/above
 * basis is left to be called away, as before. */
export function shouldRollUp(strike: number, costBasis: number, price: number): boolean {
  return strike < costBasis && price >= strike;
}
