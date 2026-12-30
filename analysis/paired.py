"""Summarize changes within repositories and test whether increases or decreases are more common."""

from itertools import groupby
from math import comb


def quantile(ordered, numerator, denominator=4):
    """Find a quantile in sorted values, interpolating between neighbors when needed."""
    i, r = divmod((len(ordered) - 1) * numerator, denominator)
    if not r:
        return ordered[i]
    return ordered[i] + (ordered[i + 1] - ordered[i]) * r / denominator


def median_interval(ordered):
    """Find a 95% interval for the median, leaving both ends blank if the sample is too small."""
    n = len(ordered)
    tail = 0
    result = (None, None)
    for i in range(n // 2):
        tail += comb(n, i)
        # A central 95% interval leaves at most 2.5% in each tail.
        if 40 * tail > 2**n:
            break
        result = ordered[i], ordered[-i - 1]
    return result


def describe(values):
    """Return the sample size, quartiles and confidence interval for the median."""
    ordered = sorted(values)
    lo, hi = median_interval(ordered)
    return dict(
        n=len(ordered),
        q1=quantile(ordered, 1) if ordered else None,
        median=quantile(ordered, 2) if ordered else None,
        q3=quantile(ordered, 3) if ordered else None,
        ci_low=lo,
        ci_high=hi,
    )


def sign_test(up, down):
    """Calculate the exact two-sided sign test using only repositories that changed."""
    n = up + down
    if not n:
        return None
    tail = sum(comb(n, k) for k in range(min(up, down) + 1))
    return min(1.0, 2 * tail / 2**n)


def signed_rank(deltas):
    """Run the two-sided Wilcoxon signed-rank test on nonzero changes."""
    # This test assumes the distribution of the differences is symmetric.
    ordered = sorted((v for v in deltas if v), key=abs)
    if not ordered:
        return None
    # Doubling the ranks keeps tied averages such as 1.5 exact with integer arithmetic.
    weights = []
    positive = 0
    for _, same in groupby(ordered, key=abs):
        group = list(same)
        rank = 2 * len(weights) + len(group) + 1
        weights.extend([rank] * len(group))
        positive += rank * sum(x > 0 for x in group)
    target = min(positive, sum(weights) - positive)
    # Count how many ways each rank sum can occur without trying every combination of signs.
    ways = [1] + [0] * target
    end = 0
    for w in weights:
        end = min(target, end + w)
        for k in range(end, w - 1, -1):
            ways[k] += ways[k - w]
    return min(1.0, 2 * sum(ways) / 2 ** len(weights))


def holm(rows, field):
    """Add Holm-adjusted p-values to the rows for one group of tests."""
    # Put missing tests last and keep them in the number of planned tests.
    ordered = sorted(rows, key=lambda r: 1 if r[field] is None else r[field])
    previous = 0.0
    for i, row in enumerate(ordered):
        adjusted = None
        if row[field] is not None:
            adjusted = min(1.0, max(previous, (len(rows) - i) * row[field]))
            previous = adjusted
        row[field + "_holm"] = adjusted
