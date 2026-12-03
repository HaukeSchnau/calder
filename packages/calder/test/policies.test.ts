import { describe, expect, it } from "@effect/vitest";
import { Step } from "@calder-ci/core";
import * as Schedule from "effect/Schedule";
import { limit } from "#/worker/Policies.ts";

const policies = (...ps: ReadonlyArray<(s: Step.Any) => Step.Any>) =>
  ps.reduce((s, p) => p(s), Step.make("task", "t", {} as never, [])).policies;

describe("how long a step's policies let one of its jobs run", () => {
  it("is its timeout, times the runs of a retry outside it, and the tightest timeout around those", () => {
    expect(limit(policies(Step.timeout("45 minutes")))).toBe(45 * 60_000);
    expect(limit(policies(Step.timeout("10 minutes"), Step.retry({ times: 2 })))).toBe(30 * 60_000);
    expect(limit(policies(Step.retry({ times: 2 }), Step.timeout("10 minutes")))).toBe(10 * 60_000);
    expect(
      limit(
        policies(Step.timeout("10 minutes"), Step.retry({ times: 2 }), Step.timeout("20 minutes")),
      ),
    ).toBe(20 * 60_000);
    expect(
      limit(
        policies(
          Step.timeout("0 millis"),
          Step.retry({ times: Number.POSITIVE_INFINITY }),
          Step.timeout("2 hours"),
        ),
      ),
    ).toBe(2 * 3_600_000);
  });

  it("is unbounded without a timeout, or with a retry by a schedule or a predicate, which run outside it", () => {
    expect(limit([])).toBeNull();
    expect(limit(policies(Step.timeout("Infinity")))).toBeNull();
    expect(
      limit(policies(Step.timeout("10 minutes"), Step.retry({ times: Number.POSITIVE_INFINITY }))),
    ).toBeNull();
    expect(limit(policies(Step.retry({ times: 2 })))).toBeNull();
    expect(
      limit(
        policies(Step.timeout("10 minutes"), Step.retry({ schedule: Schedule.spaced("1 minute") })),
      ),
    ).toBeNull();
    expect(
      limit(policies(Step.timeout("10 minutes"), Step.retry({ times: 1, while: () => true }))),
    ).toBeNull();
  });
});
