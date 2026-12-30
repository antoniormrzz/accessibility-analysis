"""Read scan records one line at a time and check them against the selected commits and totals."""

import csv
import hashlib
import json
import re
from datetime import datetime, timedelta

from analysis.practices import Evidence, check

POINTS = ("before", "middle", "current")
COMMITS = dict(zip(POINTS, ("baseline", "middle", "tip")))
STATES = set(
    """parsed partial excluded unsupported generated-or-long-line
library-header lfs-pointer oversize binary-or-encoding""".split()
)


def timestamp(value):
    """Parse a UTC timestamp and reject nonzero offsets or fractions of a second."""
    date = datetime.fromisoformat(value.replace("Z", "+00:00"))
    check(date.utcoffset() == timedelta(0) and date.microsecond == 0, "Expected UTC seconds")
    return date


def load_collection(folder, expected):
    """Check the list of projects and load the three versions of each one."""
    manifest = (folder / "SHA256SUMS").read_bytes()
    hashes = {}
    for line in manifest.decode().splitlines():
        digest, path = line.split("  ", 1)
        check(path not in hashes and re.fullmatch("[a-f0-9]{64}", digest), "Bad manifest")
        hashes[path] = digest

    def verified(name):
        """Yield the file one line at a time and check its checksum after the last line."""
        digest = hashlib.sha256()
        with (folder / name).open("rb") as source:
            for line in source:
                digest.update(line)
                yield line
        check(digest.hexdigest() == hashes.get(name), "Checksum mismatch " + name)

    apps = json.loads(b"".join(verified("targets.json")))
    check(len(apps) == expected > 0, "Unexpected repository count")
    coverage = list(csv.DictReader(line.decode() for line in verified("raw/coverage.csv")))
    index = {(x["repository"], x["point"]): x for x in coverage}
    check(len(index) == len(coverage) == 3 * expected, "Wrong or duplicate coverage rows")

    names = {}
    for app in apps:
        repo = app["repository"]
        check(re.fullmatch(r"[\w.-]+/[\w.-]+", repo), "Invalid repository")
        check(
            all(re.fullmatch("[a-f0-9]{40}", app[k]) for k in COMMITS.values()), "Invalid commit ID"
        )
        name = repo.lower().replace("/", "--") + ".jsonl"
        check(name not in names, "Duplicate repository " + repo)
        names[name] = app
    check(
        set(names) == {f.name for f in (folder / "raw").glob("*.jsonl")},
        "Raw repository files do not match the targets",
    )
    result = {}
    for name, app in names.items():
        repo = app["repository"]
        try:
            result[repo] = read_repo(app, verified("raw/" + name), index)
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise ValueError(f"{repo}: {error}") from error
    return result, hashlib.sha256(manifest).hexdigest()


def read_repo(app, lines, index):
    """Read one project in date order and verify each version before starting the next."""
    repo = app["repository"]
    result = {}
    point = POINTS[0]
    seen = set()
    snap = Evidence()
    for number, raw in enumerate(lines, 1):
        row = json.loads(raw)
        check(
            point is not None and row["point"] == point and row["sha"] == app[COMMITS[point]],
            f"Wrong snapshot at row {number}",
        )
        if "coverage" not in row:
            path = row["path"]
            check(
                path
                and path not in seen
                and row["status"] in STATES
                and re.fullmatch("[0-9a-f]{40}", row["blob"]),
                f"Invalid or duplicate path {path}",
            )
            seen.add(path)
            if row["status"] in ("partial", "parsed"):
                check(
                    type(row["lines"]) is int
                    and row["lines"] >= 0
                    and all(
                        isinstance(row[k], list)
                        for k in (
                            "sites",
                            "issues",
                            "focus",
                            "motion",
                            "focusSelectors",
                            "operations",
                        )
                    )
                    and bool(row["issues"]) == (row["status"] == "partial"),
                    "Malformed " + path,
                )
                for s in row["sites"]:
                    check(
                        s["kind"] in {"html", "component", "foreign"}
                        and isinstance(s["tag"], str)
                        and s["tag"]
                        and type(s["spread"]) is bool
                        and isinstance(s["attrs"], dict)
                        and all(v is None or isinstance(v, str) for v in s["attrs"].values())
                        and s.get("origin") in {None, "injected"},
                        "Invalid tag in " + path,
                    )
            snap.add(row)
            continue

        # Each version ends with a summary that must agree with the separate coverage table.
        ref = index[repo, point]
        counts = row["coverage"]
        check(
            row["repository"] == repo and set(counts) <= STATES | {"outside", "other"},
            "Wrong summary",
        )
        check(
            all(snap.status[k] == counts.get(k, 0) == int(ref.get(k, 0)) for k in STATES),
            "File counts disagree with coverage",
        )
        check(
            all(type(value) is int and value >= 0 for value in counts.values())
            and all(counts.get(k, 0) == int(ref.get(k, 0)) for k in ("outside", "other"))
            and sum(counts.values()) == row["trackedFiles"]
            and len(seen) - snap.status["excluded"] == row["frontendFiles"]
            and snap.status["unsupported"] == row["unsupportedFiles"]
            and snap.lines == int(ref["parsedLines"]),
            "Snapshot totals disagree",
        )
        for key in ("sha", "committed", "traceUtc", "trackedFiles", "frontendFiles"):
            check(str(row[key]) == ref[key], "Index mismatch " + key)
        check(timestamp(row["traceUtc"]) == timestamp(app["adoption"]), "Wrong trace")
        snap.finish(row)
        c = snap.size
        check(
            c["images"] == c["alt_explicit"] + c["alt_absent"]
            and c["alt_explicit"] == c["alt_empty"] + c["alt_text"] + c["alt_bound"]
            and c["native_elements"] == c["measurable_elements"] + c["spread_sites"]
            and c["label_bound"] <= c["labelled"] <= c["form_controls"] <= c["all_controls"]
            and c["key_pairs"] <= c["click_targets"]
            and c["script_lines"] + c["style_lines"] <= snap.lines,
            "Inconsistent counts at " + point,
        )
        result[point] = snap
        seen = set()
        snap = Evidence()
        point = POINTS[len(result)] if len(result) < 3 else None

    check(point is None, "Incomplete snapshot")
    first, middle, last = [timestamp(result[k].meta["committed"]) for k in POINTS]
    trace = timestamp(app["adoption"])
    check(
        len({app[k] for k in COMMITS.values()}) == 3
        and first.year == 2020
        and last.year == 2026
        and first < middle < trace < last
        and timedelta(days=60) <= trace - middle <= timedelta(days=90),
        "Invalid dates",
    )
    return result
