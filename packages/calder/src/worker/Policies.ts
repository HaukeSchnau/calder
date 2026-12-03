import { Calder, type Step } from "@calder-ci/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** Applies `Step.retry` and `Step.timeout` in pipe order. */
export const apply = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  policies: ReadonlyArray<Step.Policy>,
) =>
  policies.reduce<Effect.Effect<A, E | Calder.TimedOut, R>>(
    (eff, policy) =>
      policy._tag === "Retry"
        ? Effect.retry(eff, policy.options)
        : Effect.timeoutOrElse(eff, {
            duration: policy.duration,
            orElse: () =>
              Effect.fail(Calder.TimedOut.make({ after: Duration.format(policy.duration) })),
          }),
    effect,
  );

/**
 * How long `apply` lets a job of the step run, in ms, or null when nothing bounds it: a timeout bounds what
 * it wraps, and a retry of a bounded effect `times` times runs it at most `times + 1` times. A retry by a
 * schedule or a predicate, which runs outside the timeout it wraps, may take any time, as may a step
 * without a timeout.
 */
export const limit = (policies: ReadonlyArray<Step.Policy>): number | null => {
  const ms = policies.reduce((ms, policy) => {
    if (policy._tag === "Timeout") return Math.min(ms, Duration.toMillis(policy.duration));
    const { times, schedule, while: holds, until } = policy.options;

    return typeof times === "number" &&
      schedule === undefined &&
      holds === undefined &&
      until === undefined
      ? // Infinitely many runs take any time, even of a timeout of 0.
        Number.isFinite(times)
        ? ms * (times + 1)
        : Number.POSITIVE_INFINITY
      : Number.POSITIVE_INFINITY;
  }, Number.POSITIVE_INFINITY);

  // JSON has no Infinity for the plan.
  return Number.isFinite(ms) ? ms : null;
};
