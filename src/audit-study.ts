// Check the collected files, dates and line counts against Git and the original project selection.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { parse } from "csv-parse/sync";
import { contents, plan, type App } from "./source-blobs.ts";
import { git } from "./snapshots.ts";
import { checkFiles, readRows } from "./verify.ts";
import { csv } from "./coverage.ts";

const [folder, cache, selection, references] = process.argv.slice(2);
if (!selection)
  throw Error("Expected study directory, cache and selection CSV");
const referenceRows: Record<string, string>[] = [];
const raw = join(folder, "raw");

// Read a study CSV using the first row as column names.
const table = (file: string): Record<string, string>[] =>
  parse(readFileSync(file), { columns: true, skip_empty_lines: true });
const apps: App[] = JSON.parse(
  readFileSync(join(folder, "targets.json"), "utf8"),
);
const activity = table(join(folder, "activity.csv"));
const paths = table(join(folder, "paths.csv"));

// Only projects that passed selection should appear in the scan.
const screening = table(selection).filter((x) => x.study === "included");
const plans = await plan(cache, apps, 4);

// Rebuild the size table in scan order to catch missing or changed rows.
const sizes = plans.flatMap((p) => p.points.map((q) => q.row));
assert.equal(
  readFileSync(join(folder, "sizes.csv"), "utf8"),
  csv(sizes, Object.keys(sizes[0])),
);
// Check for missing and unexpected project files before reading their contents.
checkFiles(
  raw,
  apps.map((x) => x.repository),
);
assert.equal(activity.length, apps.length);
let blobs = 0,
  bytes = 0,
  pathsChecked = 0,
  links = 0,
  linksAtOtherRevision = 0,
  lineChecks = 0;
const statuses: Record<string, number> = {};
for (const [i, p] of plans.entries()) {
  const app = apps[i],
    { repository, baseline, middle, tip, adoption, roots } = app;
  assert(baseline && middle && !Array.isArray(roots) && roots.middle);
  // Each project must have one selection record and a matching activity record.
  const matches = screening.filter((x) => x.repository === repository);
  assert.equal(matches.length, 1, repository);
  const evidence = matches[0];
  // Check the commit dates and activity counts again after any path changes.
  const a = activity.find((x) => x.repository === repository);
  assert(
    a && a.status === "eligible" && +a.before90 >= 5 && +a.after >= 20,
    repository,
  );
  assert.deepEqual(
    [a.baseline, a.middleCommit, a.tip, a.traceUtc, a.middleUtc],
    [baseline, middle, tip, adoption, p.points[1].row.committed],
  );
  assert.deepEqual(
    [evidence.baseline, evidence.tip, evidence.adoption],
    [baseline, tip, adoption],
  );
  const rows = readRows(raw, repository, p);
  // Group repeated copies of a file by Git ID so we only read its contents once.
  const byId = new Map<string, { size: number; lines?: number }[]>();
  for (const f of rows) {
    if (!f.path) continue;
    statuses[f.status] = (statuses[f.status] ?? 0) + 1;
    if (f.status === "unsupported" || f.status === "excluded") continue;
    if (!byId.has(f.blob)) byId.set(f.blob, []);
    byId.get(f.blob)!.push({ size: f.size, lines: f.lines });
  }
  assert.equal(byId.size, p.ids.length);
  const lines = new Map<string, number>();
  // Rebuild the Git blob ID from the file bytes and compare it with the saved ID.
  for (const { id, size, data } of contents(p)) {
    const buf = data ?? (await git(p.dir, ["cat-file", "blob", id]));
    assert.equal(size, buf.length);
    assert.equal(
      createHash("sha1")
        .update("blob " + size + "\0")
        .update(buf)
        .digest("hex"),
      id,
      repository,
    );
    // A final line without a newline still counts as one line.
    let n = buf.length && buf[buf.length - 1] !== 10 ? 1 : 0;
    for (let j = buf.indexOf(10); j >= 0; j = buf.indexOf(10, j + 1)) n++;
    lines.set(id, n);
    for (const row of byId.get(id)!) {
      assert.equal(row.size, size);
      if (row.lines !== undefined) {
        assert.equal(row.lines, n);
        lineChecks++;
      }
    }
    blobs++;
    bytes += size;
  }
  for (const { row, files } of p.points) {
    const pt = row.point as "before" | "middle" | "current";
    // Compare the reviewed paths with the paths scanned at this date.
    const entries = paths.filter(
      (x) => x.repository === repository && x.point === pt,
    );
    assert.deepEqual(entries.map((x) => x.root).sort(), roots[pt], repository);
    // Include unsupported files in the inventory so gaps remain visible.
    const frontend = files.filter((f) =>
      ["scan", "unsupported"].includes(f.status),
    );
    for (const e of entries) {
      // Check the file count and example path for each folder or individual file.
      const list = frontend.filter((f) =>
        e.root.endsWith("/") ? f.path.startsWith(e.root) : f.path === e.root,
      );
      assert.equal(e.sha, row.sha);
      assert.equal(+e.sourceFiles, list.length);
      // The example path must belong to the same folder and commit as the count.
      assert(list.some((f) => f.path === e.example));
      pathsChecked++;
    }
    // The selection record links to two examples from 2020 and one from 2026.
    for (const key of pt === "before"
      ? ["interaction", "secondView"]
      : pt === "current"
        ? ["source2026"]
        : []) {
      const url = new URL(evidence[key]);
      const [, owner, name, kind, sha, ...parts] = url.pathname.split("/");
      assert.equal(url.hostname, "github.com");
      assert.equal(owner + "/" + name, repository);
      assert.equal(kind, "blob");
      const path = decodeURIComponent(parts.join("/"));
      // The linked example must be in the list of files selected for scanning.
      const f = frontend.find((f) => f.path === path);
      assert(f && f.status === "scan", repository + " " + path);
      let screeningBlob = f.id;
      if (sha !== row.sha) {
        // If the link points to another 2026 commit, look up the file in that version too.
        assert(
          pt === "current" && /^[0-9a-f]{40}$/.test(sha),
          repository + " " + key,
        );
        const tree = await git(p.dir, [
          "--literal-pathspecs",
          "ls-tree",
          "-z",
          sha,
          "--",
          path,
        ]);
        assert(
          tree.toString().endsWith("\t" + path + "\0"),
          repository + " " + path,
        );
        screeningBlob = tree.toString().split("\t")[0].split(" ")[2];
        assert(/^[a-f0-9]{40}$/.test(screeningBlob));
        linksAtOtherRevision++;
      } else if (url.hash) {
        const line = Number(/^#L(\d+)/.exec(url.hash)?.[1]);
        assert(line >= 1 && line <= lines.get(f.id)!, repository + " " + path);
      }
      referenceRows.push({
        repository,
        point: pt,
        field: key,
        screeningURL: evidence[key],
        screeningBlob,
        collectionURL:
          "https://github.com/" +
          repository +
          "/blob/" +
          row.sha +
          "/" +
          path.split("/").map(encodeURIComponent).join("/") +
          (sha === row.sha ? url.hash : ""),
        collectionBlob: f.id,
      });
      links++;
    }
  }
}
assert.equal(pathsChecked, paths.length);
if (references)
  writeFileSync(references, csv(referenceRows, Object.keys(referenceRows[0])), {
    flag: "wx",
  });
console.log(
  JSON.stringify(
    {
      repositories: plans.length,
      snapshots: sizes.length,
      pathsChecked,
      links,
      linksAtOtherRevision,
      // Report how many linked examples changed between selection and collection.
      linksWithDifferentContents: referenceRows.filter(
        (x) => x.screeningBlob !== x.collectionBlob,
      ).length,
      blobs,
      bytes,
      lineChecks,
      statuses,
    },
    null,
    2,
  ),
);
