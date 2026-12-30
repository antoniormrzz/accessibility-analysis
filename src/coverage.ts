// Summarize how much code was scanned and list files that need review.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { checkFiles, readRows } from "./verify.ts";
import { type Plan } from "./source-blobs.ts";

// Check each project's output, then write coverage.csv and warnings.csv.
export function exportCoverage(directory: string, plans: Plan[]) {
  // Expect one raw file for each project in the scan plan.
  checkFiles(
    directory,
    plans.map((p) => p.repository),
  );
  const observations: Record<string, string | number>[] = [];
  const warnings: Record<string, string>[] = [];
  for (const p of plans) {
    const rows = readRows(directory, p.repository, p);
    // Each version ends with a summary row. Count lines from the files that belong to it.
    for (const { coverage, ...row } of rows.filter((r) => r.coverage)) {
      const parsed = rows.filter(
        (x) => x.point === row.point && x.path && Number.isInteger(x.lines),
      );
      // A partially parsed file still contributes its full line count.
      const parsedLines = parsed.reduce((n, x) => n + x.lines, 0);
      observations.push({ ...row, ...coverage, parsedLines });
      for (const x of rows) {
        if (
          x.sha !== row.sha ||
          !x.path ||
          ["parsed", "excluded"].includes(x.status)
        )
          continue;
        warnings.push({
          repository: row.repository,
          point: x.point,
          status: x.status,
          path: x.path,
          issues: (x.issues ?? []).join(" "),
          url:
            "https://github.com/" +
            row.repository +
            "/blob/" +
            row.sha +
            "/" +
            x.path.split("/").map(encodeURIComponent).join("/"),
        });
      }
    }
  }
  if (!observations.length) throw Error("No observations");
  writeFileSync(
    join(directory, "coverage.csv"),
    csv(observations, [
      // Include a column for each status, even those first seen in the last project.
      ...new Set(observations.flatMap((row) => Object.keys(row))),
    ]),
  );
  writeFileSync(
    join(directory, "warnings.csv"),
    csv(warnings, ["repository", "point", "status", "path", "issues", "url"]),
  );
}

// Build a CSV string in the requested column order, using zero for missing counts.
export function csv(
  rows: Record<string, string | number>[],
  columns: string[],
) {
  // Quote text and double any quotes inside it. Leave numbers unquoted.
  const cells = (values: (string | number)[]) =>
    values
      .map((v) =>
        typeof v === "string" ? '"' + v.replaceAll('"', '""') + '"' : v,
      )
      .join(",");
  return (
    [
      columns.join(","),
      // Use the same column order for every row, even if a status is missing.
      ...rows.map((row) => cells(columns.map((k) => row[k] ?? 0))),
    ].join("\n") + "\n"
  );
}
