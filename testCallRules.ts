/** Offline checks: npx tsx testCallRules.ts */
import assert from "assert";
import { callTargetStrike, shouldRollUp } from "./callRules";

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

near(callTargetStrike(193.84, 125.57, 0.1), 125.57 * 1.1); // under water: follow price
near(callTargetStrike(193.84, 220, 0.1), 193.84 * 1.1); // above basis: unchanged

assert.strictEqual(shouldRollUp(140, 193.84, 139.99), false);
assert.strictEqual(shouldRollUp(140, 193.84, 140), true);
assert.strictEqual(shouldRollUp(215, 193.84, 230), false); // profitable call-away: let it go

console.log("call rules OK");
