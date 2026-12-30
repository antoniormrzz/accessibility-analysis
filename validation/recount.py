"""Rebuild the counts from individual scan records and flag large files for review."""

import re
from collections import Counter, defaultdict

from validation.evidence import POINTS

KEYS = {"keydown", "keyup", "keypress"}
NATIVE = set(
    "input button select textarea summary details iframe embed label option optgroup".split()
)
# Flag these paths so we can repeat the comparison without them. The name alone is inconclusive.
SUSPECT = re.compile(r"(^|/)(dictionaries|external|api/api)/|\.dic\.[tj]s$", re.I)


def template_check(row, families):
    """Record the template types and check for gaps that could hide keyboard handlers."""
    ext = row["path"].rsplit(".", 1)[-1].lower()
    status = row["status"]
    if status in {"excluded", "library-header", "generated-or-long-line"}:
        return True
    # A missing stylesheet cannot hide a key handler in the markup.
    if ext in {"css", "scss", "sass", "styl", "less"}:
        return True
    if status not in {"parsed", "partial"}:
        return False
    script = ext in {"js", "ts", "jsx", "tsx", "mjs", "cjs", "mts", "cts"}
    if ext in {"jsx", "tsx"}:
        families.add("jsx")
    elif script:
        if any(site["kind"] == "html" and not site.get("origin") for site in row["sites"]):
            families.add("inline")
    else:
        families.add("html" if ext == "htm" else ext)
    for issue in row["issues"]:
        kind = issue.split(":")[0]
        if kind == "style-syntax" or issue in {
            "unsupported-block:stylus",
            "unsupported-block:less",
            "unsupported-block:sass",
        }:
            continue
        if kind != "script-syntax" or script:
            return False
    return True


def recount(study, repo):
    """Recount one repository by date and track which versions can support the template check."""
    cases = defaultdict(Counter)
    troubled = []
    families = {point: set() for point in POINTS}
    incomplete = set()
    for row in study.records(repo):
        if "path" in row and not template_check(row, families[row["point"]]):
            incomplete.add(row["point"])
        if "lines" not in row:
            continue
        pt = row["point"]
        a = cases[pt]
        path = row["path"]
        suspicious = bool(SUSPECT.search(path))
        a["processed_lines"] += row["lines"]
        if suspicious:
            a["flagged_lines"] += row["lines"]
        if row["status"] == "partial":
            a["partial_lines"] += row["lines"]
        if row["lines"] >= 10000:
            troubled.append(dict(repository=repo, point=pt, path=path, lines=row["lines"]))
        # Count click targets and matching key handlers directly from the tag attributes.
        for s in row["sites"]:
            if s.get("origin") or s["kind"] not in ("html", "component"):
                continue
            a["interface_tags"] += 1
            attrs = s["attrs"]
            if s["kind"] != "html" or s["spread"]:
                continue
            tag = s["tag"].lower()
            a["native_tags"] += 1
            if tag in NATIVE or "click" not in attrs:
                continue
            if tag in ("audio", "video") and "controls" in attrs:
                continue
            if tag in ("a", "area") and "href" in attrs:
                continue
            a["targets"] += 1
            if KEYS.intersection(attrs):
                a["coupled"] += 1
        names = Counter(x["name"] for x in row["declarations"])
        local = dict(
            keyboard=sum(names[k] for k in KEYS),
            alt=names["alt"],
            aria=sum(v for k, v in names.items() if k.startswith("aria-")),
            naming=names["aria-label"] + names["aria-labelledby"] + names["for"],
            landmarks=sum(
                t["kind"] == "html"
                and t["tag"].lower() in ("main", "aside", "nav", "header", "footer")
                for t in row["sites"]
            ),
            focus=len(row["focus"]),
            focus_styles=len(row["focusSelectors"]),
            sr_only=names["sr-only"],
            motion=len(row["motion"]),
        )
        a.update(local)
        a["for_only"] += names["for"]
        a["shared_names"] += names["aria-label"] + names["aria-labelledby"]
        a["aria_hidden"] += names["aria-hidden"]
        a["other_aria"] += local["aria"] - names["aria-label"] - names["aria-labelledby"]
        a["native_key"] += sum(
            e["name"] in KEYS and e["via"] == "native" for e in row["declarations"]
        )
        if suspicious:
            a["flagged_keyboard"] += local["keyboard"]
            a["flagged_aria"] += local["aria"]
            a["flagged_naming"] += local["naming"]
    templates = {pt: families[pt] for pt in POINTS if pt not in incomplete and cases[pt]["targets"]}
    return cases, troubled, templates


def run(study):
    """Save counts and large file paths, then return template types for usable dates."""
    templates = {}
    rows = []
    big = []
    # Write zero for every count with no matches so it is distinct from a missing value.
    fields = (
        "processed_lines flagged_lines partial_lines interface_tags native_tags targets coupled "
        "keyboard alt aria naming landmarks focus focus_styles sr_only motion for_only "
        "shared_names aria_hidden other_aria native_key flagged_keyboard flagged_aria flagged_naming"
    ).split()
    for repo in study.targets:
        series, large, templates[repo] = recount(study, repo)
        big.extend(large)
        for pt in POINTS:
            counter = series[pt]
            rows.append(dict(repository=repo, point=pt, **{k: counter[k] for k in fields}))
    study.save("raw_recount", rows)
    if big:
        study.save("large_files", big)
    print(len(rows), "snapshots,", len(big), "file observations >= 10000 lines")

    return templates
