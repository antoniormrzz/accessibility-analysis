"""Check median confidence intervals against the individual values in the exported tables."""

from functools import lru_cache
from math import comb


@lru_cache(None)
def limits(n):
    """Find the closest pair of ranks that gives at least 95% coverage for the median."""
    # For independent observations from the same continuous distribution, each has a 50%
    # chance of falling below the median. Sum the binomial probabilities between the bounds.
    for i in reversed(range(n // 2)):
        mass = sum(comb(n, k) for k in range(i + 1, n - i))
        if 20 * mass >= 19 * 2**n:
            return i, mass / 2**n
    return None, None


def audit(study):
    """Rebuild the groups used in each table and check their reported intervals."""
    result = []

    def check(group, r, metric, values):
        """Check the sample size and both endpoints against the sorted values for this group."""
        data = sorted(float(x) for x in values if x != "")
        prefix = metric + "_" if metric else ""
        n = len(data)
        assert n == int(r[prefix + "n"]), (group, r, metric, n)
        low, high = [r[prefix + "ci_" + side] for side in ("low", "high")]
        i, mass = limits(n)
        record = dict(
            table=group,
            practice=r.get("practice", r.get("measure")),
            start=r.get("start", r.get("point")),
            end=r.get("end"),
            subset=r.get("subset"),
            metric=metric,
            n=n,
            saved_low=low,
            saved_high=high,
            correct_low=None,
            correct_high=None,
            iid_coverage=mass,
            changed=False,
            zero_removed=False,
        )
        if i is None:
            assert low == high == ""
        else:
            lo, hi = data[i], data[-1 - i]
            assert low and high
            before = float(low), float(high)
            assert before == (lo, hi), (group, r, lo, hi)
            record.update(
                correct_low=lo,
                correct_high=hi,
                changed=before != (lo, hi),
                zero_removed=before[0] <= 0 <= before[1] and not lo <= 0 <= hi,
            )
        result.append(record)

    for group, detail in [("comparisons", "pairs"), ("coverage_comparisons", "coverage_pairs")]:
        base = study.read(detail)
        for r in study.read(group):
            cohort = [
                q
                for q in base
                if all(q[k] == r[k] for k in ("start", "end", "practice"))
                and not q["exclusion"]
                and not (r["subset"] == "all_three" and q["panel_exclusion"])
                and not (r["subset"] == "minimum_ten" and q["below_ten"] == "1")
            ]
            for label, col in [
                ("initial", "initial"),
                ("final", "final"),
                ("delta", "difference"),
                ("annual", "annualized"),
            ]:
                check(group, r, label, [q[col] for q in cohort])
    base = study.read("coverage") + study.read("density")
    for r in study.read("levels"):
        check(
            "levels",
            r,
            "",
            [
                q["value"]
                for q in base
                if not q["exclusion"]
                and q["point"] == r["point"]
                and q["practice"] == r["practice"]
            ],
        )
    base = study.read("annualized")
    for r in study.read("annual_summary"):
        for label, col in [
            ("earlier", "earlier"),
            ("later", "later"),
            ("difference", "later_minus_earlier"),
        ]:
            check(
                "annual_summary",
                r,
                label,
                [q[col] for q in base if q["practice"] == r["practice"] and not q["exclusion"]],
            )
    base = study.read("growth")
    for r in study.read("growth_summary"):
        cohort = [
            q
            for q in base
            if all(q[k] == r[k] for k in ("start", "end", "measure")) and not q["exclusion"]
        ]
        check("growth_summary", r, "delta", [q["difference"] for q in cohort])
        check("growth_summary", r, "percent", [q["growth_percent"] for q in cohort])
        check(
            "growth_summary",
            r,
            "fully_parsed_percent",
            [q["growth_percent"] for q in cohort if q["incomplete_files"] == "0"],
        )
    study.save("interval_checks", result)
    if any(row["changed"] for row in result):
        raise ValueError("Confidence intervals disagree")
    print(len(result), "confidence intervals checked.")
