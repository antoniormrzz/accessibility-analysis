// Check the selected commits against Git history and count the files at each date.

import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { existsSync } from "node:fs";

export type Target = {
  repository: string;
  adoption: string;
  tip: string;
  baseline?: string;
  middle?: string;
};

const run = promisify(execFile);
const revision = /^[0-9a-f]{40}$/;
const repositoryName = /^[\w.-]+\/[\w.-]+$/;
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+]00:00)$/;

// Convert a Git timestamp in seconds to a UTC date and time.
const date = (seconds: number) => new Date(seconds * 1000).toISOString();

// Check the repository name, latest commit ID and timestamp of the first recorded AI use.
function validate(target: Target) {
  if (
    !target ||
    typeof target.repository !== "string" ||
    !repositoryName.test(target.repository)
  ) {
    throw new Error("Expected a GitHub owner/repository name");
  }
  if (typeof target.tip !== "string" || !revision.test(target.tip)) {
    throw new Error("Expected a pinned 40-character Git commit ID");
  }
  if (
    typeof target.adoption !== "string" ||
    !utc.test(target.adoption) ||
    !Number.isFinite(Date.parse(target.adoption)) ||
    new Date(target.adoption).toISOString().slice(0, 19) !==
      target.adoption.slice(0, 19)
  ) {
    throw new Error("Expected a valid UTC trace timestamp to the second");
  }
}

// Read the local Git history without fetching missing objects or using personal Git settings.
export async function git(directory: string, args: string[]) {
  const { stdout } = await run(
    "git",
    [
      "--no-pager",
      "--no-lazy-fetch",
      "--no-replace-objects",
      "--git-dir=" + directory,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "protocol.allow=never",
      ...args,
    ],
    {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        LC_ALL: "C",
        TZ: "UTC",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
      },
      encoding: "buffer",
      maxBuffer: 128 * 1024 * 1024,
    },
  );
  return stdout;
}

export const skipDir =
  /(^|\/)(?:node_modules|vendor|vendors|bower_components|third[_-]?party|dist|build|out|coverage|\.next|\.nuxt|\.cache|__tests__|__mocks__|tests?|specs?|e2e|cypress|fixtures?|mocks?|examples?|demos?|stories|storybook|\.storybook|docs?|documentation|generated|__generated__|[.]github)\//i;
export const skipFile =
  /\.(?:min|bundle|generated|test|spec|stories|story|d)\.[^/]+$|(?:^|\/)(?:[^/]+\.)?config\.[cm]?[tj]s$/i;
export const templates =
  /\.(?:html?|tsx|jsx|vue|svelte|astro|pug|jade|ejs|hbs|handlebars|twig|erb|haml|slim|jinja2?|njk|jsp|cshtml|razor|eex|heex|blade\.php|mustache)$/i;
const style = /\.(?:css|scss|sass|less|styl)$/i;
const script = /\.(?:[cm]?[jt]s|coffee)$/i;
const otherSource =
  /\.(?:py|rb|go|rs|java|kt|kts|php|cs|fs|c|cc|cpp|h|hpp|scala|ex|exs|swift|dart|clj|cljs|lua|pl|sh|sql|elm|groovy|vb|m|mm|r)$/i;

// Count regular files by type, skipping symbolic links and submodules.
export function countTree(tree: Buffer) {
  const counts = {
    trackedFiles: 0,
    templatesAndJsx: 0,
    scripts: 0,
    stylesheets: 0,
    otherSource: 0,
    excludedPaths: 0,
    otherFiles: 0,
  };
  let start = 0;
  while (start < tree.length) {
    // Git separates entries with a zero byte because filenames can contain tabs and newlines.
    const end = tree.indexOf(0, start);
    const tab = tree.indexOf(9, start);
    if (end < 0 || tab < start || tab >= end)
      throw new Error("Truncated Git tree");
    const mode = tree.toString("ascii", start, start + 6);
    const path = tree.toString("utf8", tab + 1, end);
    start = end + 1;
    if (mode === "120000" || mode === "160000") continue;
    if (mode !== "100644" && mode !== "100755")
      throw new Error("Unexpected Git object mode");
    counts.trackedFiles++;
    if (skipDir.test(path) || skipFile.test(path)) counts.excludedPaths++;
    else if (templates.test(path)) counts.templatesAndJsx++;
    else if (style.test(path)) counts.stylesheets++;
    else if (script.test(path)) counts.scripts++;
    else if (otherSource.test(path)) counts.otherSource++;
    else counts.otherFiles++;
  }
  return counts;
}

// Read the first-parent history and count files at each selected commit without checking it out.
export async function collectRepository(cache: string, target: Target) {
  validate(target);
  const directory = resolve(
    cache,
    target.repository.toLowerCase().replace("/", "--") + ".git",
  );
  if (!existsSync(join(directory, "HEAD")))
    throw new Error("Local bare Git repository missing");
  if (existsSync(join(directory, "shallow")))
    throw new Error("Shallow repository cannot guarantee complete history");
  const history = await git(directory, [
    "rev-list",
    "--first-parent",
    "--timestamp",
    target.tip,
    "--",
  ]);
  // Stop if the history disagrees with the commits chosen for the study.
  const versions = studyVersions(target, history.toString("ascii"));
  const results = [];
  for (const point of versions) {
    const tree = await git(directory, [
      "ls-tree",
      "-rz",
      "--full-tree",
      point.sha,
    ]);
    results.push({
      repository: target.repository,
      traceUtc: date(Date.parse(target.adoption) / 1000),
      baselineDays: "", // The 2020 cutoff is fixed, so there is no offset in days.
      ...point,
      ...countTree(tree),
    });
  }
  return results;
}

// Check the 2020 and 2026 commits and, when supplied, the date and position of the middle commit.
export function studyVersions(target: Target, history: string) {
  validate(target);
  if (!target.baseline || !revision.test(target.baseline))
    throw Error("Expected the reviewed 2020 commit");
  const end = Date.parse("2020-12-31T23:59:59Z") / 1000;
  const [currentTime, current] = history.split("\n", 1)[0].split(" ");
  // The history starts at the newest commit. Take the first one at or before the end of 2020.
  const before = history
    .trimEnd()
    .split("\n")
    .find((line) => Number(line.split(" ", 1)[0]) <= end);
  if (
    !before ||
    before.split(" ")[1] !== target.baseline ||
    date(+before.split(" ")[0]).slice(0, 4) !== "2020"
  )
    throw Error("Pinned baseline is not the last eligible 2020 version");
  if (
    current !== target.tip ||
    date(+currentTime).slice(0, 4) !== "2026" ||
    Date.parse(target.adoption) <= end * 1000 ||
    Date.parse(target.adoption) >= Date.parse("2026-01-01T00:00:00Z")
  )
    throw Error(
      "Expected a trace after 2020 and before the 2026 observation year, and a pinned 2026 version",
    );
  const extra = [];
  if (target.middle !== undefined) {
    const chain = history.trimEnd().split("\n");
    // The middle commit must be on this branch between the other two commits.
    const index = chain.findIndex((line) => line.endsWith(" " + target.middle));
    const seconds = Number(chain[index]?.split(" ")[0]);
    const trace = Date.parse(target.adoption) / 1000;
    if (
      typeof target.middle !== "string" ||
      !revision.test(target.middle) ||
      index <= 0 ||
      index >= chain.indexOf(before) ||
      !Number.isSafeInteger(seconds) ||
      seconds > trace - 60 * 86400 ||
      seconds < trace - 90 * 86400
    )
      throw Error(
        "Expected a first-parent middle snapshot 60 to 90 days before the trace",
      );
    extra.push({
      point: "middle",
      sha: target.middle,
      committed: date(seconds),
      cutoff: date(trace - 60 * 86400),
    });
  }
  return [
    {
      point: "before",
      sha: target.baseline,
      committed: date(+before.split(" ")[0]),
      cutoff: date(end),
    },
    ...extra,
    {
      point: "current",
      sha: target.tip,
      committed: date(+currentTime),
      cutoff: date(+currentTime),
    },
  ];
}

// Collect several repositories at once and return their rows in input order.
export async function collectBatch(cache: string, targets: Target[], jobs = 4) {
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8)
    throw new Error("Local worker count must be between 1 and 8");
  if (!Array.isArray(targets) || !targets.length)
    throw new Error("Expected a nonempty array of repository inputs");
  const names = new Set<string>();
  for (const target of targets) {
    validate(target);
    const name = target.repository.toLowerCase();
    if (names.has(name)) throw new Error("Duplicate repository " + name);
    names.add(name);
  }
  const output: Awaited<ReturnType<typeof collectRepository>>[] = [];
  let next = 0;

  // Take the next repository from the queue. Stop assigning work if a repository fails.
  async function worker() {
    while (next < targets.length) {
      const index = next++;
      const target = targets[index];
      try {
        output[index] = await collectRepository(cache, target);
      } catch (error) {
        next = targets.length;
        const detail = error instanceof Error ? error.message : "Git error";
        throw new Error(target.repository + ": " + detail.slice(0, 400));
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(jobs, targets.length) }, worker),
  );
  return output.flat();
}
