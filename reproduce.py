"""Replay the study from reviewed inputs and cached Git objects, without network access."""

import argparse
import hashlib
import shutil
import subprocess
from pathlib import Path

from analysis.analyze import analyze
from validation.validate import validate

ROOT = Path(__file__).resolve().parent


def node(script, *args, capture=None):
    """Run one Node.js script, optionally save its output and stop if it fails."""
    print("Running", script, flush=True)
    command = ["node", script, *args]
    if capture:
        with capture.open("xb") as stream:
            subprocess.run(command, cwd=ROOT, stdout=stream, check=True)
    else:
        subprocess.run(command, cwd=ROOT, check=True)


def manifest(base, paths, destination):
    """Write each file's SHA-256 checksum next to its relative path."""
    with destination.open("x", encoding="utf8") as out:
        for path in paths:
            digest = hashlib.sha256()
            with path.open("rb") as source:
                # Read a megabyte at a time so even large scan files fit in memory.
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(chunk)
            print(digest.hexdigest(), path.relative_to(base).as_posix(), sep="  ", file=out)


def collect(inputs, cache, output, jobs):
    """Select the middle commits, scan all three versions and check the raw files against Git."""
    folder = output / "collection"
    folder.mkdir()
    screen = output / "screen.csv"
    targets = folder / "targets.json"
    shutil.copyfile(inputs / "review.json", folder / "review.json")
    node("src/activity.ts", inputs / "targets.json", cache, screen)
    node(
        "src/study-input.ts",
        inputs / "targets.json",
        screen,
        cache,
        folder,
        folder / "review.json",
    )
    # A changed frontend path can change which commits count toward the activity requirement.
    node("src/activity.ts", targets, cache, folder / "activity.csv")
    node(
        "src/detect.ts",
        "--input",
        targets,
        "--cache",
        cache,
        "--jobs",
        str(jobs),
        "--metadata",
        folder,
        "--output",
        folder / "raw",
    )
    node(
        "src/audit-study.ts",
        folder,
        cache,
        inputs / "selection.csv",
        folder / "source-references.csv",
        capture=folder / "audit.json",
    )

    # Record which scripts produced this collection, then checksum the collection itself.
    sources = [ROOT / name for name in ("package.json", "package-lock.json", "reproduce.py")]
    manifest(ROOT, sources + sorted(ROOT.glob("src/*.ts")), folder / "pipeline.sha256")
    files = [p for p in sorted(folder.rglob("*")) if p.is_file()]
    manifest(folder, files, folder / "SHA256SUMS")


def main():
    """Check the input paths, collect the data and run the analysis unless asked to stop early."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "inputs", type=Path, help="Reviewed targets, path decisions, selection and sampling seed"
    )
    parser.add_argument("cache", type=Path, help="Directory of local bare Git repositories")
    parser.add_argument("output", type=Path, help="New run directory outside the code and inputs")
    parser.add_argument(
        "--jobs", type=int, choices=range(1, 9), default=4, help="Parallel scan workers"
    )
    parser.add_argument(
        "--collect-only", action="store_true", help="Stop after the raw collection audit"
    )
    args = parser.parse_args()
    inputs, cache, output = args.inputs.resolve(), args.cache.resolve(), args.output.resolve()
    if output.exists() or any(root in output.parents for root in (ROOT, inputs, cache)):
        parser.error("Choose a fresh output directory outside the code, inputs and cache.")
    if not cache.is_dir():
        parser.error("Missing local Git cache.")
    required = ["targets.json", "review.json", "selection.csv"]
    if not args.collect_only:
        required.append("seed.txt")
    for name in required:
        if not (inputs / name).is_file():
            parser.error(f"Missing input: {inputs / name}")
    output.mkdir(parents=True)
    collect(inputs, cache, output, args.jobs)
    if not args.collect_only:
        print("Analyzing observations", flush=True)
        analyze(output / "collection", output / "analysis")
        validate(inputs, cache, output)
    print("Completed", output)


if __name__ == "__main__":
    main()
