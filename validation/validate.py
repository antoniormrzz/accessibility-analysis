"""Verify a fresh run independently, including sensitivity analyses and sampling."""

import argparse
from pathlib import Path

from validation import (
    check_results,
    evidence,
    growth,
    intervals,
    keyboard_source,
    recount,
    stress,
)
from validation.contrasts import Comparisons


def validate(inputs, cache, output):
    """Check the saved results, run the extra comparisons and keep these checks in a new folder."""
    if not __debug__:
        raise RuntimeError("Run validation without Python optimization to keep assertions enabled.")
    study = evidence.Study(inputs, cache, output)
    if study.output.exists():
        raise ValueError("Choose a run without an existing validation directory.")
    check_results.audit(study.collection, study.analysis)
    study.output.mkdir()
    templates = recount.run(study)
    evidence.choose(study)
    growth.run(study)
    comparisons = Comparisons(study, templates)
    comparisons.check_counts()
    comparisons.check_tests()
    comparisons.sensitivity()
    keyboard_source.run(study, comparisons)
    stress.run(study, comparisons)
    intervals.audit(study)
    print("Validation finished", study.output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path)
    parser.add_argument("cache", type=Path)
    parser.add_argument("run", type=Path)
    args = parser.parse_args()
    validate(args.inputs.resolve(), args.cache.resolve(), args.run.resolve())
