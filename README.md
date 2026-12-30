# Web accessibility in open-source projects

This repository contains the code for the thesis *Web Accessibility for People with Disabilities in the Age of AI: A Longitudinal Source Code Analysis of Open-Source Projects*.

The study compares three revisions of each web application. It examines whether accessibility features became more common in the period that included the first recorded use of an AI coding tool, and whether the rate of change differed from the earlier period.

The scanner reads source files directly from Git without installing, building or running the applications. The reviewed project list, Git cache and study results are stored separately. The tests run without them.

## Installation and tests

Run the following commands from the repository root. The tested environment used Node.js 24.22.3, npm 11.19.1, Python 3.9.6 and Git 2.54.0. Git must support `--no-lazy-fetch`. Python uses only the standard library. The Node.js dependencies are pinned in [package-lock.json](package-lock.json).

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

The tests use small source examples and temporary Git repositories. They check commit selection, parsing, measurement and statistical calculations. They also compare the files produced by a single worker with those produced by four workers.

## Reproducing the study

[reproduce.py](reproduce.py) starts from the reviewed candidates. The initial search for projects and the review of evidence for AI tool use took place before this step. The analysis expects 127 projects to pass selection, with three revisions per project.

### Required inputs

The examples use `../inputs` for the four study files and `../cache` for the local Git repositories. Substitute the paths to your copies.

| File | Contents |
| --- | --- |
| `targets.json` | An array of candidates. Each entry gives the `repository` as `owner/name`, the first recorded tool use as `adoption` in UTC, full commit IDs in `baseline` and `tip`, and frontend paths in `roots.before` and `roots.current`. Directory paths end in `/`. |
| `review.json` | Corrections to the frontend paths, keyed by repository and revision (`before`, `middle` or `current`). This accounts for applications that moved between directories. |
| `selection.csv` | The selection record. The audit uses `study`, `repository`, `baseline`, `tip`, `adoption`, `interaction`, `secondView` and `source2026`. The sensitivity analysis also uses `basis`. |
| `seed.txt` | The fixed seed for selecting validation examples. Only the validation step needs it. |

The cache contains one bare Git repository per candidate, named `owner--name.git` in lowercase. It must contain the first-parent history, the Git trees used in selection and verification, and the file contents needed for the scan. Shallow clones lack the history required for selection.

### Running the pipeline

Choose a new output directory outside the code, inputs and cache. Once dependencies are installed and the cache is complete, the entire run works offline.

```sh
python3 -B reproduce.py ../inputs ../cache ../results
```

The scanner uses four workers by default. Set `--jobs` to a value from 1 to 8 to change this. To inspect the raw observations before analysis, run the stages separately in a fresh directory.

```sh
python3 -B reproduce.py ../inputs ../cache ../run --collect-only
python3 -B -m analysis.analyze ../run/collection ../run/analysis
python3 -B -m validation.validate ../inputs ../cache ../run
```

If collection stops because file contents are missing, use the `targets.json` produced during selection to check the cache locally.

```sh
npm run collect -- --mode plan --input ../run/collection/targets.json --cache ../cache
```

Replacing `plan` with `prepare` requests missing file contents from GitHub. This is a separate network operation. After filling the cache, restart the run with a new output directory.

## Revision selection

The date in `adoption` is the first evidence of tool use recorded for the project. Actual use may have begun earlier. The [selection code](src/activity.ts) follows the first parent of each commit so a merge counts as one change.

| Revision | Selection rule |
| --- | --- |
| A (`before`) | The last commit in 2020 on the first-parent history of C. |
| B (`middle`) | The latest commit 60 to 90 days before the recorded date with at least five subsequent frontend commits before that date. |
| C (`current`) | The 2026 commit specified in `tip`. The project must have at least 20 frontend commits after the recorded date. |

The B to C interval includes the first recorded use. The comparison describes changes over time and cannot establish whether the tool caused them.

## Measurements

The [scanner](src/detector.ts) records declarations at their source locations. For example, a label written once in a shared component counts once regardless of how often the component appears on screen. The [property rules](src/declarations.ts) group equivalent spellings such as `aria-label` in HTML and `ariaLabel` on a component.

The [analysis](analysis/practices.py) reports the density of seven indicators per 1,000 processed lines of frontend code. The indicators cover alternative text, accessible names and labels, ARIA attributes, keyboard events, landmark elements, calls to `.focus()` and uses of the `sr-only` class. A declaration such as `aria-label="Search"` contributes to both naming and ARIA, so the indicators are reported separately.

[HTML coverage](analysis/markup.py) measures a proportion, such as the percentage of eligible image tags with an explicit `alt` attribute. Reduced-motion queries are reported as counts. CSS focus selectors are available for inspection but do not establish that a visible focus indicator exists. The measures describe source code and cannot establish WCAG compliance or usability.

## Output and verification

| Directory | Main files |
| --- | --- |
| `collection/` | `targets.json` identifies the selected commits. `paths.csv` lists the frontend paths. `audit.json` summarizes the [checks against Git](src/audit-study.ts). |
| `collection/raw/` | One JSONL file per project, with one JSON record per line. A summary follows the file records for each revision. `coverage.csv` and `warnings.csv` describe scan completeness and parsing problems. |
| `analysis/` | `counts.csv`, `density.csv`, `coverage.csv` and `growth.csv` contain the measurements. `pairs.csv`, `tests.csv` and `annual_summary.csv` report changes and statistical comparisons. |
| `validation/` | The [validation scripts](validation/validate.py) recount observations, compare file inventories with Git, check confidence intervals and repeat selected comparisons under different assumptions. |

A density of zero means the scanner found no matching occurrences in the measured source. A blank measurement with an `exclusion` reason indicates that the value could not be compared. Each pair requires usable measurements at both dates. For annual rates, the change in density is divided by the elapsed time between commits in years (365.2425 days per year). Comparing the two rates requires all three dates.

The [statistical analysis](analysis/report.py) compares changes within each project. It applies the Holm correction separately to the 21 sign tests and the 21 Wilcoxon signed-rank tests across the three date pairs. The seven exploratory tests of changes in annual rates receive a separate correction.

To verify a repeat run, compare the raw JSONL files and the analysis and validation CSV files. The checksum files also track changes to the scripts and inputs, so their contents may differ even when the measurements agree.
