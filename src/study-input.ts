// Build the scan input for eligible projects and list frontend paths that need review.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "csv-parse/sync";
import { git } from "./snapshots.ts";
import { scope, type App } from "./source-blobs.ts";
import { csv } from "./coverage.ts";

const [input, activity, cache, folder, review] = process.argv.slice(2);
if (!folder)
  throw Error(
    "Expected targets.json activity.csv cache output-directory [review.json]",
  );
const apps: App[] = JSON.parse(readFileSync(input, "utf8"));
const changes: Record<string, Record<string, string[]>> = review
  ? JSON.parse(readFileSync(review, "utf8"))
  : {};
const table: Record<string, string>[] = parse(readFileSync(activity), {
  columns: true,
  skip_empty_lines: true,
});
// Check for duplicate projects and make sure both input lists have the same number of entries.
if (
  new Set(apps.map((x) => x.repository.toLowerCase())).size !== apps.length ||
  new Set(table.map((x) => x.repository)).size !== apps.length ||
  table.length !== apps.length
)
  throw Error("Invalid activity table");
const selected: App[] = [];
const inventory: Record<string, string | number>[] = [];
const outside: Record<string, string | number>[] = [];
const isView =
  /\.(?:tsx|jsx|vue|svelte|html?|cshtml|razor|hbs|erb|pug|twig|ejs|blade\.php|haml|astro|heex|jsp)$/i;
for (const app of apps) {
  const { repository, tip, baseline, adoption, roots } = app;
  // Match the activity record to this repository and its selected commits.
  const record = table.find((x) => x.repository === repository);
  if (
    !record ||
    !baseline ||
    Array.isArray(roots) ||
    record.baseline !== baseline ||
    record.tip !== tip ||
    record.traceUtc !== adoption
  )
    throw Error("Input mismatch " + repository);
  if (record.status !== "eligible") continue;
  const middle = record.middleCommit;
  // Require at least five frontend changes before recorded AI use and twenty after it.
  if (
    !/^\d+$/.test(record.before90) ||
    !/^\d+$/.test(record.after) ||
    +record.before90 < 5 ||
    +record.after < 20 ||
    // Each version must have a full Git commit ID.
    ![baseline, middle, tip].every((s) => /^[0-9a-f]{40}$/.test(s)) ||
    !/^[\w.-]+\/[\w.-]+$/.test(repository)
  )
    throw Error("Invalid selection " + repository);
  const dir = resolve(
    cache,
    repository.toLowerCase().replace("/", "--") + ".git",
  );
  // For the middle date, try both the old and new locations unless a reviewer supplied paths.
  const picked = {
    before: roots.before,
    middle: [...new Set([...roots.before, ...roots.current])].sort(),
    current: roots.current,
  };
  for (const [point, sha] of [
    ["before", baseline],
    ["middle", middle],
    ["current", tip],
  ] as const) {
    // Extract paths from regular Git files. Keep unsupported frontend formats for review.
    const files = (await git(dir, ["ls-tree", "-rz", "--full-tree", sha]))
      .toString()
      .split("\0")
      .filter((f) => f.startsWith("100"))
      .map((f) => f.slice(f.indexOf("\t") + 1))
      .filter((f) => ["scan", "unsupported"].includes(scope(f)));
    const reviewRoots = changes[repository]?.[point];
    const candidates = reviewRoots ?? picked[point];
    if (!Array.isArray(candidates))
      throw Error("Invalid review for " + repository);
    const paths = new Set<string>();
    for (const root of candidates) {
      // Match a folder by its prefix and an individual file by its full path.
      const match = files.filter((f) =>
        root.endsWith("/") ? f.startsWith(root) : f === root,
      );
      if (!match.length) {
        // A folder from another date may be missing here. A reviewed path must exist.
        if (point === "middle" && !reviewRoots) continue;
        throw Error(repository + " " + point + " missing source in " + root);
      }
      paths.add(root);
      // Count possible views and keep an example path for someone to check.
      inventory.push({
        repository,
        point,
        sha,
        root,
        sourceFiles: match.length,
        viewFiles: match.filter((f) => isView.test(f)).length,
        // Prefer a view as the example. Some folders contain only scripts or styles.
        example: match.find((f) => isView.test(f)) ?? match[0],
      });
    }
    picked[point] = [...paths].sort();
    // Count view files inside and outside the selected frontend paths.
    const missing = files.filter(
      (f) => scope(f, picked[point]) === "outside" && isView.test(f),
    );
    const views = files.filter((f) => isView.test(f)).length - missing.length;
    const omitted = new Map<string, number>();
    for (const path of missing) {
      const prefix =
        path
          .split("/")
          .slice(0, Math.min(3, path.split("/").length - 1))
          .join("/") || ".";
      omitted.set(prefix, 1 + (omitted.get(prefix) ?? 0));
    }
    outside.push({
      repository,
      point,
      views,
      otherViews: missing.length,
      // Show the five folders with the most views outside the selection.
      examples: [...omitted]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([p, c]) => p + " (" + c + ")")
        .join(" | "),
    });
    if (!paths.size)
      throw Error("No frontend sources for " + repository + " " + point);
  }
  selected.push({ repository, adoption, baseline, middle, tip, roots: picked });
}
// Catch path corrections that did not match any selected project.
if (
  !selected.length ||
  Object.keys(changes).some((k) => !selected.some((x) => x.repository === k))
)
  throw Error("Mismatched path review");
for (const [file, contents] of Object.entries({
  "targets.json": JSON.stringify(selected, null, 2) + "\n",
  "paths.csv": csv(inventory, Object.keys(inventory[0])),
  "other-views.csv": csv(outside, Object.keys(outside[0])),
})) {
  const dest = resolve(folder, file);
  if (existsSync(dest)) throw Error("Choose a fresh output directory");
  writeFileSync(dest, contents, { flag: "wx" });
}
console.log(
  selected.length,
  "projects,",
  inventory.length,
  "verified path entries",
);
