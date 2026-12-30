"""Check changes and sign tests, then compare alternative ways to measure keyboard support."""

import math
from datetime import datetime
from fractions import Fraction
from statistics import median

from validation.evidence import INTERVALS, POINTS


def stamp(text):
    """Parse the commit timestamp so two dates can be subtracted."""
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def probability(pos, neg):
    """Calculate the two-sided sign test assuming increases and decreases are equally likely."""
    n = pos + neg
    if n:
        # Include equally extreme outcomes in both directions.
        return sum(math.comb(n, k) for k in range(n + 1) if abs(2 * k - n) >= abs(pos - neg)) / 2**n


def adjust(values):
    """Recalculate the Holm adjustment for each available p-value."""
    # Missing tests still count toward the number of comparisons we planned.
    result = {}
    for k, p in values.items():
        if p is None:
            continue
        candidates = [q for q in values.values() if q is not None and q <= p]
        result[k] = min(
            1, max(q * sum(x is None or x >= q for x in values.values()) for q in candidates)
        )
    return result


def close(value, other, where):
    """Check a reported number within rounding tolerance, expecting a blank for a missing result."""
    if value is None:
        if other != "":
            raise ValueError(where)
    elif not math.isclose(float(other), float(value), rel_tol=1e-9, abs_tol=1e-10):
        raise ValueError((where, value, other))


A, B, C = POINTS


class Comparisons:
    """Compare the counts from validation with the saved tables for the same commits."""

    def __init__(self, study, templates):
        """Index the fresh counts, commit dates and saved measurements by repository and date."""
        self.study = study
        self.templates = templates
        self.rows = {
            (r["repository"], r["point"]): {
                k: int(v) for k, v in r.items() if k not in ("repository", "point")
            }
            for r in study.read("raw_recount", study.output)
        }
        self.dates = {
            (r["repository"], r["point"]): stamp(r["committed"])
            for r in study.read("sizes", study.collection)
        }
        self.density = {
            (r["repository"], r["point"], r["practice"]): r for r in study.read("density")
        }
        self.coverage = {
            (r["repository"], r["point"]): r
            for r in study.read("coverage")
            if r["practice"] == "keyboard_coverage"
        }
        self.practices = sorted({key[-1] for key in self.density})

    def eligible(self, points, what):
        """Find the repositories with usable data at every requested date for this comparison."""
        # Only this extra keyboard check requires the same template types at each date.
        if what == "historical":
            points = tuple(points)
            return {
                repo
                for repo, families in self.templates.items()
                if families.get(points[0])
                and all(families.get(p) == families[points[0]] for p in points)
            }

        def available(repo, pt):
            """Check whether this measurement was excluded for one repository and date."""
            if what == "coverage":
                return not self.coverage[repo, pt]["exclusion"]
            return not self.density[repo, pt, what]["exclusion"]

        return {repo for repo in self.study.targets if all(available(repo, p) for p in points)}

    def rate(self, repo, pt, kind):
        """Calculate one value from the counts, using the denominator for the requested measure."""
        r = self.rows[repo, pt]
        den = r["processed_lines"]
        if kind in ("historical", "coverage"):
            return Fraction(100 * r["coupled"], r["targets"])
        if kind == "pairs_per_line":
            return Fraction(1000 * r["coupled"], den)
        if kind == "per_tag":
            return Fraction(1000 * r["keyboard"], r["interface_tags"])
        if kind == "no_hidden":
            return Fraction(1000 * (r["aria"] - r["aria_hidden"]), den)
        if kind.startswith("trim_"):
            return Fraction(
                1000 * (r[kind[5:]] - r["flagged_" + kind[5:]]), den - r["flagged_lines"]
            )
        return Fraction(1000 * r[kind], den)

    def diff(self, repo, kind, a, b):
        """Subtract the earlier value from the later one for a single repository."""
        return self.rate(repo, b, kind) - self.rate(repo, a, kind)

    def slope(self, repo, kind):
        """Subtract the earlier annual rate of change from the later rate."""

        def per_second(a, b):
            """Divide the change by the exact time between commits in seconds."""
            return self.diff(repo, kind, a, b) / int(
                (self.dates[repo, b] - self.dates[repo, a]).total_seconds()
            )

        return (per_second(B, C) - per_second(A, B)) * 31556952

    def describe(self, kind, pop, period, label):
        """Summarize the direction and median change for one set of repositories."""
        times = {"early": (A, B), "later": (B, C), "entire": (A, C)}
        results = [
            self.slope(s, kind) if period == "speed" else self.diff(s, kind, *times[period])
            for s in sorted(pop)
        ]
        up = sum(x > 0 for x in results)
        down = sum(x < 0 for x in results)
        return dict(
            sample=label,
            measure=kind,
            period=period,
            n=len(pop),
            up=up,
            flat=results.count(0),
            down=down,
            median=float(median(results)) if results else None,
            sign_p=probability(up, down),
        )

    def check_counts(self):
        """Check the counts, denominators and values for all densities and keyboard coverage."""
        expected = {"alt", "naming", "aria", "keyboard", "landmarks", "focus", "sr_only"}
        assert len(self.rows) == 3 * len(self.study.targets) and set(self.practices) == expected
        for (repo, p), r in self.rows.items():
            for k in self.practices:
                z = self.density[repo, p, k]
                assert (r[k], r["processed_lines"]) == (int(z["numerator"]), int(z["denominator"]))
                close(None if z["exclusion"] else self.rate(repo, p, k), z["value"], (repo, p, k))
            z = self.coverage[repo, p]
            assert (r["coupled"], r["targets"]) == (int(z["numerator"]), int(z["denominator"]))
            close(None if z["exclusion"] else self.rate(repo, p, "coverage"), z["value"], (repo, p))
        print("All density numerators/denominators and keyboard pairs match.")

    def check_tests(self):
        """Verify the sign tests and Holm adjustments for date pairs and changes in annual rates."""
        annual = self.study.read("annual_summary")
        prob = {
            k: self.describe(k, self.eligible(POINTS, k), "speed", "matched")["sign_p"]
            for k in self.practices
        }
        corrected = adjust(prob)
        for r in annual:
            k = r["practice"]
            x = self.describe(k, self.eligible(POINTS, k), "speed", "matched")
            assert (x["up"], x["down"], x["flat"]) == tuple(
                int(r[f]) for f in ("up", "down", "same")
            )
            close(x["median"], r["difference_median"], k)
            close(prob[k], r["exploratory_sign_p"], k)
            close(corrected.get(k), r["exploratory_sign_p_holm"], k)
        tests = self.study.read("tests")
        periods = {(A, B): "early", (B, C): "later", (A, C): "entire"}
        pvals = {
            (k, a, b): self.describe(k, self.eligible([a, b], k), periods[a, b], "paired")["sign_p"]
            for k in self.practices
            for a, b in INTERVALS
        }
        adjusted = adjust(pvals)
        for r in tests:
            key = r["practice"], r["start"], r["end"]
            close(pvals[key], r["sign_p"], key)
            close(adjusted.get(key), r["sign_p_holm"], key)
        assert len(tests) == 3 * len(self.practices) and len(annual) == len(self.practices)
        print(f"{len(tests)} paired and {len(annual)} annualized sign tests and adjustments agree.")

    def sensitivity(self):
        """Repeat the comparisons with different groups and counting rules."""
        results = []
        for label, points in [("pair", (B, C)), ("panel", tuple(POINTS))]:
            stable = self.eligible(points, "historical")
            cover = self.eligible(points, "coverage")
            wide = self.eligible(points, "keyboard")
            # Use the same projects to compare the three ways of counting key handlers.
            common = stable & cover & wide

            def add(name, pop, kinds):
                """Add the requested measures for each period covered by this group of projects."""
                for k in kinds:
                    for period in ["later"] if label == "pair" else ["early", "later", "speed"]:
                        results.append(self.describe(k, pop, period, label + "_" + name))

            add("reported", stable, ["historical"])
            add("reported", cover, ["coverage"])
            add("reported", wide, ["keyboard", "trim_keyboard", "per_tag"])
            add(
                "common",
                common,
                ["historical", "coverage", "pairs_per_line", "native_key", "keyboard", "per_tag"],
            )
            add(
                "new_common",
                cover & wide,
                ["coverage", "pairs_per_line", "native_key", "keyboard", "per_tag"],
            )
            add(
                "new_ten",
                {s for s in cover & wide if min(self.rows[s, p]["targets"] for p in points) >= 10},
                ["coverage", "keyboard"],
            )
            add(
                "ten",
                {s for s in common if min(self.rows[s, p]["targets"] for p in points) >= 10},
                ["coverage", "keyboard"],
            )
            add(
                "other_checks",
                self.eligible(points, "aria") & self.eligible(points, "naming"),
                [
                    "aria",
                    "no_hidden",
                    "other_aria",
                    "trim_aria",
                    "naming",
                    "for_only",
                    "trim_naming",
                ],
            )
            if label == "panel":
                matched = []
                for s in sorted(wide | cover | stable):
                    meta = dict(
                        repository=s,
                        original=int(s in stable),
                        coverage=int(s in cover),
                        density=int(s in wide),
                    )
                    for p in POINTS:
                        for k in ["coupled", "targets", "keyboard", "processed_lines"]:
                            meta[p + "_" + k] = self.rows[s, p][k]
                    for k, pop in [("historical", stable), ("coverage", cover), ("keyboard", wide)]:
                        meta[k + "_slope_change"] = float(self.slope(s, k)) if s in pop else None
                    matched.append(meta)
                self.study.save("keyboard_panel", matched)
        self.study.save("sensitivity", results)
