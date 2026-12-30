// Test how the dates and number of frontend changes affect repository selection.

import test from "node:test";
import assert from "node:assert/strict";
import { screenActivity } from "../src/activity.ts";

const trace = 1700000000,
  day = 86400;

// Make a commit a given number of days before the first AI record. Negative ages come after it.
const commit = (age: number, frontend = true) => ({
  time: trace - age * day,
  sha: String(age),
  frontend,
});

// Give the project exactly the required twenty later changes.
const later = Array.from({ length: 20 }, (_, i) => commit(-20 + i));

// Check the 60-day boundary and make sure the selected commit does not count toward the five.
test("The middle version must precede five frontend changes and be at least 60 days old", () => {
  const earlier = [1, 2, 3, 4, 59, 60, 75, 90].map((d) => commit(d));
  // A commit at the exact time of the first record belongs to neither side.
  const result = screenActivity([...later, commit(0), ...earlier], trace);
  assert.equal(result.after, 20);
  assert.equal(result.before90, 8);
  assert.equal(result.chosen?.sha, "60");
  assert.equal(result.status, "eligible");
  // Day 65 is the fifth change, so day 90 is the first usable commit.
  const sparse = [1, 2, 3, 4, 65, 90].map((d) => commit(d));
  assert.equal(screenActivity([...later, ...sparse], trace).chosen?.sha, "90");
  assert.equal(
    screenActivity([...later.slice(1), commit(0), ...sparse], trace).status,
    "below minimum",
  );
});

// Separate a project with enough changes but no recent snapshot from one with too few changes.
test("Five changes in 90 days can still leave only an older version", () => {
  const older = [1, 2, 3, 4, 89, 102].map((d) => commit(d));
  assert.equal(
    screenActivity([...later, ...older], trace).status,
    "older revision",
  );
  // Make the fifth change a backend edit to bring the frontend count below five.
  older[4] = commit(89, false);
  assert.equal(
    screenActivity([...later, ...older], trace).status,
    "below minimum",
  );
});
