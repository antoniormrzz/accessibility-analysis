// Test commit selection, file counts and parallel scans with a small local Git history.

import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { collectBatch, countTree, studyVersions } from "../src/snapshots.ts";

const day = 86400;
const trace = Date.parse("2025-01-01T00:00:00Z") / 1000;
const cutoff = Date.parse("2020-12-31T23:59:59Z") / 1000;
const input = {
  repository: "fixture/web",
  adoption: "2025-01-01T00:00:00Z",
  tip: "a".repeat(40),
};

// Accept a commit exactly at the cutoff and reject one a second later.
test("Selects the last first-parent revision at the 2020 UTC cutoff", () => {
  const first = "b".repeat(40),
    second = "c".repeat(40);
  const target = { ...input, baseline: second };
  const history = [
    Date.parse("2026-01-01T00:00:00Z") / 1000 + " " + input.tip,
    cutoff + 1 + " " + first,
    cutoff + " " + second,
  ].join("\n");
  const pair = studyVersions(target, history);
  assert.equal(pair[0].sha, second);
  assert.equal(pair[0].committed, pair[0].cutoff);
  assert.equal(pair[1].sha, input.tip);
  // Reject a different baseline, a moving branch reference and an impossible calendar date.
  assert.throws(
    () => studyVersions({ ...target, baseline: first }, history),
    /2020/,
  );
  assert.throws(
    () => studyVersions({ ...target, tip: "HEAD" }, history),
    /pinned/,
  );
  assert.throws(
    () =>
      studyVersions({ ...target, adoption: "2025-02-30T00:00:00Z" }, history),
    /UTC/,
  );
});

// Make sure a tab or newline in a filename cannot split one Git entry into two.
test("Counts regular files once, including unusual names, and skips symlinks and submodules", () => {
  const files = [
    "src/Hello\nworld.tsx",
    "src/a\tb.JS",
    "src/theme.scss",
    "src/code.py",
    "README.md",
    "test/foo.js",
    "src/Header.test.tsx",
    "src/a.min.js",
    "node_modules/a/index.js",
    "dist/styles.css",
    "views/page.blade.php",
    "src/type.d.ts",
    "link",
    "submodule",
  ];
  // Build a Git tree listing with the correct file mode for each kind of entry.
  const tree = files.map((path) => {
    const mode =
      path === "link"
        ? "120000 blob"
        : path === "submodule"
          ? "160000 commit"
          : "100644 blob";
    return mode + " " + "d".repeat(40) + "\t" + path + "\0";
  });
  assert.deepEqual(countTree(Buffer.from(tree.join(""))), {
    trackedFiles: 12,
    templatesAndJsx: 2,
    scripts: 1,
    stylesheets: 1,
    otherSource: 1,
    excludedPaths: 6,
    otherFiles: 1,
  });
});

// Build a temporary repository with a side branch and just two readable frontend files.
function fixture(cache: string, name: string) {
  const dir = join(cache, "fixture--" + name + ".git");
  mkdirSync(join(dir, "refs", "heads"), { recursive: true });
  mkdirSync(join(dir, "objects"));
  // Store one compressed Git object in the test repository and return its ID.
  const object = (type: string, payload: Buffer) => {
    const bytes = Buffer.concat([
      Buffer.from(type + " " + payload.length + "\0"),
      payload,
    ]);
    const hash = createHash("sha1").update(bytes).digest("hex");
    const prefix = join(dir, "objects", hash.slice(0, 2));
    mkdirSync(prefix, { recursive: true });
    writeFileSync(join(prefix, hash.slice(2)), deflateSync(bytes));
    return hash;
  };

  // Create a commit with a chosen date, set of files and parent commits.
  function commit(time: number, files: string[], parents: string[] = []) {
    const tree = object(
      "tree",
      Buffer.concat(
        // Only index.html and app.js need real contents. The other entries test file counts.
        files
          .sort()
          .flatMap((path) => [
            Buffer.from("100644 " + path + "\0"),
            path === "index.html"
              ? Buffer.from(
                  object("blob", Buffer.from('<main><img alt="x"></main>')),
                  "hex",
                )
              : path === "app.js"
                ? Buffer.from(
                    object(
                      "blob",
                      Buffer.from(
                        'throw Error("never execute"); button.setAttribute("aria-label","OK")',
                      ),
                    ),
                    "hex",
                  )
                : Buffer.alloc(20, 1),
          ]),
      ),
    );
    const body = [
      "tree " + tree,
      // Preserve parent order so the merge has a known first parent.
      ...parents.map((p) => "parent " + p),
      "author <> " + time + " +0000",
      "committer <> " + time + " +0000",
      "",
      "fixture",
      "",
    ].join("\n");
    return object("commit", Buffer.from(body));
  }
  const first = commit(Date.parse("2020-12-20T00:00:00Z") / 1000, [
    "index.html",
    "package.json",
  ]);
  const branch = commit(cutoff, ["branch-only.vue"]);
  const middle = commit(trace - 65 * day, ["index.html", "app.js"], [first]);
  const tip = commit(
    Date.parse("2026-12-20T00:00:00Z") / 1000,
    ["app.js", "index.html", "package.json", "theme.css"],
    [middle, branch],
  );
  // Point HEAD at the side branch so the test catches any use of HEAD in place of the chosen tip.
  writeFileSync(join(dir, "HEAD"), branch + "\n");
  return {
    first,
    middle,
    branch,
    target: { ...input, repository: "fixture/" + name, tip },
  };
}

// Compare output files byte for byte when scanning the same local repositories in parallel.
test("The CLI produces identical raw rows with one and four workers, offline, without file contents", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "snapshot-test-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  // Use an unsorted list to check that the output follows the input order.
  const fixtures = ["z", "a", "d", "b"].map((name) => fixture(dir, name));
  // Use both frontend files at the middle date and one at each end.
  const inputs = fixtures.map((f) => ({
    ...f.target,
    baseline: f.first,
    middle: f.middle,
    roots: {
      before: ["index.html"],
      middle: ["app.js", "index.html"],
      current: ["app.js"],
    },
  }));
  const rows = await collectBatch(dir, inputs, 2);
  assert.equal(rows.length, 12);
  assert.deepEqual(
    rows.map((r) => r.trackedFiles),
    [2, 2, 4, 2, 2, 4, 2, 2, 4, 2, 2, 4],
  );
  assert.equal(rows[0].sha, fixtures[0].first);
  assert.equal(rows[1].sha, fixtures[0].middle);
  assert.equal(rows[2].scripts, 1);
  assert.equal(rows[2].stylesheets, 1);
  // The first row for each project should follow the input order.
  assert.deepEqual(
    rows.filter((r) => r.point === "before").map((r) => r.repository),
    inputs.map((r) => r.repository),
  );
  const source = join(dir, "input.json");
  const cli = fileURLToPath(new URL("../src/detect.ts", import.meta.url));
  // Run the scanner with the requested worker count and a new output folder.
  const run = (jobs: number, output: string) =>
    execFileSync(
      process.execPath,
      [
        cli,
        "--cache",
        dir,
        "--input",
        source,
        "--output",
        output,
        "--jobs",
        String(jobs),
      ],
      { stdio: "pipe" },
    );
  writeFileSync(source, JSON.stringify(inputs));
  const serial = join(dir, "serial"),
    parallel = join(dir, "parallel");
  run(1, serial);
  run(4, parallel);
  // Compare the two shared tables as well as the raw rows for every project.
  for (const file of [
    "coverage.csv",
    "warnings.csv",
    ...inputs.map((x) => x.repository.replace("/", "--") + ".jsonl"),
  ]) {
    assert.deepEqual(
      readFileSync(join(serial, file)),
      readFileSync(join(parallel, file)),
    );
  }
  // A missing repository must fail the run even when all the other workers succeed.
  writeFileSync(
    source,
    JSON.stringify([
      ...inputs,
      { ...inputs[0], repository: "fixture/missing" },
    ]),
  );
  assert.throws(() => run(4, join(dir, "missing")), /repository missing/);
  await assert.rejects(collectBatch(dir, [input, input]), /Duplicate/);
  await assert.rejects(collectBatch(dir, inputs, 0), /worker/);
});

// Change the selected path across dates and check that damaged output fails verification.
test("Study scan follows a frontend move and rejects missing rows, duplicates and wrong blobs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "study-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { first, middle, target } = fixture(dir, "web");
  const entry = {
    ...target,
    baseline: first,
    middle,
    roots: { before: ["index.html"], middle: ["app.js"], current: ["app.js"] },
  };
  const input = join(dir, "targets.json"),
    out = join(dir, "out");
  writeFileSync(input, JSON.stringify([entry]));
  const cli = fileURLToPath(new URL("../src/detect.ts", import.meta.url));
  execFileSync(
    process.execPath,
    [cli, "--input", input, "--cache", dir, "--output", out],
    { stdio: "pipe" },
  );
  const { plan } = await import("../src/source-blobs.ts");
  const { readRows, verifyRows } = await import("../src/verify.ts");
  const [p] = await plan(dir, [entry], 1);
  const rows = readRows(out, target.repository, p);
  // Check the year, total files and selected frontend files for each commit.
  assert.deepEqual(
    rows
      .filter((r) => r.coverage)
      .map((r) => [r.committed.slice(0, 4), r.trackedFiles, r.frontendFiles]),
    [
      ["2020", 2, 1],
      ["2024", 2, 1],
      ["2026", 4, 1],
    ],
  );
  assert.equal(rows[0].sites[1].attrs.alt, "x");
  assert.equal(rows[2].operations[0].name, "aria-label");
  // Remove a row, duplicate it, then substitute a different Git ID in a separate check.
  assert.throws(
    () => verifyRows(target.repository, rows.slice(1), p),
    /missing file/,
  );
  assert.throws(
    () => verifyRows(target.repository, rows.concat(rows[0]), p),
    /duplicate/,
  );
  assert.throws(
    () =>
      verifyRows(
        target.repository,
        [{ ...rows[0], blob: target.tip }, ...rows.slice(1)],
        p,
      ),
    /wrong Git blob/,
  );
  await assert.rejects(
    plan(dir, [{ ...entry, roots: { before: [], current: ["app.js"] } }], 1),
    /Invalid frontend/,
  );
  await assert.rejects(
    plan(dir, [{ ...entry, adoption: "2026-01-01T00:00:00Z" }], 1),
    /before the 2026/,
  );
});

// Check that the middle version has the right commit and a complete set of source files.
test("Three dated frontend selections require a distinct mainline middle version and verify every record", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "triple-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { first, middle, branch, target } = fixture(dir, "versions");
  const roots = {
    before: ["index.html"],
    middle: ["app.js", "index.html"],
    current: ["app.js"],
  };
  const app = { ...target, baseline: first, middle, roots };
  const { plan, inventory } = await import("../src/source-blobs.ts");
  const { scan } = await import("../src/scan.ts");
  const { readRows, verifyRows } = await import("../src/verify.ts");
  await assert.rejects(
    plan(dir, [{ ...app, middle: undefined }], 1),
    /three pinned versions/,
  );
  const [p] = await plan(dir, [app], 1);
  assert.equal(p.ids.length, 2);
  assert.deepEqual(inventory(p).missing, []);
  const out = join(dir, "raw");
  await scan([p], out, 1);
  const rows = readRows(out, target.repository, p);
  // Each date has its own file count, even though the same two blobs are reused.
  assert.deepEqual(
    rows
      .filter((x) => x.coverage)
      .map((x) => [x.point, x.sha, x.frontendFiles]),
    [
      ["before", first, 1],
      ["middle", middle, 2],
      ["current", target.tip, 1],
    ],
  );
  assert.equal(
    readFileSync(join(out, "coverage.csv"), "utf8").trim().split("\n").length,
    4,
  );
  // Omit the entire middle version, then omit just one file from that version.
  assert.throws(
    () =>
      verifyRows(
        target.repository,
        rows.filter((x) => x.point !== "middle"),
        p,
      ),
    /expected versions/,
  );
  assert.throws(
    () =>
      verifyRows(
        target.repository,
        rows.filter((x) => x.point !== "middle" || x.path !== "app.js"),
        p,
      ),
    /missing file/,
  );
  // Reject commits outside the main history, repeated endpoints and unknown IDs.
  for (const invalid of [branch, target.tip, first, "", "a".repeat(40)])
    await assert.rejects(
      plan(dir, [{ ...app, middle: invalid }], 1),
      /middle snapshot/,
    );
  // Move the reference date one day beyond each end of the allowed window.
  for (const days of [59, 91])
    await assert.rejects(
      plan(
        dir,
        [
          {
            ...app,
            adoption: new Date((trace + (days - 65) * day) * 1000)
              .toISOString()
              .replace(".000", ""),
          },
        ],
        1,
      ),
      /middle snapshot/,
    );
  await assert.rejects(
    plan(dir, [{ ...app, roots: { ...roots, middle: undefined } }], 1),
    /Invalid frontend/,
  );
});
