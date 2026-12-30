"""Write the analysis tables and checksums to a new directory outside the input collection."""

import argparse
import csv
import hashlib
import json
import os
import tempfile
from fractions import Fraction
from pathlib import Path

from analysis.reader import check, load_collection
from analysis.report import summaries


def formatted(value):
    """Use twelve significant digits for fractional values in the CSV files."""
    if isinstance(value, (float, Fraction)):
        return format(float(value), ".12g")
    return value


def fingerprint(files):
    """Record the checksum of each analysis script so a run can be traced to its source."""
    return {
        str(p.relative_to(Path(__file__).resolve().parents[1])): hashlib.sha256(
            p.read_bytes()
        ).hexdigest()
        for p in sorted(files)
    }


def analyze(source, output, expected=127):
    """Check the collection, build the tables and save them together with a record of the run."""
    source, output = source.resolve(), output.resolve()
    home = Path(__file__).resolve().parent
    check(
        output != source and source not in output.parents and home.parent not in output.parents,
        "Output belongs outside the inputs and repository",
    )
    check(not output.exists(), "Choose a fresh output directory")
    study, manifest = load_collection(source, expected)
    tables = summaries(study)
    info = dict(
        repositories=len(study),
        snapshots=3 * len(study),
        input_sha256=manifest,
        analysis_sha256=fingerprint(home.glob("*.py")),
        rows={k: len(v) for k, v in tables.items()},
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    # Write to a temporary folder so a failed run leaves no half-written report.
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        stage = Path(temp) / "stage"
        stage.mkdir()
        for name, rows in tables.items():
            with (stage / (name + ".csv")).open("w", encoding="utf8", newline="") as f:
                writer = csv.DictWriter(f, list(rows[0]), lineterminator="\n")
                writer.writeheader()
                for r in rows:
                    check(r.keys() == rows[0].keys(), "Column mismatch in " + name)
                    writer.writerow({k: formatted(v) for k, v in r.items()})
        (stage / "run.json").write_text(json.dumps(info, sort_keys=True, indent=2) + "\n")
        sums = "".join(
            hashlib.sha256(f.read_bytes()).hexdigest() + "  " + f.name + "\n"
            for f in sorted(stage.iterdir())
        )
        (stage / "SHA256SUMS").write_text(sums)
        check(not output.exists(), "Output path exists")
        os.rename(stage, output)
    return info


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("collection", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--expect", type=int, default=127)
    args = parser.parse_args()
    info = analyze(args.collection, args.output, args.expect)
    print(info["repositories"], "repositories,", info["snapshots"], "snapshots")
