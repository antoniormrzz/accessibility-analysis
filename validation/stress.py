"""Check whether shortcut syntax or the choice of repositories changes the keyboard findings."""

import re
from collections import Counter, defaultdict

from validation.contrasts import A, B, C
from validation.evidence import POINTS
from validation.growth import git_contents


def signature(study, repo):
    """Find lines in shortcut files with a possible key combination and no recorded handler."""
    # Treat a combo and a key handler on the same line as a possible match for review.
    data = defaultdict(list)
    for r in study.records(repo):
        path = r.get("path", "")
        if (
            re.search("hotkey|shortcut|keybind", path, re.I)
            and r.get("status") == "parsed"
            and path.lower().endswith(("js", "ts", "jsx", "tsx", "vue"))
        ):
            data[r["blob"]].append(r)
    for oid, source in git_contents(study, repo, data):
        lines = source.decode().split("\n")
        for r in data[oid]:
            hits = {
                v["line"]
                for v in r["declarations"]
                if v["name"] in ("keyup", "keydown", "keypress")
            }
            for i, line in enumerate(lines, 1):
                if i in hits or line.lstrip().startswith(("//", "/*", "*")):
                    continue
                if re.search(r"\bcombo\s*:", line) and re.search(
                    r"\bonKey(?:Down|Up|Press)\s*:", line
                ):
                    yield dict(
                        repository=repo, point=r["point"], path=r["path"], sha=r["sha"], line=i
                    )


def run(study, comparisons):
    """Repeat the comparisons by group and check where the keyboard measures disagree."""
    rows = comparisons.rows
    broad = comparisons.eligible(POINTS, "keyboard")
    narrow = comparisons.eligible(POINTS, "coverage")
    stable = comparisons.eligible(POINTS, "historical")
    common = broad & narrow & stable
    late = comparisons.eligible((B, C), "keyboard")
    hints = [r for repo in sorted(late) for r in signature(study, repo)]
    study.save("shortcut_leads", hints)
    combo = Counter((r["repository"], r["point"]) for r in hints)
    miss = Counter(
        (r["repository"], r["point"])
        for r in study.read("keyboard_search", study.output)
        if r["path"]
    )
    samples = []
    for label, pool in [
        ("both_revised", narrow & broad),
        ("both_versions", common),
        ("density", broad),
    ]:
        for mode, extra in [
            ("baseline", Counter()),
            ("add_shortcut_leads", combo),
            ("add_all_keyword_leads", miss),
        ]:
            if mode == "add_all_keyword_leads" and pool != common:
                continue
            prior = {k: rows[k]["keyboard"] for k in extra}
            try:
                for k, n in extra.items():
                    rows[k]["keyboard"] += n
                for period in ("later", "speed"):
                    samples.append(
                        comparisons.describe("keyboard", pool, period, label + "_" + mode)
                    )
            finally:
                for k, v in prior.items():
                    rows[k]["keyboard"] = v
    # Repeat the check using only projects with explicit attribution records.
    selection = {
        r["repository"]: r["basis"]
        for r in study.read("selection", study.inputs)
        if r["study"] == "included"
    }
    subset = {s for s in broad if selection[s] in ("attribution", "PR commit attribution")}
    for label, pop in [
        ("attributed_trace", subset),
        (
            "exclude_outlier_paths",
            {s for s in broad if not any(rows[s, p]["flagged_lines"] for p in POINTS)},
        ),
    ]:
        for k in ("aria", "naming", "keyboard"):
            samples.append(comparisons.describe(k, pop, "speed", label))
    study.save("stress_tests", samples)
    # A faster rate can mean a slower decline. Count actual increases separately.
    profiles = []
    for label, group in [("common", common), ("new_common", narrow & broad), ("broad", broad)]:
        for k in (
            ["keyboard", "coverage"]
            if label != "broad"
            else ["aria", "naming", "keyboard", "for_only", "other_aria"]
        ):
            profiles.append(
                dict(
                    cohort=label,
                    measure=k,
                    n=len(group),
                    earlier_positive=sum(comparisons.diff(s, k, A, B) > 0 for s in group),
                    later_positive=sum(comparisons.diff(s, k, B, C) > 0 for s in group),
                    faster=sum(comparisons.slope(s, k) > 0 for s in group),
                    positive_later_and_faster=sum(
                        comparisons.slope(s, k) > 0 and comparisons.diff(s, k, B, C) > 0
                        for s in group
                    ),
                    positive_both_and_faster=sum(
                        comparisons.slope(s, k) > 0 and comparisons.diff(s, k, A, B) > 0
                        for s in group
                    ),
                )
            )
    study.save("direction_details", profiles)
    compare = []
    for label, group in [
        ("all_pairs", comparisons.eligible((B, C), "coverage") & late),
        ("common", common),
        ("new_common", narrow & broad),
    ]:
        up = [s for s in group if comparisons.diff(s, "coverage", B, C) > 0]
        compare.append(
            dict(
                cohort=label,
                n=len(group),
                coverage_up=len(up),
                coverage_up_density_down=sum(comparisons.diff(s, "keyboard", B, C) < 0 for s in up),
                coverage_up_no_more_coupled=sum(
                    rows[s, C]["coupled"] <= rows[s, B]["coupled"] for s in up
                ),
            )
        )
    study.save("disagreement", compare)
