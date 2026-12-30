// Check each raw scan against the files and commits selected for the study.

import { isDeepStrictEqual } from "node:util";
import type { Plan } from "./source-blobs.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Turn owner/repository into the filename used by the scanner.
export const outputName = (name: string) =>
  name.toLowerCase().replace("/", "--") + ".jsonl";

// Check for missing or extra JSONL files and name them in the error message.
export function checkFiles(dir: string, names: string[]) {
  const expected = names.map(outputName).sort();
  // Ignore the CSV reports stored in the same folder.
  const actual = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
  // Compare both ways so a renamed file shows up as missing and unexpected.
  if (!isDeepStrictEqual(expected, actual))
    throw Error(
      "Repository files do not match input. Missing: " +
        expected.filter((f) => !actual.includes(f)).join(", ") +
        " Unexpected: " +
        actual.filter((f) => !expected.includes(f)).join(", "),
    );
}

type Row = Record<string, any>;
const excluded = ["outside", "other"];
const states = [
  "parsed",
  "partial",
  "library-header",
  "generated-or-long-line",
  "lfs-pointer",
  "oversize",
  "binary-or-encoding",
];

// Check the three versions, match each file to Git and recount the file totals.
export function verifyRows(repository: string, rows: Row[], plan: Plan) {
  // Require one summary per version and reject rows with unknown version names.
  const summaries = rows.filter((r) => r.coverage);
  const points = ["before", "middle", "current"];
  if (
    summaries.length !== points.length ||
    rows.some((r) => !points.includes(r.point))
  )
    throw Error(repository + " expected versions " + points.join(", "));
  for (const [i, point] of points.entries()) {
    // Match by version name so a repeated summary cannot stand in for a missing one.
    const summary = summaries.find((s) => s.point === point);
    // Include the repository and version in each error so the bad row is easier to find.
    const fail = (reason: string): never => {
      throw Error(repository + " " + point + ": " + reason);
    };
    if (!summary || summary.repository !== repository) fail("wrong snapshot");
    const { coverage, ...saved } = summary!;
    const original = plan.points[i];
    if (!original || !isDeepStrictEqual(saved, original.row))
      fail("snapshot dates, commit or inventory changed");
    // Match files by path within this version. Two paths can share the same Git blob.
    const files = rows.filter((r) => r.point === point && !r.coverage);
    const expected = new Map(original.files.map((f) => [f.path, f]));
    const seen = new Set<string>();
    const counts: Record<string, number> = {};
    for (const f of files) {
      if (!f.path || seen.has(f.path) || f.sha !== saved.sha)
        fail("duplicate or misplaced file " + f.path);
      seen.add(f.path);
      const ref = expected.get(f.path);
      if (
        !ref ||
        ref.id !== f.blob ||
        (ref.status === "scan"
          ? !states.includes(f.status)
          : ref.status !== f.status)
      )
        fail("wrong Git blob or scope for " + f.path);
      if (![...states, "excluded", "unsupported"].includes(f.status))
        fail("invalid file status");
      if (["parsed", "partial"].includes(f.status)) {
        for (const k of [
          "issues",
          "sites",
          "focus",
          "motion",
          "focusSelectors",
          "helpers",
          "operations",
          "declarations",
        ]) {
          if (!Array.isArray(f[k])) fail("missing " + k + " in " + f.path);
        }
        if (
          !Number.isInteger(f.lines) ||
          !Number.isInteger(f.size) ||
          f.issues.length > 0 !== (f.status === "partial")
        )
          fail("incomplete file " + f.path);
      }
      counts[f.status] = (counts[f.status] || 0) + 1;
    }
    // Some files appear only in the totals. Count those directly from the Git file list.
    for (const f of original.files) {
      if (excluded.includes(f.status))
        counts[f.status] = (counts[f.status] || 0) + 1;
      else if (!seen.has(f.path)) fail("missing file " + f.path);
    }
    // Every tracked file must contribute to exactly one status.
    if (
      !isDeepStrictEqual(counts, coverage) ||
      Object.values(counts).reduce((a, b) => a + b, 0) !== saved.trackedFiles
    )
      fail("file counts do not match actual rows");
  }
}

// Read a single JSONL file and check its rows before returning them.
export function readRows(dir: string, repository: string, plan: Plan) {
  const rows = readFileSync(join(dir, outputName(repository)), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  verifyRows(repository, rows, plan);
  return rows;
}
