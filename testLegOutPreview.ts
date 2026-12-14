/** Sandbox check, PREVIEW ONLY (places no order): does the LEG_OUT
 * buy-to-close for the open covered call pass validation?
 * npx tsx testLegOutPreview.ts [path/to/.env] */
import dotenv from "dotenv";
import { WebullClient } from "./webullClient";
import { getPositions, previewOptionOrder } from "./optionsClient";
import { parseWheelPositions } from "./wheelState";

dotenv.config({ path: process.argv[2] ?? ".env" });

async function run() {
  const baseUrl = process.env.WEBULL_BASE_URL ?? "https://api.sandbox.webull.com";
  if (!baseUrl.includes("sandbox")) throw new Error(`refusing: ${baseUrl} is not the sandbox`);
  const accountId = process.env.WEBULL_SANDBOX_ACCOUNT_ID!;
  const client = new WebullClient({
    appKey: process.env.WEBULL_APP_KEY!,
    appSecret: process.env.WEBULL_APP_SECRET!,
    baseUrl,
    host: new URL(baseUrl).host,
  });

  const positions = await getPositions(client, accountId);
  const mine = positions.filter((p) => p.symbol === "NVDA");
  console.log("position fields:", mine.map((p) => Object.keys(p).join(",")));
  const { openOption: opt, problems } = parseWheelPositions(positions, "NVDA");
  if (problems.length || !opt) throw new Error(`no readable open option: ${problems.join("; ")}`);
  console.log(`open ${opt.optionSymbol}, positionId ${opt.positionId ? "found" : "MISSING"}`);

  for (const legOutPositionId of [undefined, opt.positionId]) {
    const label = legOutPositionId ? "LEG_OUT" : "plain close";
    try {
      const res = await previewOptionOrder(client, accountId, {
        underlyingSymbol: "NVDA",
        optionSymbol: opt.optionSymbol,
        side: "BUY",
        quantity: opt.contracts,
        optionType: opt.optionType,
        strikePrice: opt.strike,
        expirationDate: opt.expiration,
        limitPrice: 0.01,
        positionIntent: "BUY_TO_CLOSE",
        legOutPositionId,
      });
      console.log(`${label} preview OK:`, JSON.stringify(res));
    } catch (err) {
      console.log(`${label} preview failed:`, String(err));
    }
  }
}

run();
