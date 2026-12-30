"""Test the analysis with small examples that need no downloads or study data."""

import csv
import hashlib
import json
import subprocess
import tempfile
import unittest
from fractions import Fraction
from itertools import product
from pathlib import Path

from analysis.analyze import analyze
from analysis.paired import describe, holm, sign_test, signed_rank
from analysis.practices import DENSITIES, MOTION, Evidence
from analysis.reader import POINTS
from analysis.report import summaries
from validation.contrasts import Comparisons
from validation.evidence import POINTS as REVIEW_DATES
from validation.recount import template_check

ROOT = Path(__file__).resolve().parents[1]
DATES = dict(
    before="2020-12-18T00:00:00Z", middle="2024-10-30T00:00:00Z", current="2026-10-30T00:00:00Z"
)
SHAS = dict(zip(POINTS, ["a" * 40, "b" * 40, "c" * 40]))


def file(count=0, lines=100, via="native", path="ui.tsx", name="aria-label"):
    """Make a scan record with a chosen line count and number of property declarations."""
    return dict(
        path=path,
        lines=lines,
        styleSource=path.endswith(("css", "scss")),
        sites=[],
        operations=[],
        motion=[],
        focus=[],
        issues=[],
        status="parsed",
        focusSelectors=[],
        declarations=[
            dict(line=1, column=i + 1, name=name, via=via, spelling=name) for i in range(count)
        ],
    )


def observation(point, *files):
    """Combine the sample files into a single snapshot with a known commit date."""
    raw = Evidence()
    for row in files:
        raw.add(row)
    raw.finish(
        dict(
            trackedFiles=len(files),
            frontendFiles=len(files),
            committed=DATES[point],
            traceUtc="2025-01-01T00:00:00Z",
            sha=SHAS[point],
        )
    )
    return raw


def series(a, b, c):
    """Build a three-date history from one sample file per date."""
    return {k: observation(k, row) for k, row in zip(POINTS, [a, b, c])}


def pick(rows, **keys):
    """Find the only row matching all the requested columns and fail if the match is ambiguous."""
    matches = [r for r in rows if all(r[k] == v for k, v in keys.items())]
    if len(matches) != 1:
        raise ValueError(keys)
    return matches[0]


class Analysis(unittest.TestCase):
    """Check the analysis tables against examples with known counts and changes."""

    def test_technology_change_and_growth(self):
        """Check that doubling declarations and lines together leaves density unchanged."""
        project = series(
            file(1, 100, "script", "app.js"),
            file(2, 200, "native", "index.html"),
            file(4, 400, "component", "view.vue"),
        )
        t = summaries({"demo": project})
        for r in t["pairs"]:
            if r["practice"] == "aria":
                self.assertEqual(r["initial"], 10)
                self.assertEqual(r["final"], 10)
                self.assertEqual(r["difference"], 0)
                self.assertEqual(r["exclusion"], "")
        self.assertEqual(
            pick(t["growth"], start="middle", measure="processed_lines")["growth_percent"], 100
        )
        self.assertFalse(any("dom" in r["practice"] for r in t["density"]))

    def test_growth_and_annualization(self):
        """Check rates over unequal time spans and a tenfold increase in code size."""
        t = summaries({"demo": series(file(), file(100, 10000), file(150, 12000))})
        row = pick(t["pairs"], practice="aria", start="middle")
        self.assertEqual(row["difference"], Fraction(5, 2))
        self.assertAlmostEqual(float(row["annualized"]), 2.5 * 365.2425 / 730)
        u = summaries({"demo": series(file(), file(50, 10000), file(55, 100000))})
        self.assertEqual(
            pick(u["pairs"], start="middle", practice="aria")["difference"], Fraction(-89, 20)
        )
        self.assertEqual(
            pick(u["growth"], start="middle", measure="processed_lines")["growth_percent"], 900
        )

    def test_overlapping_practices_no_grand_total(self):
        """Check that aria-label counts toward both naming and ARIA."""
        row = file(3)
        row["declarations"][1]["name"] = "aria-expanded"
        row["declarations"][2]["name"] = "aria-controls"
        s = observation("middle", row)
        self.assertEqual(s.count["aria"], 3)
        self.assertEqual(s.count["naming"], 1)
        self.assertEqual(s.measure("aria")[2], 30)
        self.assertIsNone(s.measure("image_coverage")[2])
        self.assertEqual(s.measure("alt")[2], 0)

    def test_zero_and_incomplete_observations(self):
        """Keep real zeros and exclude only the measures affected by a parsing error."""
        series1 = series(file(), file(), file(2))
        bad = file(2)
        bad.update(status="partial", issues=["script-syntax:5"])
        series1["before"] = observation("before", bad)
        t = summaries({"example": series1})
        self.assertEqual(pick(t["pairs"], start="middle", practice="aria")["difference"], 20)
        x = pick(t["pairs"], start="before", end="middle", practice="aria")
        self.assertIsNone(x["difference"])
        self.assertIn("script-syntax", x["exclusion"])
        self.assertEqual(pick(t["annual_summary"], practice="aria")["difference_n"], 0)
        self.assertIsNone(observation("current", file(lines=0)).measure("aria")[2])
        style = file(path="a.css")
        s = observation("current", style, file(1), dict(path="extra.less", status="unsupported"))
        self.assertEqual(s.measure("aria")[2], 5)
        self.assertIsNone(s.measure(MOTION)[2])

    def test_inline_styles_with_no_matching_rule_are_observed_zero(self):
        """Distinguish a page with no styles from a page with styles but no reduced-motion rule."""
        source = file(path="page.html")
        self.assertIsNone(observation("middle", source).measure(MOTION)[2])
        source["styleSource"] = True
        self.assertEqual(observation("middle", source).measure(MOTION)[2], 0)

    def test_focus_selectors_do_not_affect_any_analysis_table(self):
        """Check that adding a CSS focus selector leaves every analysis table unchanged."""
        js = dict(file(), focus=[{"line": 1}])
        css = file(path="a.css")
        styled = dict(css, focusSelectors=[{"selector": ".a:focus", "line": 1}])

        def report(style):
            """Generate all the tables for the same script with the supplied stylesheet."""
            return summaries({"example": {p: observation(p, js, style) for p in POINTS}})

        t = report(styled)
        self.assertEqual(t, report(css))
        self.assertEqual(len(t["annual_summary"]), 7)
        self.assertEqual(len(t["tests"]), 21)
        self.assertTrue(all(r["focus"] == 1 and "focus_styles" not in r for r in t["counts"]))
        self.assertTrue(
            all(r.get("practice") != "focus_styles" for rows in t.values() for r in rows)
        )
        with self.assertRaisesRegex(ValueError, "Unknown practice"):
            observation("middle", js, styled).measure("focus_styles")
        self.assertEqual(pick(t["growth"], start="middle", measure="style_lines")["difference"], 0)

    def test_motion_is_descriptive_only(self):
        """Keep reduced-motion counts out of annual rates and statistical tests."""
        x = file(path="a.scss")
        y = dict(x, motion=[{"line": 1}] * 3)
        tables = summaries({"demo": series(x, x, y)})
        self.assertEqual(pick(tables["motion_pairs"], start="middle")["end_only"], 1)
        self.assertEqual(len(tables["tests"]), 21)
        self.assertFalse(
            any(r["practice"] == MOTION for r in tables["tests"] + tables["annualized"])
        )
        self.assertFalse(any("annualized" in r for r in tables["motion_changes"]))

    def test_reject_missing_or_duplicate_evidence(self):
        """Reject a repeated declaration and a file missing its list of declarations."""
        row = file(1)
        row["declarations"] *= 2
        with self.assertRaisesRegex(ValueError, "Invalid declaration"):
            observation("current", row)
        del row["declarations"]
        with self.assertRaisesRegex(ValueError, "Missing declarations"):
            observation("current", row)

    def test_detect_analyze_write_and_replay(self):
        """Scan sample code, compare two runs and check that altered input fails verification."""
        # The detector reads these examples as text. It never runs them.
        fixture = {
            "x.tsx": """<main><Button ariaLabel={s} aria-controls="a" onKeyDown={key}/>
          <img alt=""/><label htmlFor="id"/><input id="id"/>
          <X inputProps={{"aria-label":n}} className="sr-only"/></main>;
          el.setAttribute("aria-label",msg); el.focus(); el.addEventListener("keyup",fn);""",
            "a.css": ".a:focus-visible{} @media (prefers-reduced-motion: reduce){}",
        }
        script = """import {detect} from './src/detector.ts'
        import {readFileSync} from 'node:fs'
        for(const [path,text] of Object.entries(JSON.parse(readFileSync(0,'utf8'))))
           console.log(JSON.stringify({path,...detect(path,text)}))"""
        found = subprocess.check_output(
            ["node", "--input-type=module", "-e", script],
            cwd=ROOT,
            input=json.dumps(fixture),
            text=True,
        )
        files = [json.loads(line) for line in found.splitlines()]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "collection"
            (root / "raw").mkdir(parents=True)
            repo = "fixture/app"
            trace = "2025-01-01T00:00:00Z"
            target = dict(
                repository=repo,
                baseline=SHAS["before"],
                middle=SHAS["middle"],
                tip=SHAS["current"],
                adoption=trace,
            )
            (root / "targets.json").write_text(json.dumps([target]))
            index = []
            with (root / "raw/fixture--app.jsonl").open("w") as f:
                for point in POINTS:
                    for i, row in enumerate(files):
                        self.assertEqual(row["issues"], [])
                        f.write(
                            json.dumps(
                                dict(
                                    **row,
                                    point=point,
                                    sha=SHAS[point],
                                    status="parsed",
                                    blob=str(i) * 40,
                                )
                            )
                            + "\n"
                        )
                    meta = dict(
                        repository=repo,
                        point=point,
                        sha=SHAS[point],
                        committed=DATES[point],
                        traceUtc=trace,
                        trackedFiles=2,
                        frontendFiles=2,
                        unsupportedFiles=0,
                    )
                    f.write(json.dumps(dict(meta, coverage={"parsed": 2})) + "\n")
                    index.append(dict(meta, parsed=2, parsedLines=5))
            with (root / "raw/coverage.csv").open("w") as f:
                w = csv.DictWriter(f, index[0].keys())
                w.writeheader()
                w.writerows(index)
            (root / "SHA256SUMS").write_text(
                "".join(
                    hashlib.sha256(x.read_bytes()).hexdigest()
                    + "  "
                    + str(x.relative_to(root))
                    + "\n"
                    for x in root.rglob("*")
                    if x.is_file()
                )
            )
            dest = Path(tmp) / "results"
            analyze(root, dest, 1)
            with (dest / "density.csv").open() as f:
                rows = [r for r in csv.DictReader(f) if r["point"] == "middle"]
            self.assertEqual([int(r["numerator"]) for r in rows], [1, 4, 4, 2, 1, 1, 1])
            self.assertEqual([int(r["denominator"]) for r in rows], [5] * len(DENSITIES))
            analyze(root, Path(tmp) / "replay", 1)
            self.assertEqual(
                (dest / "SHA256SUMS").read_bytes(), (Path(tmp) / "replay/SHA256SUMS").read_bytes()
            )
            with self.assertRaisesRegex(ValueError, "fresh"):
                analyze(root, dest, 1)
            with (root / "raw/fixture--app.jsonl").open("a") as f:
                f.write("\n")
            with self.assertRaises(ValueError):
                analyze(root, Path(tmp) / "corrupt", 1)
            self.assertFalse((Path(tmp) / "corrupt").exists())


class Statistics(unittest.TestCase):
    """Check statistical calculations against small examples with known answers."""

    def test_exact_p_and_quantiles(self):
        """Check exact probabilities, quartiles and the smallest sample with a median interval."""
        self.assertEqual(sign_test(6, 0), 1 / 32)
        self.assertEqual(sign_test(3, 1), 0.625)
        self.assertIsNone(sign_test(0, 0))
        self.assertIsNone(signed_rank([0, 0]))
        self.assertEqual(signed_rank([1, 2, 3, 4]), 1 / 8)
        self.assertEqual(describe([1, 2, 3, 4])["q1"], 1.75)
        self.assertIsNone(describe(range(5))["ci_low"])
        self.assertEqual(describe(range(6))["ci_high"], 5)
        self.assertEqual(describe(range(10))["ci_low"], 1)

    def test_tied_ranks_against_brute_force(self):
        """Compare tied ranks with all possible assignments of positive and negative signs."""
        ranks = [1.5, 1.5, 3, 4.5, 4.5]
        totals = [sum(a * b for a, b in zip(signs, ranks)) for signs in product([-1, 1], repeat=5)]
        for signs in product([-1, 1], repeat=5):
            observed = abs(sum(a * b for a, b in zip(signs, ranks)))
            p = sum(abs(total) >= observed for total in totals) / 32
            deltas = [a * b for a, b in zip(signs, (1, 1, 2, 3, 3))]
            self.assertEqual(signed_rank(deltas + [0]), p)

    def test_holm_monotone_with_missing(self):
        """Check that missing tests still count and adjusted p-values stay in order."""
        rows = [dict(p=p) for p in (0.011, 0.01, 0.18, None)]
        holm(rows, "p")
        self.assertEqual([r["p_holm"] for r in rows], [0.04, 0.04, 0.36, None])


class NativeCoverage(unittest.TestCase):
    """Check which HTML tags belong in the coverage percentages."""

    @staticmethod
    def measure(sites, practice):
        """Turn a list of HTML tags into a sample page and calculate the requested measure."""
        item = file(path="page.html")
        item["sites"] = [
            dict(tag=tag, attrs=attrs, kind="html", spread=spread) for tag, attrs, spread in sites
        ]
        return observation("current", item).measure(practice)

    def test_duplicate_ids_prevent_label_matching(self):
        """Check that a second input with the same ID prevents a unique label match."""
        sites = [("label", {"for": "a"}, False), ("input", {"id": "a"}, False)]
        self.assertEqual(self.measure(sites, "label_coverage").value, 100)
        sites.append(("input", {"id": "a"}, False))
        self.assertEqual(self.measure(sites, "label_coverage").value, 0)

    def test_empty_alt_is_explicit_and_spread_is_unknown(self):
        """Count empty alt text and skip images with spread props when measuring coverage."""
        sites = [("img", {"alt": ""}, False), ("img", {}, False), ("img", {}, True)]
        measure = self.measure(sites, "image_coverage")
        self.assertEqual((measure.numerator, measure.denominator, measure.value), (1, 2, 50))

    def test_only_non_native_click_targets_enter_keyboard_coverage(self):
        """Check that buttons and links with an href stay out of the custom click target count."""
        sites = [
            ("button", {"click": None}, False),
            ("a", {"href": "/", "click": None}, False),
            ("div", {"click": None}, False),
            ("span", {"click": None, "keydown": None}, False),
        ]
        measure = self.measure(sites, "keyboard_coverage")
        self.assertEqual((measure.numerator, measure.denominator, measure.value), (1, 2, 50))


class Sensitivity(unittest.TestCase):
    """Check the extra keyboard comparison that requires the same template types across dates."""

    def test_stable_template_rule_applies_only_to_matching_dates(self):
        """Compare a stable project, one that changed templates and one missing a date."""

        class Example:
            """Stand in for a study with three projects and no files on disk."""

            targets = ("fixed", "moved", "incomplete")
            output = collection = None

            def read(self, name, folder=None):
                """Supply just the density rows needed to test which projects qualify."""
                if name == "density":
                    return [
                        dict(repository=repo, point=pt, practice="keyboard", exclusion="")
                        for repo in self.targets
                        for pt in REVIEW_DATES
                    ]
                return []

        templates = {
            "fixed": dict(before={"jsx"}, middle={"jsx"}, current={"jsx"}),
            "moved": dict(before={"vue"}, middle={"jsx"}, current={"jsx"}),
            "incomplete": dict(before={"jsx"}, middle={"jsx"}),
        }
        comparison = Comparisons(Example(), templates)
        self.assertEqual(comparison.eligible(REVIEW_DATES, "historical"), {"fixed"})
        self.assertEqual(
            comparison.eligible(("middle", "current"), "historical"), {"fixed", "moved"}
        )
        self.assertEqual(comparison.eligible(REVIEW_DATES, "keyboard"), set(templates))

    def test_markup_gaps_are_separate_from_stylesheet_gaps(self):
        """Check that an unreadable template can hide key handlers while a stylesheet cannot."""
        families = set()
        self.assertTrue(template_check(file(path="App.tsx"), families))
        self.assertEqual(families, {"jsx"})
        self.assertTrue(template_check({"path": "style.less", "status": "unsupported"}, families))
        self.assertFalse(template_check({"path": "view.mdx", "status": "unsupported"}, families))
