"""Look for possible keyboard handlers that the scanner missed and list their source lines."""

import re
from collections import Counter, defaultdict

from validation.evidence import POINTS
from validation.growth import git_contents

# Look for shorthand bindings, event names in strings and bindings for a specific key.
pattern = re.compile(rb"""(?ix)
   \.\s*(?:on|one|bind|live|delegate|addEventListener)\s*\(\s*['"\x60]key(?:down|up|press)\b
  |\.\s*key(?:down|up|press)\s*\(\s*(?!\s*\))
  |(?<![\w$])onkey(?:down|up|press)(?:capture)?\s*[:=]
  |(?:@|v-on:|\()key(?:down|up|press)(?:[.][\w-]+)*\)?\s*=
  |\[\s*['"]onkey(?:down|up|press)['"]\s*\]\s*=
""")


def inspect(study, repo):
    """List lines where a text search found a possible handler that the scanner missed."""
    files = defaultdict(list)
    found = Counter()
    for r in study.records(repo):
        if r.get("status") != "parsed" or r["path"].lower().endswith((".css", ".scss")):
            continue
        lines = {
            d["line"] for d in r["declarations"] if d["name"] in ("keydown", "keyup", "keypress")
        }
        files[r["blob"]].append((r["point"], r["path"], lines))
    for oid, b in git_contents(study, repo, files):
        if b"key" not in b.lower():
            continue
        numbers = set()
        for i, line in enumerate(b.split(b"\n"), 1):
            if b"key" not in line.lower():
                continue
            if not pattern.search(line) or line.lstrip().startswith((b"//", b"*", b"<!--", b"/*")):
                continue
            numbers.add(i)
        for point, path, matched in files[oid]:
            found[point] += len(numbers)
            for no in sorted(numbers - matched):
                yield dict(
                    repository=repo,
                    point=point,
                    path=path,
                    line=no,
                    blob=oid,
                    evidence="candidate",
                    hits=1,
                )
    for p in POINTS:
        yield dict(
            repository=repo,
            point=p,
            path="",
            line="",
            blob="",
            evidence="search_hits",
            hits=found[p],
        )


def run(study, comparisons):
    """Search projects that qualify for all three keyboard comparisons at every date."""
    cohort = (
        comparisons.eligible(POINTS, "historical")
        & comparisons.eligible(POINTS, "coverage")
        & comparisons.eligible(POINTS, "keyboard")
    )
    table = [x for s in sorted(cohort) for x in inspect(study, s)]
    study.save("keyboard_search", table)
