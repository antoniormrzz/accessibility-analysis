// Select frontend files at each date and read their contents from the Git cache.

import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  collectBatch,
  skipDir,
  skipFile,
  templates,
  type Target,
} from "./snapshots.ts";

export type App = Target & {
  roots: { before: string[]; middle?: string[]; current: string[] };
};

// Decide which files to scan. Track unsupported formats separately so we can report gaps.
export function scope(path: string, roots?: string[]) {
  // A trailing slash selects a folder. Any other path must match a single file.
  if (
    roots &&
    !roots.some((root) =>
      root.endsWith("/") ? path.startsWith(root) : path === root,
    )
  )
    return "outside";
  if (
    skipDir.test(path) ||
    skipFile.test(path) ||
    /(^|\/)(?:3rdparty|locales?|i18n|l10n|translations?|__snapshots__|migrations|dummy-data|staticfiles|wwwroot\/lib|tests_[^/]+|playwright|deps|integration[-_]tests|test[-_]support|testutils|tinymce|mailers?|emails?|app\/api|pages\/api|bundle)\/|(?:^|\/)(?:jquery|bootstrap|popper|moment)(?:[.-][\d.]+)?\.(?:js|css)$/i.test(
      path,
    )
  )
    return "excluded";
  if (
    /\.(?:tsx?|jsx?|[cm][jt]s|html?|vue|php|(?:html\.)?erb|ejs|hbs|handlebars|cshtml|razor|twig|jinja2?|njk|css|scss)$/i.test(
      path,
    )
  )
    return "scan";
  if (
    templates.test(path) ||
    /\.(?:liquid|gjs|gts|less|styl|sass|mdx|aspx|jsp|jspx|svelte|astro|tmpl)$/i.test(
      path,
    )
  )
    return "unsupported";
  return "other";
}

// Run Git against the cache. Only an explicit download can use the network.
function git(dir: string, args: string[], input = "", online = false) {
  return execFileSync(
    "git",
    [
      "--no-pager",
      "--no-lazy-fetch",
      "--no-replace-objects",
      "--git-dir=" + dir,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "credential.helper=",
      "-c",
      "protocol.allow=never",
      "-c",
      "http.followRedirects=false",
      ...args,
    ],
    {
      cwd: dir,
      input,
      stdio: "pipe",
      timeout: 120000,
      maxBuffer: 128 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        LC_ALL: "C",
        TZ: "UTC",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: online ? "https" : "",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_OPTIONAL_LOCKS: "0",
      },
    },
  );
}

// List each version's files and collect the unique Git blob IDs needed for each repository.
export async function plan(cache: string, apps: App[], jobs: number) {
  const rows = await collectBatch(cache, apps, jobs);
  let offset = 0;
  // Match each repository to its three rows in the same order as the input.
  return apps.map((app) => {
    if (!app.roots || Array.isArray(app.roots) || !app.baseline || !app.middle)
      throw Error(
        app.repository +
          " needs explicit frontend paths and three pinned versions",
      );
    const dir = resolve(
      cache,
      app.repository.toLowerCase().replace("/", "--") + ".git",
    );
    const ids = new Set<string>();
    const count = 3;
    // Stop if a missing row would shift a commit into the next project.
    const group = rows.slice(offset, offset + count);
    offset += count;
    if (
      group.length !== count ||
      group.some((row) => row.repository !== app.repository)
    )
      throw Error("Unexpected snapshot order");
    // Use the paths selected for this date because the frontend may have moved.
    const points = group.map((row) => {
      const roots = app.roots[row.point as "before" | "middle" | "current"];
      // Require at least one relative path and reject paths that could leave the repository.
      if (
        !Array.isArray(roots) ||
        !roots.length ||
        roots.some(
          (p) =>
            typeof p !== "string" ||
            !p ||
            p.startsWith("/") ||
            p.split("/").includes(".."),
        )
      )
        throw Error(
          "Invalid frontend paths for " + row.repository + " " + row.point,
        );
      const files: { path: string; id: string; status: string }[] = [];
      for (const entry of git(dir, ["ls-tree", "-rz", "--full-tree", row.sha])
        .toString()
        .split("\0")) {
        if (!entry || /^(120000|160000) /.test(entry)) continue;
        const match = /^100(?:644|755) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(
          entry,
        );
        if (!match || match[2].includes("\ufffd"))
          throw Error("Unsupported path or mode");
        const [, id, path] = match,
          status = scope(path, roots);
        if (status === "scan") ids.add(id);
        files.push({ path, id, status });
      }
      // Require at least one supported file and check that each selected path exists.
      if (!files.some((f) => f.status === "scan"))
        throw Error("Empty source selection for " + row.repository);
      for (const root of roots)
        if (
          !files.some((f) =>
            root.endsWith("/") ? f.path.startsWith(root) : f.path === root,
          )
        )
          throw Error(row.repository + " missing " + root + " in " + row.point);
      // Count unsupported frontend files too, even though the scanner skips their contents.
      const frontendFiles = files.filter(
        (f) => f.status === "scan" || f.status === "unsupported",
      ).length;
      return {
        row: {
          ...row,
          frontendFiles,
          unsupportedFiles: files.filter((f) => f.status === "unsupported")
            .length,
        },
        files,
      };
    });
    return { repository: app.repository, dir, points, ids: [...ids].sort() };
  });
}
export type Plan = Awaited<ReturnType<typeof plan>>[number];

// Ask Git for the size of each cached file and list any missing blob IDs.
export function inventory(p: Plan) {
  const lines = git(
    p.dir,
    ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
    p.ids.join("\n") + "\n",
  )
    .toString()
    .trimEnd()
    .split("\n");
  if (lines.length !== p.ids.length) throw Error("Incomplete object inventory");
  const missing: string[] = [],
    sizes = new Map<string, number>();
  for (const [i, line] of lines.entries()) {
    const [id, type, n] = line.split(" ");
    if (id !== p.ids[i]) throw Error("Unexpected object order");
    if (type === "missing") missing.push(id);
    else if (type === "blob" && Number.isSafeInteger(+n)) sizes.set(id, +n);
    else throw Error("Unexpected object type");
  }
  return { missing, sizes };
}

// Add up the sizes of Git pack files so we can measure how much the cache grew.
function packed(dir: string) {
  const folder = join(dir, "objects", "pack");
  return readdirSync(folder)
    .filter((n) => n.endsWith(".pack"))
    .reduce((n, file) => n + statSync(join(folder, file)).size, 0);
}

// Report what is in the cache. Download missing blobs in batches only when requested.
export async function prepare(plans: Plan[], fetch: boolean) {
  const reports = [];
  let requests = 0;
  for (const p of plans) {
    let { missing, sizes } = inventory(p);
    const before = packed(p.dir),
      start = missing.length;
    // Keep one request in flight at a time and leave a pause between batches.
    if (fetch)
      for (let i = 0; i < missing.length; i += 1000) {
        if (requests++) await new Promise((done) => setTimeout(done, 1200));
        git(
          p.dir,
          [
            "-c",
            "fetch.negotiationAlgorithm=noop",
            "-c",
            "fetch.unpackLimit=1",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-auto-maintenance",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            "--filter=blob:none",
            "--stdin",
            "https://github.com/" + p.repository + ".git",
          ],
          missing.slice(i, i + 1000).join("\n") + "\n",
          true,
        );
      }
    if (fetch) ({ missing, sizes } = inventory(p));
    reports.push({
      repository: p.repository,
      unique: p.ids.length,
      missingBefore: start,
      missing: missing.length,
      packBytesAdded: packed(p.dir) - before,
      // Count each available blob once, even when several versions use it.
      availableBytes: [...sizes.values()].reduce((a, b) => a + b, 0),
    });
    if (fetch && missing.length) throw Error("Missing blobs after batch fetch");
  }
  // Write one inventory record per repository.
  return reports.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

const maxFileBytes = 2 * 1024 ** 2;
const batchTargetBytes = 16 * 1024 ** 2;

// Read local blobs in small batches. Return only the size and ID for files over the limit.
export function* contents(p: Plan) {
  const { missing, sizes } = inventory(p);
  if (missing.length)
    throw Error(
      p.repository + " needs " + missing.length + " blobs. Run prepare first.",
    );
  // Keep oversized files out of the Git request so they never enter memory.
  const ids = p.ids.filter((id) => sizes.get(id)! <= maxFileBytes);
  for (let i = 0; i < ids.length; ) {
    let limit = i,
      n = 0;
    while (limit < ids.length && n < batchTargetBytes)
      n += sizes.get(ids[limit++])!;
    const chunk = ids.slice(i, limit);
    const buf = git(p.dir, ["cat-file", "--batch"], chunk.join("\n") + "\n");
    let offset = 0;
    for (const id of chunk) {
      const end = buf.indexOf(10, offset),
        size = sizes.get(id)!;
      if (
        buf.toString("ascii", offset, end) !== id + " blob " + size ||
        buf[end + 1 + size] !== 10
      )
        throw Error("Corrupt batch");
      yield { id, size, data: buf.subarray(end + 1, end + 1 + size) };
      offset = end + size + 2;
    }
    i = limit;
  }
  for (const [id, size] of sizes)
    if (size > maxFileBytes) yield { id, size, data: null };
}
