// Check frontend activity and select the middle commit for each project.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { scope, type App } from "./source-blobs.ts";
import { git, studyVersions } from "./snapshots.ts";
import { csv } from "./coverage.ts";

// The middle commit must be 60 to 90 days before the first recorded AI use.
const day = 86400;
const minimumLeadDays = 60;
const maximumLeadDays = 90;
const minimumBefore = 5;
const minimumAfter = 20;
type Revision = { time: number; sha: string; frontend: boolean };

// Find the newest commit that leaves at least five frontend changes before recorded AI use.
// The project also needs at least twenty frontend changes after that date.
export function screenActivity(history: Revision[], trace: number) {
  const recent = trace - minimumLeadDays * day;
  const oldest = trace - maximumLeadDays * day;
  let before60 = 0,
    before90 = 0,
    after = 0;
  let chosen: Revision | undefined;
  for (const r of history) {
    // Check the count first so a commit cannot count as a change after itself.
    if (!chosen && r.time <= recent && before90 >= minimumBefore) chosen = r;
    if (!r.frontend) continue;
    if (r.time > trace) after++;
    if (r.time >= oldest && r.time < trace) {
      before90++;
      if (r.time >= recent) before60++;
    }
  }
  const meetsCounts = before90 >= minimumBefore && after >= minimumAfter;
  const status = !meetsCounts
    ? "below minimum"
    : !chosen || chosen.time < oldest
      ? "older revision"
      : "eligible";
  return { before60, before90, after, status, chosen };
}

// Read the project history and check that the chosen commit contains frontend files.
async function inspect(cache: string, x: App) {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(x.repository) ||
    !/^[a-f0-9]{40}$/.test(x.tip) ||
    !x.baseline ||
    !x.roots ||
    Array.isArray(x.roots)
  )
    throw Error("Expected fixed study inputs");
  const dir = resolve(
    cache,
    x.repository.toLowerCase().replace("/", "--") + ".git",
  );
  if (existsSync(join(dir, "shallow"))) throw Error("Incomplete Git history");
  const trace = Date.parse(x.adoption) / 1000;
  const roots = [
    ...new Set([
      ...x.roots.before,
      ...(x.roots.middle ?? []),
      ...x.roots.current,
    ]),
  ];
  const ancestry = (
    await git(dir, ["rev-list", "--first-parent", "--timestamp", x.tip, "--"])
  ).toString("ascii");
  studyVersions(x, ancestry);
  // Count a merge once, even if it brings in several commits.
  const changed = (
    await git(dir, [
      "log",
      "--first-parent",
      "--diff-merges=first-parent",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--name-only",
      "-z",
      "--format=%x00%H%x00",
      "--since-as-filter=@" + (trace - maximumLeadDays * day),
      x.tip,
      "--",
    ])
  ).toString();
  const flags = new Map<string, boolean>();
  for (const chunk of changed.split(/\0(?=[a-f0-9]{40}\0)/).slice(1)) {
    const [sha, ...paths] = chunk.split("\0");
    // One changed frontend file is enough to count the commit.
    flags.set(
      sha,
      paths.some(
        (path) => path && scope(path.replace(/^\n/, ""), roots) === "scan",
      ),
    );
  }
  // Require change records from 90 days before the first recorded AI use onward.
  const history = ancestry
    .trimEnd()
    .split("\n")
    .map((line) => {
      const [t, sha] = line.split(" ");
      if (+t >= trace - maximumLeadDays * day && !flags.has(sha))
        throw Error("Missing change metadata for " + sha);
      return { time: +t, sha, frontend: flags.get(sha) ?? false };
    });
  const { chosen, ...counts } = screenActivity(history, trace);
  let middleFiles = 0;
  if (chosen && counts.after >= minimumAfter) {
    const paths = (
      await git(dir, ["ls-tree", "-rz", "--full-tree", chosen.sha])
    )
      .toString()
      .split("\0");
    // Count regular files with a supported extension in the selected folders.
    middleFiles = paths.filter(
      (p) =>
        p.startsWith("100") &&
        scope(p.slice(p.indexOf("\t") + 1), roots) === "scan",
    ).length;
    if (!middleFiles) throw Error("Review middle frontend paths");
  }
  return {
    repository: x.repository,
    traceUtc: x.adoption,
    ...counts,
    middleCommit: chosen?.sha ?? "",
    middleUtc: chosen ? new Date(chosen.time * 1000).toISOString() : "",
    daysBefore: chosen ? ((trace - chosen.time) / day).toFixed(3) : "",
    middleFiles: middleFiles || "",
    baseline: x.baseline!,
    tip: x.tip,
  };
}

// Read the candidate list and write one activity row per project in the original order.
async function main() {
  const [input, cache, output] = process.argv.slice(2);
  if (!input || !cache || !output)
    throw Error("Expected targets.json, cache directory and output.csv");
  const apps: App[] = JSON.parse(readFileSync(input, "utf8"));
  // Reject duplicate repository names even when the capitalization differs.
  if (
    !apps.length ||
    new Set(apps.map((x) => x.repository.toLowerCase())).size !== apps.length
  )
    throw Error("Missing or duplicate applications");
  const rows: Awaited<ReturnType<typeof inspect>>[] = [];
  let next = 0;

  // Take the next project and save its result at the matching input position.
  async function worker() {
    while (next < apps.length) {
      const i = next++;
      try {
        rows[i] = await inspect(cache, apps[i]);
      } catch (e) {
        throw Error(apps[i].repository + " " + String(e));
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  writeFileSync(output, csv(rows, Object.keys(rows[0])), { flag: "wx" });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
