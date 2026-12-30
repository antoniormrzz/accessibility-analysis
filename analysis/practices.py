"""Count accessibility features where they are written and calculate measures for one commit."""

from collections import Counter, defaultdict
from fractions import Fraction
from typing import NamedTuple, Optional

from analysis.markup import markup

LANDMARKS = set("main nav aside header footer".split())
SCRIPT = set("js ts jsx tsx mjs cjs mts cts".split())
STYLE = {"css", "scss"}
GROWTH = """tracked_files frontend_files processed_lines native_elements
interactive_elements all_images all_controls images form_controls click_targets script_lines style_lines""".split()


def check(condition, message):
    """Stop with the supplied explanation if an input check fails."""
    if not condition:
        raise ValueError(message)


DENSITIES = ("alt", "naming", "aria", "keyboard", "landmarks", "focus", "sr_only")
MOTION = "reduced_motion"
CHANNELS = ("native", "component", "object", "script", "injected", "foreign", "stylesheet")
# For each percentage, the first count is the part and the second is the total.
COVERAGE = {
    "image_coverage": ("alt_explicit", "images"),
    "label_coverage": ("labelled", "form_controls"),
    "keyboard_coverage": ("key_pairs", "click_targets"),
    "aria_tag_coverage": ("aria_elements", "measurable_elements"),
}
SIZE = tuple(GROWTH) + ("components",)


class Measurement(NamedTuple):
    """Keep the original counts and explain why a value was left out of a comparison."""

    numerator: int
    denominator: Optional[int]
    value: Optional[Fraction]
    exclusion: str


class Evidence:
    """Collect counts and parsing problems across all files at one commit."""

    def __init__(self):
        """Start with empty counts and no known gaps in the code or styles."""
        self.size = Counter()
        self.status = Counter()
        self.lines = 0
        self.count = Counter()
        self.channels = defaultdict(Counter)
        self.properties = Counter()
        self.limits = defaultdict(set)
        self.has_code = False
        self.has_styles = False

    def finish(self, summary):
        """Add the commit details and file totals after reading the last file."""
        self.meta = summary
        self.size.update(
            tracked_files=summary["trackedFiles"],
            frontend_files=summary["frontendFiles"],
            processed_lines=self.lines,
        )

    def record(self, metric, via, amount=1):
        """Count a practice overall and by where it appears, such as HTML or JavaScript."""
        self.count[metric] += amount
        self.channels[metric][via] += amount

    def add(self, row):
        """Add the counts from one file and flag any gaps that affect a comparison."""
        path = row["path"]
        ext = path.rsplit(".", 1)[-1].lower()
        css = ext in {"css", "scss", "sass", "styl", "less"}
        status = row["status"]
        self.status[status] += 1
        if status in {"excluded", "generated-or-long-line", "library-header"}:
            return
        if status not in {"parsed", "partial"}:
            # A missing template can hide styles too. Missing CSS affects styles alone.
            self.limits["styles" if css else "code"].add(status + "." + ext)
            if not css and ext not in SCRIPT:
                self.limits["styles"].add(status + "." + ext)
            return
        self.lines += row["lines"]
        if ext in SCRIPT:
            self.size["script_lines"] += row["lines"]
        if ext in STYLE:
            self.size["style_lines"] += row["lines"]
        markup(self.size, row["sites"])
        self.has_code |= not css and row["lines"] > 0
        check(type(row.get("styleSource")) is bool, "Missing style source flag in " + path)
        self.has_styles |= row["styleSource"]
        for issue in row["issues"]:
            category = issue.split(":")[0]
            if (
                css
                or category == "style-syntax"
                or issue
                in {"unsupported-block:stylus", "unsupported-block:less", "unsupported-block:sass"}
            ):
                self.limits["styles"].add(category)
            else:
                self.limits["code"].add(category)
                if category in {"vue-syntax", "external-block", "parse-failed"}:
                    self.limits["styles"].add(category)

        self.count_declarations(row)
        for site in row["sites"]:
            if site["kind"] == "html" and site["tag"].lower() in LANDMARKS:
                via = "injected" if site.get("origin") else "native"
                self.record("landmarks", via)
        self.record("focus", "script", len(row["focus"]))
        self.record(MOTION, "stylesheet", len(row["motion"]))

    def count_declarations(self, row):
        """Reject duplicate properties at the same position and count each practice."""
        path = row["path"]
        # An aria-label counts toward both naming and ARIA. Keep these totals separate.
        seen = set()
        check(isinstance(row.get("declarations"), list), "Missing declarations in " + path)
        for d in row["declarations"]:
            name, via = d["name"], d["via"]
            identity = (d["line"], d["column"], name)
            check(
                identity not in seen
                and 1 <= d["line"] <= row["lines"]
                and d["column"] >= 1
                and via in CHANNELS[:-1]
                and d["spelling"],
                "Invalid declaration in " + path,
            )
            seen.add(identity)
            self.properties[name, via] += 1
            if name.startswith("aria-"):
                self.record("aria", via)
                if name in {"aria-label", "aria-labelledby"}:
                    self.record("naming", via)
            elif name == "for":
                self.record("naming", via)
            elif name == "alt":
                self.record("alt", via)
            elif name in {"keyup", "keydown", "keypress"}:
                self.record("keyboard", via)
            elif name == "sr-only":
                self.record("sr_only", via)
            # Keep role in the property list without counting it as an aria-* attribute.
            elif name != "role":
                raise ValueError("Unknown declaration " + name)

    def measure(self, metric):
        """Calculate the measure and explain any gap that prevents comparison."""
        if metric not in DENSITIES and metric not in COVERAGE and metric != MOTION:
            raise ValueError("Unknown practice " + metric)
        style = metric == MOTION
        issues = self.limits["styles" if style else "code"].copy()
        if not (self.has_styles if style else self.has_code):
            issues.add("no_source")
        if metric == MOTION:
            n, d = self.count[metric], None
            value = Fraction(n)
        else:
            # Coverage is a percentage. Density is the count per 1,000 processed lines.
            if metric in COVERAGE:
                numerator, denominator = COVERAGE[metric]
                n, d, unit = self.size[numerator], self.size[denominator], 100
            else:
                n, d, unit = self.count[metric], self.lines, 1000
            if not d:
                issues.add("zero_denominator")
            value = Fraction(n * unit, d) if d else None
        # Keep a measured zero. Leave the value blank if files are missing or the divisor is zero.
        return Measurement(n, d, None if issues else value, "|".join(sorted(issues)))
