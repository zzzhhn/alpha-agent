// Pipe decision_review_comparison --stress-fixture here. No database, writes or account data.
import { readFileSync } from "node:fs";
import { stressScenarios } from "../../frontend/src/lib/plan-stress.ts";

const { leaders, history } = JSON.parse(readFileSync(0, "utf8"));
if (history.jumps.length) {
  console.error(JSON.stringify({ check_moves: history.jumps }));
  if (!process.argv.includes("--include-all-moves")) {
    throw Error("Review flagged moves, then pass --include-all-moves to retain the entire window");
  }
}
const equal = (n) => leaders.slice(0, n).map(ticker => ({ ticker, weight_pct: 100 / n }));
const original = equal(10);
const drafts = {
  same_ten_top_heavy: original.map(({ ticker }, i) => ({ ticker, weight_pct: i < 5 ? 14 : 6 })),
  equal_twenty: equal(20),
};
for (const [name, draft] of Object.entries(drafts)) {
  const result = stressScenarios(history, original, draft, process.argv.includes("--include-all-moves"));
  if (!result?.changed || result.savedGap) throw Error("Incomplete history or move needs verification");
  console.log(JSON.stringify({ name, as_of: history.dates.at(-1), scenarios: result.scenarios }));
}
