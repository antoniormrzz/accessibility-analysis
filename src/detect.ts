// Run the scanner from the command line or check which Git files are available locally.

import { parseArgs } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { csv } from "./coverage.ts";
import { plan, prepare } from "./source-blobs.ts";

// Read the selected versions and paths, then run the requested scan or cache check.
async function main() {
  const { values: v } = parseArgs({
    options: {
      input: { type: "string" },
      cache: { type: "string" },
      output: { type: "string" },
      metadata: { type: "string" },
      jobs: { type: "string", default: "4" },
      mode: { type: "string", default: "scan" },
    },
  });
  if (!v.input || !v.cache || !["plan", "prepare", "scan"].includes(v.mode))
    throw Error(
      "Expected --input targets.json --cache directory --mode plan|prepare|scan [--output path] [--metadata directory]",
    );
  const targets = JSON.parse(readFileSync(v.input, "utf8"));
  const plans = await plan(v.cache, targets, +v.jobs);
  if (v.mode !== "scan") {
    process.stdout.write(await prepare(plans, v.mode === "prepare"));
    return;
  }
  if (!v.output) throw Error("Expected --output directory");
  if (v.metadata) {
    // Keep one size row per version, in project order.
    const rows = plans.flatMap((p) => p.points.map((x) => x.row));
    writeFileSync(
      join(v.metadata, "sizes.csv"),
      csv(rows, Object.keys(rows[0])),
      { flag: "wx" },
    );
    writeFileSync(
      join(v.metadata, "inventory.jsonl"),
      await prepare(plans, false),
      { flag: "wx" },
    );
  }
  const { scan } = await import("./scan.ts");
  await scan(plans, v.output, +v.jobs);
}
// Show a short error and return a failing exit code to the runner.
main().catch((e) => {
  console.error(e.stderr?.toString().slice(-800) || e.message.slice(0, 600));
  process.exitCode = 1;
});
