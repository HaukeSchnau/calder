import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { Job, JobResult, PlannedStep } from "#/Protocol.ts";
import { RunsCore } from "#/controller/Runs.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const derivation = (name: string, hash = "0") => ({
  drv: `/nix/store/${hash.repeat(32)}-${name}.drv`,
  out: `/nix/store/${hash.repeat(32)}-${name}`,
  system: "x86_64-linux",
});

const build = (name: string, drv: ReturnType<typeof derivation> | null = null): PlannedStep => ({
  ...step,
  name,
  kind: "build",
  needs: [],
  detail: `checks.x86_64-linux.${name}`,
  build: {
    attr: `checks.x86_64-linux.${name}`,
    drv: drv?.drv ?? null,
    out: drv?.out ?? null,
    system: drv?.system ?? null,
  },
});

/** An evaluation's result that names `names`, as a worker's result names every build it evaluated. */
const evaluated = (names: ReadonlyArray<string>): JobResult => ({
  _tag: "Evaluated",
  derivations: Object.fromEntries(names.map((n) => [n, derivation(n)])),
  tooLarge: {},
  uses: {},
});

/** A push to main runs in the default branch's pool. */
const pool = "default-branch";

/**
 * Reports `names` one at a time, `apart` before each, as an evaluation's worker does once it pushed each
 * derivation (WorkerServer `evaluated`), noting each in `seen`.
 */
const reports = (
  names: ReadonlyArray<string>,
  seen: Array<string>,
  apart: Duration.Input,
  derivations: (name: string) => ReturnType<typeof derivation> = (n) => derivation(n),
) =>
  Effect.forEach(
    names,
    (name) =>
      Effect.gen(function* () {
        yield* Effect.sleep(apart);
        seen.push(`reported ${name}`);
        yield* (yield* RunsCore).reported(
          "app-2",
          { derivations: { [name]: derivations(name) }, uses: {} },
          pool,
        );
      }),
    { discard: true },
  );

/** The derivation each build's job built, by step. */
const built = (jobs: ReadonlyArray<Extract<Job, { _tag: "Step" }>>) =>
  Object.fromEntries(
    jobs.filter((j) => j.evaluate === undefined).map((j) => [j.step, j.derivation]),
  );

describe("a run's builds, evaluated together", () => {
  it.live(
    "each start once its own derivation is in, before the evaluation reported the rest",
    () =>
      Effect.gen(function* () {
        const seen: Array<string> = [];
        const handed: Array<Extract<Job, { _tag: "Step" }>> = [];
        const evaluating = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();

        const { status, jobs } = yield* drive({
          steps: [build("a"), build("b"), build("c")],
          evaluator: true,
          valid: (path) => path.endsWith(".drv"),
          work: (name, _emit, _gate, job) =>
            Effect.gen(function* () {
              handed.push(job);

              if (job.evaluate === undefined) {
                seen.push(`started ${name}`);

                return;
              }

              yield* Deferred.succeed(evaluating, undefined);
              yield* Deferred.await(done);
            }),
          result: (_name, job) =>
            job.evaluate === undefined ? undefined : evaluated(["a", "b", "c"]),
          meanwhile: Effect.gen(function* () {
            yield* Deferred.await(evaluating);
            yield* reports(["a", "b", "c"], seen, "1 second");
            yield* Deferred.succeed(done, undefined);
          }),
        });

        expect(status).toBe("passed");
        expect(seen.indexOf("started a")).toBeGreaterThan(seen.indexOf("reported a"));
        expect(seen.indexOf("started a")).toBeLessThan(seen.indexOf("reported c"));
        expect(seen.indexOf("started b")).toBeLessThan(seen.indexOf("reported c"));
        // One evaluation, and each build once, with the derivation it was reported.
        expect(jobs.filter((j) => j.endsWith(" evaluates"))).toHaveLength(1);
        expect(jobs.filter((j) => !j.endsWith(" evaluates")).toSorted()).toEqual(["a", "b", "c"]);
        expect(built(handed)).toEqual({
          a: derivation("a").drv,
          b: derivation("b").drv,
          c: derivation("c").drv,
        });
      }),
    15_000,
  );

  it.live("keep what the evaluation reported when it fails, and the rest evaluate alone", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const handed: Array<Extract<Job, { _tag: "Step" }>> = [];
      const evaluating = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();

      const { status, steps } = yield* drive({
        steps: [build("a"), build("b"), build("c")],
        evaluator: true,
        valid: (path) => path.endsWith(".drv"),
        work: (name, _emit, _gate, job) =>
          Effect.gen(function* () {
            handed.push(job);

            if (job.evaluate === undefined) {
              seen.push(`started ${name}`);

              return;
            }

            if (handed.filter((j) => j.evaluate !== undefined).length > 1) return;
            yield* Deferred.succeed(evaluating, undefined);
            yield* Deferred.await(done);
          }),
        // Every evaluation of all of them dies, on the agent and here; one of a build's own attribute passes.
        result: (name, job) =>
          job.evaluate === undefined
            ? undefined
            : job.evaluate.builds.length === 1 && job.evaluate.builds[0]!.name === name
              ? evaluated([name])
              : { _tag: "Died", message: "the agent's push failed" },
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(evaluating);
          yield* reports(["a", "b"], seen, "100 millis");
          yield* Deferred.succeed(done, undefined);
        }),
      });

      expect(status).toBe("passed");
      expect([...steps.values()].map((s) => s.status)).toEqual(["passed", "passed", "passed"]);

      const evaluations = handed.flatMap((j) =>
        j.evaluate === undefined ? [] : [j.evaluate.builds.map((b) => b.name).join(",")],
      );

      // The first try evaluates all three; the second and the one here only c, which then evaluates alone.
      expect(evaluations[0]).toBe("a,b,c");
      expect(evaluations.slice(1).every((names) => names === "c")).toBe(true);
      expect(evaluations.length).toBeGreaterThan(1);
      // a and b build what the evaluation reported, once each.
      expect(
        handed
          .filter((j) => j.evaluate === undefined)
          .map((j) => j.step)
          .toSorted(),
      ).toEqual(["a", "b", "c"]);
      expect(built(handed)).toEqual({
        a: derivation("a").drv,
        b: derivation("b").drv,
        c: derivation("c").drv,
      });
    }),
  );

  it.live(
    "take each derivation once across a restart, from the evaluation the restart adopted",
    () =>
      Effect.gen(function* () {
        const seen: Array<string> = [];
        const handed: Array<Extract<Job, { _tag: "Step" }>> = [];
        const evaluating = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();

        const { status, jobs, plan } = yield* drive({
          // The controller before the restart gave a its derivation, which its evaluation's worker reported.
          steps: [build("a", derivation("a")), build("b"), build("c")],
          evaluator: true,
          adoptedEvaluations: ["a", "b", "c"],
          adoptedOn: "dev-hauke",
          valid: (path) => path.endsWith(".drv"),
          work: (name, _emit, _gate, job) =>
            Effect.gen(function* () {
              handed.push(job);

              if (job.evaluate === undefined) {
                seen.push(`started ${name}`);

                return;
              }

              yield* Deferred.succeed(evaluating, undefined);
              yield* Deferred.await(done);
            }),
          // Its worker reports a again, as one whose call the restart cut off does, and its result names all.
          result: (_name, job) =>
            job.evaluate === undefined
              ? undefined
              : {
                  ...evaluated(["b", "c"]),
                  derivations: {
                    a: derivation("a", "1"),
                    b: derivation("b"),
                    c: derivation("c"),
                  },
                },
          meanwhile: Effect.gen(function* () {
            yield* Deferred.await(evaluating);
            yield* reports(["a", "b", "c"], seen, "300 millis", (n) =>
              n === "a" ? derivation("a", "1") : derivation(n),
            );
            yield* Deferred.succeed(done, undefined);
          }),
        });

        expect(status).toBe("passed");
        // a's step builds what it had, never the adopted evaluation's worker; b goes before c is reported.
        expect(jobs.filter((j) => j.startsWith("a")).toSorted()).toEqual([
          "a",
          "a evaluates (adopted on dev-hauke)",
        ]);
        expect(seen.indexOf("started b")).toBeLessThan(seen.indexOf("reported c"));
        expect(
          handed
            .filter((j) => j.evaluate === undefined)
            .map((j) => j.step)
            .toSorted(),
        ).toEqual(["a", "b", "c"]);
        expect(built(handed)).toEqual({
          a: derivation("a").drv,
          b: derivation("b").drv,
          c: derivation("c").drv,
        });
        expect(plan.steps.find((s) => s.name === "a")?.build?.drv).toBe(derivation("a").drv);
      }),
    15_000,
  );

  it.live("wait for the evaluation's result from a worker that reports nothing as it goes", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];

      const { status, jobs } = yield* drive({
        steps: [build("a"), build("b"), build("c")],
        evaluator: true,
        valid: (path) => path.endsWith(".drv"),
        work: (name, _emit, _gate, job) =>
          Effect.gen(function* () {
            if (job.evaluate === undefined) {
              seen.push(`started ${name}`);

              return;
            }

            yield* Effect.sleep("200 millis");
            seen.push("evaluated");
          }),
        result: (_name, job) =>
          job.evaluate === undefined ? undefined : evaluated(["a", "b", "c"]),
      });

      expect(status).toBe("passed");
      expect(seen[0]).toBe("evaluated");
      expect(jobs.filter((j) => !j.endsWith(" evaluates")).toSorted()).toEqual(["a", "b", "c"]);
    }),
  );

  it.live(
    "reuse an output that exists once its derivation is in, before the builds it uses end",
    () =>
      Effect.gen(function* () {
        const evaluating = yield* Deferred.make<void>();

        const { status, steps } = yield* drive({
          steps: [build("a"), build("b")],
          evaluator: true,
          valid: (path) => path.endsWith(".drv"),
          cache: {
            has: (path) => Effect.succeed(path === derivation("b").out),
            publish: () => Effect.void,
            pin: () => Effect.succeed(true),
          },
          work: (_name, _emit, _gate, job) =>
            job.evaluate === undefined
              ? Effect.void
              : Effect.andThen(Deferred.succeed(evaluating, undefined), Effect.sleep("1 second")),
          // a builds only once b settled: b, which uses a, would otherwise wait for it forever.
          before: (name) =>
            name !== "a"
              ? Effect.void
              : Effect.flatMap(SqlClient.SqlClient, (sql) =>
                  sql<{
                    status: string;
                  }>`select status from steps where run_id = 'app-2' and name = 'b'`.pipe(
                    Effect.repeat({
                      until: (rows) => rows[0]?.status === "reused",
                      schedule: Schedule.spaced("10 millis"),
                    }),
                    Effect.timeout("3 seconds"),
                  ),
                ),
          result: (_name, job) => (job.evaluate === undefined ? undefined : evaluated(["a", "b"])),
          meanwhile: Effect.gen(function* () {
            yield* Deferred.await(evaluating);
            yield* (yield* RunsCore).reported(
              "app-2",
              { derivations: { a: derivation("a"), b: derivation("b") }, uses: { b: ["a"] } },
              pool,
            );
          }),
        });

        expect(status).toBe("passed");
        expect(steps.get("b")?.status).toBe("reused");
        expect(steps.get("a")?.status).toBe("passed");
      }),
  );
});
