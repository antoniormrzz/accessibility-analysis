"""Build tables of repository size, accessibility practices and changes between the three dates."""

from collections import defaultdict
from fractions import Fraction

from analysis.paired import describe, holm, sign_test, signed_rank
from analysis.practices import CHANNELS, COVERAGE, DENSITIES, MOTION, SIZE
from analysis.reader import POINTS, timestamp

PAIRS = (("middle", "current"), ("before", "middle"), ("before", "current"))
YEAR_SECONDS = 31556952  # 365.2425 days


def prefix(key, values):
    """Add a prefix to each column name so several summaries can share one row."""
    return {key + "_" + k: v for k, v in values.items()}


def direction(changes):
    """Count increases, ties and decreases across repositories."""
    return dict(
        up=sum(x > 0 for x in changes), same=changes.count(0), down=sum(x < 0 for x in changes)
    )


def interval(left, right):
    """Return the number of seconds between two commits."""
    return int(
        (timestamp(right.meta["committed"]) - timestamp(left.meta["committed"])).total_seconds()
    )


MEASURES = (*DENSITIES, MOTION, *COVERAGE)


def reasons(*observations):
    """List each reason for excluding a comparison once, in alphabetical order."""
    issues = set()
    for observation in observations:
        if observation.exclusion:
            issues.update(observation.exclusion.split("|"))
    return "|".join(sorted(issues))


def record_snapshots(repo, series, tables, levels):
    """Save each date's raw counts and collect the values that can be compared."""
    for point, snapshot in series.items():
        base = dict(
            repository=repo,
            point=point,
            sha=snapshot.meta["sha"],
            committed=snapshot.meta["committed"],
            trace=snapshot.meta["traceUtc"],
        )
        counts = snapshot.status
        tables["counts"].append(
            dict(
                **base,
                **{k: snapshot.size[k] for k in SIZE},
                **{k: snapshot.count[k] for k in (*DENSITIES, MOTION)},
                parsed=counts["parsed"],
                partial=counts["partial"],
                skipped=snapshot.size["frontend_files"] - counts["parsed"] - counts["partial"],
            )
        )
        for (name, via), n in sorted(snapshot.properties.items()):
            tables["properties"].append(dict(**base, name=name, technique=via, occurrences=n))
        for metric in MEASURES:
            n, d, value, gap = snapshot.measure(metric)
            if metric == MOTION:
                tables["motion"].append(
                    dict(**base, queries=n, detected=int(n > 0), coverage_warning=gap)
                )
                continue
            if metric in DENSITIES:
                tables["techniques"].append(
                    dict(
                        **base,
                        practice=metric,
                        **{v: snapshot.channels[metric][v] for v in CHANNELS},
                    )
                )
            key = "density" if metric in DENSITIES else "coverage"
            tables[key].append(
                dict(
                    **base,
                    practice=metric,
                    numerator=n,
                    denominator=d,
                    unit="per_1000_frontend_lines" if key == "density" else "percent",
                    value=value,
                    exclusion=gap,
                )
            )
            if value is not None:
                levels[point, metric].append(value)


def record_growth(repo, series, tables, sizes):
    """Calculate the size change for each pair of dates within one repository."""
    for start, end in PAIRS:
        a, b = series[start], series[end]
        seconds = interval(a, b)
        base = dict(repository=repo, start=start, end=end, days=Fraction(seconds, 86400))
        limited = any(s.status["parsed"] < s.size["frontend_files"] for s in (a, b))
        for k in SIZE:
            left, right = a.size[k], b.size[k]
            # Only file and line totals can be compared when relevant source is missing.
            if k in ("tracked_files", "frontend_files", "processed_lines"):
                error = ""
            else:
                domain = MOTION if k == "style_lines" else "aria"
                error = reasons(a.measure(domain), b.measure(domain))
            pct = Fraction(100 * (right - left), left) if left and not error else None
            row = dict(
                **base,
                measure=k,
                initial=left,
                final=right,
                difference=None if error else right - left,
                growth_percent=pct,
                zero_baseline=int(not left),
                incomplete_files=int(limited),
                exclusion=error,
            )
            tables["growth"].append(row)
            sizes[start, end, k].append(row)


def record_changes(repo, series, tables, groups, slopes):
    """Calculate changes between dates and compare the earlier and later annual rates."""
    for metric in MEASURES:
        observations = {point: snapshot.measure(metric) for point, snapshot in series.items()}
        panel = reasons(*observations.values())
        rates = {}
        for start, end in PAIRS:
            left, right = observations[start], observations[end]
            elapsed = interval(series[start], series[end])
            gap = reasons(left, right)
            change = None if gap else right.value - left.value
            row = dict(
                repository=repo,
                start=start,
                end=end,
                practice=metric,
                days=Fraction(elapsed, 86400),
                initial=left.value,
                final=right.value,
                difference=change,
                exclusion=gap,
            )
            if metric == MOTION:
                # A site may have no motion to reduce. Report only the change in count.
                tables["motion_changes"].append(row)
            else:
                density = metric in DENSITIES
                rate = None if gap else change * YEAR_SECONDS / elapsed
                rates[start, end] = rate
                row.update(
                    unit="per_1000_frontend_lines" if density else "percentage_points",
                    annualized=rate,
                    panel_exclusion=panel,
                    below_ten=None
                    if density
                    else int(min(left.denominator, right.denominator) < 10),
                )
                tables["pairs" if density else "coverage_pairs"].append(row)
            groups[start, end, metric].append(row)

        if metric not in DENSITIES:
            continue
        # A valid pair is enough for one rate. Comparing both rates takes all three dates.
        first = last = None
        if not panel:
            first = rates["before", "middle"]
            last = rates["middle", "current"]
            slopes[metric].append((first, last))
        tables["annualized"].append(
            dict(
                repository=repo,
                practice=metric,
                earlier=first,
                later=last,
                later_minus_earlier=None if panel else last - first,
                exclusion=panel,
            )
        )


def summarize_levels(data, tables, levels):
    """Summarize each practice by date and report reduced-motion queries separately."""
    for point in POINTS:
        for metric in (*DENSITIES, *COVERAGE):
            tables["levels"].append(
                dict(
                    point=point,
                    practice=metric,
                    unit="percent" if metric in COVERAGE else "per_1000_frontend_lines",
                    **describe(levels[point, metric]),
                )
            )
        source = [s[point] for s in data.values()]
        tables["motion_totals"].append(
            dict(
                point=point,
                repositories=len(source),
                observed_queries=sum(s.count[MOTION] for s in source),
                with_detection=sum(s.count[MOTION] > 0 for s in source),
                incomplete_or_no_source=sum(bool(s.measure(MOTION).exclusion) for s in source),
            )
        )


def summarize_growth(tables, sizes):
    """Summarize size changes, skipping percentage growth when the starting size was zero."""
    for (start, end, k), rows in sizes.items():
        usable = [r for r in rows if not r["exclusion"]]
        pct = [r for r in usable if r["growth_percent"] is not None]
        tables["growth_summary"].append(
            dict(
                start=start,
                end=end,
                measure=k,
                excluded=len(rows) - len(usable),
                zero_baselines=len(usable) - len(pct),
                **prefix("delta", describe([r["difference"] for r in usable])),
                **prefix("percent", describe([r["growth_percent"] for r in pct])),
                **prefix(
                    "fully_parsed_percent",
                    describe([r["growth_percent"] for r in pct if not r["incomplete_files"]]),
                ),
            )
        )


def summarize_pairs(tables, groups, project_count):
    """Summarize each pair of dates and run statistical tests on changes in density."""
    for (start, end, metric), rows in groups.items():
        eligible = [r for r in rows if not r["exclusion"]]
        base = dict(start=start, end=end, practice=metric)
        if metric == MOTION:
            tables["motion_pairs"].append(
                dict(
                    **base,
                    comparable=len(eligible),
                    excluded=project_count - len(eligible),
                    start_total=sum(r["initial"] for r in eligible) if eligible else None,
                    end_total=sum(r["final"] for r in eligible) if eligible else None,
                    both=sum(r["initial"] > 0 and r["final"] > 0 for r in eligible),
                    start_only=sum(r["initial"] > 0 and not r["final"] for r in eligible),
                    end_only=sum(not r["initial"] and r["final"] > 0 for r in eligible),
                    neither=sum(not r["initial"] and not r["final"] for r in eligible),
                )
            )
            continue
        subsets = {
            "paired": eligible,
            "all_three": [r for r in eligible if not r["panel_exclusion"]],
        }
        if metric in COVERAGE:
            subsets["minimum_ten"] = [r for r in eligible if not r["below_ten"]]
        for label, subset in subsets.items():
            changes = [r["difference"] for r in subset]
            counts = direction(changes)
            key = "coverage_comparisons" if metric in COVERAGE else "comparisons"
            tables[key].append(
                dict(
                    **base,
                    subset=label,
                    excluded=len(rows) - len(subset),
                    **counts,
                    unit=rows[0]["unit"],
                    **prefix("initial", describe([r["initial"] for r in subset])),
                    **prefix("final", describe([r["final"] for r in subset])),
                    **prefix("delta", describe(changes)),
                    **prefix("annual", describe([r["annualized"] for r in subset])),
                )
            )
            if label == "paired" and metric in DENSITIES:
                tables["tests"].append(
                    dict(
                        **base,
                        n=len(subset),
                        nonzero=counts["up"] + counts["down"],
                        sign_p=sign_test(counts["up"], counts["down"]),
                        signed_rank_p=signed_rank(changes),
                    )
                )


def summarize_slopes(tables, slopes):
    """Summarize how much the annual rate changed between the two periods."""
    for metric in DENSITIES:
        values = slopes[metric]
        # A positive difference can also mean a slower decline.
        changes = [b - a for a, b in values]
        signs = direction(changes)
        tables["annual_summary"].append(
            dict(
                practice=metric,
                **signs,
                **prefix("earlier", describe([a for a, b in values])),
                **prefix("later", describe([b for a, b in values])),
                **prefix("difference", describe(changes)),
                exploratory_sign_p=sign_test(signs["up"], signs["down"]),
            )
        )


def summaries(data):
    """Build the per-project tables first, then summarize them across projects."""
    tables = defaultdict(list)
    levels = defaultdict(list)
    sizes = defaultdict(list)
    groups = defaultdict(list)
    slopes = defaultdict(list)
    for repo, series in data.items():
        record_snapshots(repo, series, tables, levels)
        record_growth(repo, series, tables, sizes)
        record_changes(repo, series, tables, groups, slopes)

    summarize_levels(data, tables, levels)
    summarize_growth(tables, sizes)
    summarize_pairs(tables, groups, len(data))
    summarize_slopes(tables, slopes)

    # Adjust the tests for changes between dates separately from the tests for annual rates.
    for key in ("sign_p", "signed_rank_p"):
        holm(tables["tests"], key)
    holm(tables["annual_summary"], "exploratory_sign_p")
    return tables
