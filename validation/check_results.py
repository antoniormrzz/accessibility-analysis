"""Check the saved results against the raw scan without using the analysis code."""

import csv
import hashlib
import json
import math
import sys
from collections import Counter, defaultdict
from datetime import datetime
from fractions import Fraction
from pathlib import Path
from statistics import median


def require(ok, context):
    """Stop the check and identify the inconsistent record."""
    if not ok:
        raise ValueError("Inconsistent output " + str(context))


def same(text, value, context):
    """Compare a CSV value with the calculated number, allowing for rounding and blank cells."""
    require(
        text == ""
        if value is None
        else bool(text) and math.isclose(float(text), float(value), rel_tol=1e-10, abs_tol=1e-11),
        context,
    )


def read(path):
    """Read a CSV table as rows keyed by column name."""
    with path.open(newline="", encoding="utf8") as f:
        return list(csv.DictReader(f))


def audit(source, out):
    """Verify file checksums, recount the practices and check the reported changes and growth."""
    report = json.loads((out / "run.json").read_text())
    require(
        report["input_sha256"] == hashlib.sha256((source / "SHA256SUMS").read_bytes()).hexdigest(),
        "input identity",
    )
    for f in (source, out):
        for line in (f / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split("  ", 1)
            path = (f / name).resolve()
            require(f.resolve() in path.parents, name)
            sha = hashlib.sha256()
            with path.open("rb") as data:
                # Hash a small block at a time so large files stay out of memory.
                for chunk in iter(lambda: data.read(262144), b""):
                    sha.update(chunk)
            require(sha.hexdigest() == digest, name)
    data = {name: read(out / (name + ".csv")) for name in report["rows"]}
    for k, rows in data.items():
        require(len(rows) == report["rows"][k], k)
    apps = json.loads((source / "targets.json").read_text())
    counts = {(r["repository"], r["point"]): r for r in data["counts"]}
    n = len(apps)
    require(len(counts) == len(data["counts"]) == 3 * n, "snapshot count")
    keys = ("alt", "naming", "aria", "keyboard", "landmarks", "focus", "sr_only")
    # Rebuild the counts from individual records before checking the summary tables.
    for app in apps:
        repo = app["repository"]
        path = source / "raw" / (repo.lower().replace("/", "--") + ".jsonl")
        records = defaultdict(Counter)
        with path.open(encoding="utf8") as stream:
            for line in stream:
                r = json.loads(line)
                p = r["point"]
                x = records[p]
                if "coverage" in r:
                    x.update(tracked_files=r["trackedFiles"], frontend_files=r["frontendFiles"])
                    require(counts[repo, p]["sha"] == r["sha"], repo)
                elif "lines" in r:
                    x["processed_lines"] += r["lines"]
                    words = Counter(d["name"] for d in r["declarations"])
                    x.update(
                        aria=sum(v for k, v in words.items() if k.startswith("aria-")),
                        alt=words["alt"],
                        sr_only=words["sr-only"],
                        keyboard=words["keydown"] + words["keyup"] + words["keypress"],
                        naming=words["for"] + words["aria-label"] + words["aria-labelledby"],
                        focus=len(r["focus"]),
                        reduced_motion=len(r["motion"]),
                        landmarks=sum(
                            s["kind"] == "html"
                            and s["tag"].lower() in ("header", "footer", "main", "nav", "aside")
                            for s in r["sites"]
                        ),
                    )
        require(len(records) == 3, repo)
        for p, x in records.items():
            for k in (
                *keys,
                "reduced_motion",
                "processed_lines",
                "tracked_files",
                "frontend_files",
            ):
                same(counts[repo, p][k], x[k], (repo, p, k))
    # The counts by technique must add up to the count for that practice.
    for r in data["techniques"]:
        total = sum(
            int(r[k])
            for k in (
                "native",
                "component",
                "script",
                "object",
                "injected",
                "foreign",
                "stylesheet",
            )
        )
        same(counts[r["repository"], r["point"]][r["practice"]], total, r["practice"])

    # Recalculate each value from its two counts, keeping excluded observations blank.
    values = {}
    for name, scale in (("density", 1000), ("coverage", 100)):
        for r in data[name]:
            k = r["repository"], r["point"], r["practice"]
            require(k not in values, k)
            num, den = int(r["numerator"]), int(r["denominator"])
            if name == "density":
                same(counts[k[:2]]["processed_lines"], den, k)
                same(counts[k[:2]][k[2]], num, k)
            else:
                require(0 <= num <= den, k)
            values[k] = None if r["exclusion"] else Fraction(num * scale, den)
            same(r["value"], values[k], k)
    require(len(values) == n * 3 * (len(keys) + 4), "metric count")
    require(all("focus_styles" not in row for row in data["counts"]), "retired style metric")
    for name in (
        "techniques",
        "density",
        "pairs",
        "comparisons",
        "tests",
        "annualized",
        "annual_summary",
    ):
        require(set(r["practice"] for r in data[name]) == set(keys), name)
    groups = defaultdict(list)
    annual = {}
    # Use the actual time between commits to check the annual rates.
    for r in data["pairs"] + data["coverage_pairs"]:
        repo, a, b, k = (r[i] for i in ("repository", "start", "end", "practice"))
        x, y = [values[repo, p, k] for p in (a, b)]
        delta = None if x is None or y is None else y - x
        dates = [
            datetime.fromisoformat(counts[repo, p]["committed"].replace("Z", "+00:00"))
            for p in (a, b)
        ]
        elapsed = int((dates[1] - dates[0]).total_seconds())
        rate = None if delta is None else delta * 31556952 / elapsed
        require((repo, a, b, k) not in annual, (repo, a, b, k))
        annual[repo, a, b, k] = rate
        same(r["initial"], x, k)
        same(r["final"], y, k)
        same(r["difference"], delta, k)
        same(r["annualized"], rate, k)
        if delta is not None:
            groups[a, b, k].append(delta)
    require(len(annual) == len(values), "paired rows")
    for r in data["annualized"]:
        repo, k = r["repository"], r["practice"]
        x, y = annual[repo, "before", "middle", k], annual[repo, "middle", "current", k]
        diff = None if x is None or y is None else y - x
        same(r["later_minus_earlier"], diff, k)
    for r in data["growth"]:
        k = r["measure"]
        x, y = [int(counts[r["repository"], r[p]][k]) for p in ("start", "end")]
        same(r["initial"], x, k)
        same(r["final"], y, k)
        same(r["difference"], None if r["exclusion"] else y - x, k)
        same(r["growth_percent"], None if r["exclusion"] or not x else (y - x) * 100 / x, k)
    for r in data["comparisons"] + data["coverage_comparisons"]:
        if r["subset"] != "paired":
            continue
        k = r["start"], r["end"], r["practice"]
        v = groups[k]
        same(r["delta_n"], len(v), k)
        same(r["up"], sum(x > 0 for x in v), k)
        same(r["same"], v.count(0), k)
        same(r["down"], sum(x < 0 for x in v), k)
        same(r["delta_median"], median(v) if v else None, k)
    # Expect one test for each practice and each of the three date pairs.
    intervals = (("before", "middle"), ("middle", "current"), ("before", "current"))
    expected = Counter((a, b, k) for a, b in intervals for k in keys)
    require(
        Counter((r["start"], r["end"], r["practice"]) for r in data["tests"]) == expected,
        "test family",
    )
    require(len(data["annual_summary"]) == len(keys), "annual test family")
    print(
        f"Verified {n} projects, {len(counts)} snapshots, {len(values)} paired rows, "
        f"{len(data['growth'])} growth rows."
    )


if __name__ == "__main__":
    audit(Path(sys.argv[1]), Path(sys.argv[2]))
