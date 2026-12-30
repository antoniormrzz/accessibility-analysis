"""Read saved results and local Git files, then choose repeatable examples for review."""

import csv
import hashlib
import json
import os
import re
import subprocess
from urllib.parse import quote

POINTS = dict(before="baseline", middle="middle", current="tip")
INTERVALS = [("before", "middle"), ("middle", "current"), ("before", "current")]


def slug(repo):
    """Check the repository name and convert it to the name used in the cache."""
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
        raise ValueError(repo)
    return repo.lower().replace("/", "--")


class Study:
    """Keep the paths, selected repositories and sampling seed for one validation run together."""

    def __init__(self, inputs, cache, output):
        """Open the saved project list and choose four repositories for detailed checks."""
        self.inputs = inputs
        self.cache = cache
        self.collection = output / "collection"
        self.analysis = output / "analysis"
        self.output = output / "validation"
        self.seed = (inputs / "seed.txt").read_text().strip()
        items = json.loads((self.collection / "targets.json").read_text())
        self.targets = {r["repository"]: r for r in items}
        # Sort by the seeded key so the order in targets.json cannot affect the sample.
        self.sample = sorted(self.targets, key=lambda r: self.rank("repo", r))[:4]

    def rank(self, kind, value):
        """Use the seed and the type of check to give each candidate a repeatable sort key."""
        return hashlib.sha256((self.seed + "|" + kind + "|" + value).encode()).digest()

    def read(self, name, folder=None):
        """Read a CSV table from the analysis directory or the specified folder."""
        with ((folder or self.analysis) / (name + ".csv")).open(newline="", encoding="utf8") as f:
            return list(csv.DictReader(f))

    def save(self, name, rows):
        """Write a new validation table and refuse to overwrite a previous one."""
        with (self.output / (name + ".csv")).open("x", newline="", encoding="utf8") as dest:
            writer = csv.DictWriter(dest, rows[0].keys(), lineterminator="\n")
            writer.writeheader()
            writer.writerows(rows)

    def git(self, repo, *args, data=None):
        """Run a Git command in the local repository with automatic downloads turned off."""
        return subprocess.check_output(
            [
                "git",
                "--no-lazy-fetch",
                "--no-replace-objects",
                "--literal-pathspecs",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                *args,
            ],
            cwd=self.cache / (slug(repo) + ".git"),
            input=data,
            stderr=subprocess.PIPE,
            env={
                "PATH": os.environ["PATH"],
                "GIT_ALLOW_PROTOCOL": "",
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": "/dev/null",
                "GIT_NO_LAZY_FETCH": "1",
                "GIT_OPTIONAL_LOCKS": "0",
            },
        )

    def revision(self, repo, pt):
        """Look up the selected commit ID for this date and check its format."""
        sha = self.targets[repo][POINTS[pt]]
        if not re.fullmatch(r"[a-f0-9]{40}", sha):
            raise ValueError(sha)
        return sha

    def records(self, repo):
        """Yield one raw scan record at a time for this repository."""
        with (self.collection / "raw" / (slug(repo) + ".jsonl")).open("rb") as f:
            for line in f:
                yield json.loads(line)


def choose(study):
    """Choose one example per check, verify the file against Git and save a link to its line."""
    # Keep these examples separate from the four repositories used for detailed checks.
    seen = set(study.sample)
    picks = []
    # The scanner still saves CSS focus selectors for review. The analysis leaves them out.
    cells = study.read("raw_recount", study.output)
    tech = {
        (r["repository"], r["point"]): r
        for r in study.read("techniques")
        if r["practice"] == "aria"
    }
    for kind in ("alt", "keyboard", "script_aria", "focus_styles"):

        def eligible(r):
            """Require a matching detection in a repository that has not already been chosen."""
            if r["repository"] in seen:
                return False
            if kind == "script_aria":
                return int(tech[r["repository"], r["point"]]["script"]) > 0
            return int(r[kind]) > 0

        pool = [r for r in cells if eligible(r)]
        # Choose a repository and date first so files with many matches do not dominate the draw.
        cell = min(pool, key=lambda r: study.rank(kind, r["repository"] + "|" + r["point"]))
        repo, point = cell["repository"], cell["point"]
        seen.add(repo)
        possible = []
        for row in study.records(repo):
            if row["point"] != point or "path" not in row:
                continue
            for hit in row.get("focusSelectors" if kind == "focus_styles" else "declarations", []):
                name = hit.get("name", "")
                if (
                    kind == "alt"
                    and name != "alt"
                    or kind == "keyboard"
                    and name not in ("keydown", "keyup", "keypress")
                    or kind == "script_aria"
                    and not (name.startswith("aria-") and hit["via"] == "script")
                ):
                    continue
                possible.append(
                    (
                        row["path"],
                        row["blob"],
                        hit["line"],
                        hit.get("column", 0),
                        name or hit.get("selector", ""),
                        hit.get("via", "stylesheet"),
                    )
                )
        # Use a separate draw to choose a single source location within that version.
        path, blob, no, col, what, via = min(
            possible, key=lambda item: study.rank(kind + "-site", json.dumps(item))
        )
        sha = study.revision(repo, point)
        raw = study.git(repo, "show", sha + ":" + path)
        if hashlib.sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest() != blob:
            raise ValueError("Git bytes do not match")
        picks.append(
            dict(
                check=kind,
                repository=repo,
                point=point,
                pool=len(pool),
                sites=len(possible),
                detected=what,
                via=via,
                line=no,
                column=col,
                blob=blob,
                source=f"https://github.com/{repo}/blob/{sha}/{quote(path)}#L{no}",
            )
        )
    study.save("draws", picks)
