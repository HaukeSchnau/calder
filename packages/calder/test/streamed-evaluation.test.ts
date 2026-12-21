import type { Domain } from "@calder-ci/api";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { existsSync, mkdtempSync, readdirSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vite-plus/test";
import type { Job, JobResult, PlannedStep } from "#/Protocol.ts";
import * as Values from "#/Values.ts";
import { Live } from "#/controller/Live.ts";
import * as Rows from "#/controller/Rows.ts";
import { RunsCore } from "#/controller/Runs.ts";
import { Reported } from "#/controller/WorkerServer.ts";
import { Runs } from "#/controller/Workflow.ts";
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

/** A task with nothing to run, which drive's `work` stands in for. */
const task = (name: string): PlannedStep => ({
  ...step,
  name,
  kind: "task",
  needs: [],
  detail: name,
  task: {
    shell: null,
    keyBase: name,
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [],
    secrets: [],
    platform: null,
  },
});

/** The roots in `dir` and the directories below it. */
const links = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((entry) =>
        entry.isSymbolicLink() ? [join(entry.parentPath, entry.name)] : [],
      )
    : [];

/** The controller's state directory, where it roots each run's derivations. */
const state = () => mkdtempSync(join(tmpdir(), "calder-streamed-evaluation-"));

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
  uses: (name: string) => ReadonlyArray<string> = () => [],
) =>
  Effect.forEach(
    names,
    (name) =>
      Effect.gen(function* () {
        yield* Effect.sleep(apart);
        seen.push(`reported ${name}`);
        yield* (yield* Reported).reported(
          "app-2",
          { derivations: { [name]: derivations(name) }, uses: { [name]: uses(name) } },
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
          stateDir: state(),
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
        stateDir: state(),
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
          stateDir: state(),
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
            // Its edges come from the other derivation, so a keeps none of them.
            yield* reports(
              ["a", "b", "c"],
              seen,
              "300 millis",
              (n) => (n === "a" ? derivation("a", "1") : derivation(n)),
              (n) => (n === "a" ? ["b"] : []),
            );
            // Then b → a, found from the derivation of a the controller refused, which the worker names.
            yield* (yield* Reported).reported(
              "app-2",
              { derivations: { b: derivation("b"), a: derivation("a", "1") }, uses: { b: ["a"] } },
              pool,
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
        expect(plan.steps.find((s) => s.name === "a")?.needs).not.toContain("b");
        expect(plan.steps.find((s) => s.name === "b")?.needs).not.toContain("a");
      }),
    15_000,
  );

  it.live("wait for the evaluation's result from a worker that reports nothing as it goes", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];

      const { status, jobs } = yield* drive({
        steps: [build("a"), build("b"), build("c")],
        evaluator: true,
        stateDir: state(),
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
          stateDir: state(),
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
            yield* (yield* Reported).reported(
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

  it.live("leave a settled build's live log finished, and end the run after their evaluation", () =>
    Effect.gen(function* () {
      const evaluating = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      let evaluated_ = 0;
      let live: { running: boolean; late: boolean } | undefined;

      const { status, read } = yield* drive({
        // a starts the evaluation, its output exists, and b's derivation is the plan's.
        steps: [build("a"), build("b", derivation("b"))],
        evaluator: true,
        stateDir: state(),
        valid: (path) => path.endsWith(".drv"),
        cache: {
          has: (path) => Effect.succeed(path === derivation("a").out),
          publish: () => Effect.void,
          pin: () => Effect.succeed(true),
        },
        work: (_name, emit, _gate, job) =>
          job.evaluate === undefined
            ? Effect.void
            : Effect.gen(function* () {
                yield* Deferred.succeed(evaluating, undefined);
                yield* Deferred.await(settled);
                // Its worker goes on after a settled, such as recording footprints, which logs into a's log.
                yield* emit({
                  _tag: "Log",
                  stream: "calder",
                  text: "recording footprints",
                  timestamp: Date.now(),
                });
                yield* Effect.sleep("300 millis");
                evaluated_ = Date.now();
              }),
        result: (_name, job) => (job.evaluate === undefined ? undefined : evaluated(["a"])),
        meanwhile: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          const until = (query: string, done: (status: string | undefined) => boolean) =>
            sql.unsafe<{ status: string }>(query).pipe(
              Effect.repeat({
                until: (rows) => done(rows[0]?.status),
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.timeout("4 seconds"),
              Effect.orDie,
            );

          yield* Deferred.await(evaluating);
          yield* (yield* Reported).reported(
            "app-2",
            { derivations: { a: derivation("a") }, uses: {} },
            pool,
          );
          yield* until(
            "select status from steps where run_id = 'app-2' and name = 'a'",
            (s) => s === "reused",
          );
          yield* Deferred.succeed(settled, undefined);
          yield* until(
            "select status from runs where id = 'app-2'",
            (s) => s !== undefined && !["queued", "planning", "running"].includes(s),
          );
          const lines = yield* Live;
          live = {
            running: lines.running("app-2", "a"),
            late: lines.lines("app-2", "a").some((l) => l.text === "recording footprints"),
          };
        }),
        read: Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ finished_at: number }>`select finished_at from runs where id = 'app-2'`,
        ),
      });

      expect(status).toBe("passed");
      expect(live).toEqual({ running: false, late: false });
      // The evaluation ended before the run did.
      expect(evaluated_).toBeGreaterThan(0);
      expect(
        (read as ReadonlyArray<{ finished_at: number }>)[0]!.finished_at,
      ).toBeGreaterThanOrEqual(evaluated_);
    }),
  );

  it.live("start a build its plan has wait, once its streamed output turns out to exist", () =>
    Effect.gen(function* () {
      const evaluating = yield* Deferred.make<void>();

      const { status, steps } = yield* drive({
        // b waits for x in the plan; a, which waits for nothing, starts the evaluation.
        steps: [build("a"), build("x", derivation("x")), { ...build("b"), needs: ["x"] }],
        evaluator: true,
        stateDir: state(),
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
        // x builds only once b settled: b, waiting for x, would otherwise wait for it forever.
        before: (name) =>
          name !== "x"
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
          yield* (yield* Reported).reported(
            "app-2",
            { derivations: { a: derivation("a"), b: derivation("b") }, uses: {} },
            pool,
          );
        }),
      });

      expect(status).toBe("passed");
      expect(steps.get("b")?.status).toBe("reused");
      expect(steps.get("x")?.status).toBe("passed");
    }),
  );

  it.live(
    "take the records of an evaluation a restart left running after every build had its derivation",
    () =>
      Effect.gen(function* () {
        const recorded = (attr: string) => ({
          attr: `checks.x86_64-linux.${attr}`,
          footprint: "1",
          count: 1,
          digest: "d",
          derivation: derivation(attr),
        });

        const reattached = yield* Deferred.make<void>();

        const { status, jobs, records } = yield* drive({
          // The controller before the restart gave both builds their derivations as the worker reported them.
          steps: [build("a", derivation("a")), build("b", derivation("b"))],
          evaluator: true,
          stateDir: state(),
          adoptedEvaluations: ["a", "b"],
          adoptedOn: "dev-hauke",
          valid: (path) => path.endsWith(".drv"),
          // b builds on, as one may for longer than Jobs keeps an adopted worker no step took: the evaluation's
          // worker is taken while it does, not once the run ends.
          work: (name, _emit, _gate, job) =>
            job.evaluate !== undefined
              ? Deferred.succeed(reattached, undefined)
              : name === "b"
                ? Deferred.await(reattached).pipe(Effect.timeout("2 seconds"), Effect.orDie)
                : Effect.void,
          result: (_name, job) =>
            job.evaluate === undefined
              ? undefined
              : ({
                  ...evaluated(["a", "b"]),
                  recorded: {
                    footprints: [
                      { id: "1", revision: "a".repeat(40), entries: [["flake.nix", "blob"]] },
                    ],
                    evaluations: [recorded("a"), recorded("b")],
                  },
                } as unknown as JobResult),
        });

        expect(status).toBe("passed");
        expect(jobs).toContain("a evaluates (adopted on dev-hauke)");
        expect(records.map((r) => r.attr).toSorted()).toEqual([
          "checks.x86_64-linux.a",
          "checks.x86_64-linux.b",
        ]);
      }),
  );

  it.live("build once its result puts a reused build between it and a use that died", () =>
    Effect.gen(function* () {
      const evaluating = yield* Deferred.make<void>();
      const reported = yield* Deferred.make<void>();

      const { steps, history } = yield* drive({
        steps: [build("c"), build("a"), build("b")],
        evaluator: true,
        stateDir: state(),
        valid: (path) => path.endsWith(".drv"),
        cache: {
          has: (path) => Effect.succeed(path === derivation("b").out),
          publish: () => Effect.void,
          pin: () => Effect.succeed(true),
        },
        work: (_name, _emit, _gate, job) =>
          job.evaluate === undefined
            ? Effect.void
            : Deferred.succeed(evaluating, undefined).pipe(
                Effect.andThen(Deferred.await(reported)),
              ),
        // a uses b, which uses c: b's output exists, and c's builder dies.
        result: (name, job) =>
          job.evaluate !== undefined
            ? { ...evaluated(["a", "b", "c"]), uses: { a: ["b"], b: ["c"] } }
            : name === "c"
              ? { _tag: "Died", message: "builder lost" }
              : undefined,
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(evaluating);
          const { reported: report } = yield* Reported;
          // The worker got c and a before b, so it found that a uses c.
          yield* report("app-2", { derivations: { c: derivation("c") }, uses: {} }, pool);

          yield* report(
            "app-2",
            { derivations: { a: derivation("a"), c: derivation("c") }, uses: { a: ["c"] } },
            pool,
          );

          yield* Deferred.succeed(reported, undefined);
        }),
      });

      expect(steps.get("c")?.status).toBe("died");
      expect(steps.get("b")?.status).toBe("reused");
      expect(steps.get("a")?.status).toBe("passed");
      // Without a failure on its commit status on the way, which the driver would then run again.
      expect(history.filter((h) => h.startsWith("calder/a: failure"))).toEqual([]);
    }),
  );

  it.live("wait for the evaluation's result for a derivation this host can't root", () =>
    Effect.gen(function* () {
      const evaluating = yield* Deferred.make<void>();
      const built = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      let answer: { held: ReadonlyArray<string>; early: boolean } | undefined;

      const { status } = yield* drive({
        steps: [build("a")],
        evaluator: true,
        stateDir: state(),
        valid: (path) => path === derivation("a").drv,
        roots: () => false,
        work: (_name, _emit, _gate, job) =>
          job.evaluate === undefined
            ? Deferred.succeed(built, undefined)
            : Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(done))),
        result: (_name, job) => (job.evaluate === undefined ? undefined : evaluated(["a"])),
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(evaluating);

          const held = yield* (yield* Reported).reported(
            "app-2",
            { derivations: { a: derivation("a") }, uses: {} },
            pool,
          );

          const early = yield* Deferred.await(built).pipe(Effect.timeoutOption("2 seconds"));
          answer = { held, early: Option.isSome(early) };
          yield* Deferred.succeed(done, undefined);
        }),
      });

      // Its worker pushes a again at the end, and a builds once the result is in.
      expect(answer).toEqual({ held: [], early: false });
      expect(status).toBe("passed");
    }),
  );

  it.live.each(["cancel", "supersede"] as const)(
    "take nothing from a report under way when a %s ends the run",
    (end) =>
      Effect.gen(function* () {
        const stateDir = state();
        const evaluating = yield* Deferred.make<void>();
        const checking = yield* Deferred.make<void>();
        const checked = yield* Deferred.make<void>();

        const { plan } = yield* drive({
          steps: [build("a")],
          evaluator: true,
          stateDir,
          valid: (path) => path === derivation("a").drv,
          beforeValidity: Deferred.succeed(checking, undefined).pipe(
            Effect.andThen(Deferred.await(checked)),
          ),
          work: (_name, _emit, _gate, job) =>
            job.evaluate === undefined
              ? Effect.void
              : Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Effect.never)),
          meanwhile: Effect.gen(function* () {
            yield* Deferred.await(evaluating);

            const report = yield* Effect.forkChild(
              (yield* Reported).reported(
                "app-2",
                { derivations: { a: derivation("a") }, uses: {} },
                pool,
              ),
            );

            yield* Deferred.await(checking);
            yield* (yield* RunsCore)[end]("app-2", "a newer push");
            const sql = yield* SqlClient.SqlClient;

            yield* sql<{
              finished_at: number | null;
            }>`select finished_at from runs where id = 'app-2'`.pipe(
              Effect.repeat({
                until: (rows) => (rows[0]?.finished_at ?? null) !== null,
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.timeout("5 seconds"),
              Effect.orDie,
            );

            yield* Deferred.succeed(checked, undefined);
            yield* Fiber.join(report);
          }),
        });

        // Neither a later plan of the tree nor the store's roots keep what the ended run took.
        expect(plan.steps.find((s) => s.name === "a")?.build?.drv).toBeNull();
        expect(existsSync(join(stateDir, "derivations", "app-2"))).toBe(false);
      }),
  );

  it.live("wait for no build a use names that was found from a derivation it refused", () =>
    Effect.gen(function* () {
      const evaluating = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();

      const { steps } = yield* drive({
        // The plan gave a its derivation, and a waits for x, which ends only once b passed. The worker
        // reports another derivation of a, which this store lacks, and found that b uses that one.
        steps: [
          { ...task("x"), needs: [] },
          { ...build("a", derivation("a")), needs: ["x"] },
          build("b"),
        ],
        evaluator: true,
        stateDir: state(),
        valid: (path) => [derivation("a").drv, derivation("b").drv].includes(path),
        work: (_name, _emit, _gate, job) =>
          job.evaluate === undefined
            ? Effect.void
            : Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(done))),
        before: (name) =>
          name !== "x"
            ? Effect.void
            : Effect.flatMap(SqlClient.SqlClient, (sql) =>
                sql<{
                  status: string;
                }>`select status from steps where run_id = 'app-2' and name = 'b'`.pipe(
                  Effect.repeat({
                    until: (rows) => rows[0]?.status === "passed",
                    schedule: Schedule.spaced("10 millis"),
                  }),
                  Effect.timeout("3 seconds"),
                ),
              ),
        result: (_name, job) => (job.evaluate === undefined ? undefined : evaluated(["b"])),
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(evaluating);

          yield* (yield* Reported).reported(
            "app-2",
            { derivations: { a: derivation("a", "1"), b: derivation("b") }, uses: { b: ["a"] } },
            pool,
          );

          yield* Deferred.succeed(done, undefined);
        }),
      });

      // b, waiting for a, would have waited for x, which waits for b.
      expect([steps.get("b")?.status, steps.get("x")?.status, steps.get("a")?.status]).toEqual([
        "passed",
        "passed",
        "passed",
      ]);
    }),
  );

  it.live(
    "build a step its plan held back without the uses the worker found before it had all",
    () =>
      Effect.gen(function* () {
        const evaluating = yield* Deferred.make<void>();
        const reported = yield* Deferred.make<void>();

        const { steps } = yield* drive({
          // a waits for x in the plan, which ends only once the worker reported a.
          steps: [
            build("x", derivation("x")),
            build("c"),
            { ...build("a"), needs: ["x"] },
            build("b"),
          ],
          evaluator: true,
          stateDir: state(),
          valid: (path) => path.endsWith(".drv"),
          cache: {
            has: (path) => Effect.succeed(path === derivation("b").out),
            publish: () => Effect.void,
            pin: () => Effect.succeed(true),
          },
          work: (name, _emit, _gate, job) =>
            job.evaluate !== undefined
              ? Deferred.succeed(evaluating, undefined).pipe(
                  Effect.andThen(Deferred.await(reported)),
                )
              : name === "x"
                ? Deferred.await(reported)
                : Effect.void,
          // a uses b, which uses c: b's output exists, and c's builder dies.
          result: (name, job) =>
            job.evaluate !== undefined
              ? { ...evaluated(["a", "b", "c"]), uses: { a: ["b"], b: ["c"] } }
              : name === "c"
                ? { _tag: "Died", message: "builder lost" }
                : undefined,
          meanwhile: Effect.gen(function* () {
            yield* Deferred.await(evaluating);
            const { reported: report } = yield* Reported;
            // The worker got c and a before b, so it found that a uses c.
            yield* report("app-2", { derivations: { c: derivation("c") }, uses: {} }, pool);

            yield* report(
              "app-2",
              { derivations: { a: derivation("a"), c: derivation("c") }, uses: { a: ["c"] } },
              pool,
            );

            yield* Deferred.succeed(reported, undefined);
          }),
        });

        expect(steps.get("c")?.status).toBe("died");
        expect(steps.get("a")?.status).toBe("passed");
      }),
  );

  it.live("build once the result drops a use the worker found through a build it then reused", () =>
    Effect.gen(function* () {
      const evaluating = yield* Deferred.make<void>();
      const reported = yield* Deferred.make<void>();
      const leaf = yield* Deferred.make<void>();
      let builtBeforeLeaf: boolean | undefined;

      const { steps } = yield* drive({
        steps: [build("c"), build("a"), build("b")],
        evaluator: true,
        // c builds in one slot while a may in the other.
        buildSlots: 2,
        stateDir: state(),
        valid: (path) => path.endsWith(".drv"),
        cache: {
          has: (path) => Effect.succeed(path === derivation("b").out),
          publish: () => Effect.void,
          pin: () => Effect.succeed(true),
        },
        work: (name, _emit, _gate, job) =>
          job.evaluate !== undefined
            ? Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(reported)))
            : name === "c"
              ? Deferred.await(leaf)
              : name === "a"
                ? Effect.sync(() => void (builtBeforeLeaf = !Deferred.isDoneUnsafe(leaf)))
                : Effect.void,
        // a uses b, whose output exists, and b uses c.
        result: (_name, job) =>
          job.evaluate === undefined
            ? undefined
            : { ...evaluated(["a", "b", "c"]), uses: { a: ["b"], b: ["c"] } },
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(evaluating);
          const { reported: report } = yield* Reported;
          // The worker got c and a before b, so it found that a uses c.
          yield* report("app-2", { derivations: { c: derivation("c") }, uses: {} }, pool);

          yield* report(
            "app-2",
            { derivations: { a: derivation("a"), c: derivation("c") }, uses: { a: ["c"] } },
            pool,
          );

          yield* Deferred.succeed(reported, undefined);
          const sql = yield* SqlClient.SqlClient;

          // c builds until a ended, or for 3 s.
          yield* sql<{
            status: Domain.StepStatus;
          }>`select status from steps where run_id = 'app-2' and name = 'a'`.pipe(
            Effect.repeat({
              until: (rows) => rows[0] !== undefined && Rows.terminal(rows[0].status),
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeoutOption("3 seconds"),
            Effect.orDie,
          );
        }).pipe(Effect.ensuring(Deferred.succeed(leaf, undefined))),
      });

      expect(steps.get("b")?.status).toBe("reused");
      expect(steps.get("a")?.status).toBe("passed");
      expect(builtBeforeLeaf).toBe(true);
    }),
  );

  it.live(
    "wait for a use the result added while the build checked its cache, which its report lacked",
    () =>
      Effect.gen(function* () {
        const evaluating = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const asked = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<void>();
        const bStarted = yield* Deferred.make<void>();
        const releaseB = yield* Deferred.make<void>();
        const aStarted = yield* Deferred.make<void>();
        let aBeforeB: boolean | undefined;

        const { steps } = yield* drive({
          steps: [build("a"), build("b")],
          evaluator: true,
          buildSlots: 2,
          stateDir: state(),
          valid: (path) => path.endsWith(".drv"),
          cache: {
            has: (path) =>
              path === derivation("a").out
                ? Deferred.succeed(asked, undefined).pipe(
                    Effect.andThen(Deferred.await(answer)),
                    Effect.as(false),
                  )
                : Effect.succeed(false),
            publish: () => Effect.void,
            pin: () => Effect.succeed(false),
          },
          work: (name, _emit, _gate, job) =>
            job.evaluate !== undefined
              ? Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(finish)))
              : name === "a"
                ? Deferred.succeed(aStarted, undefined)
                : Deferred.succeed(bStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseB)),
                  ),
          result: (name, job) =>
            job.evaluate !== undefined
              ? { ...evaluated(["a", "b"]), uses: { a: ["b"] } }
              : name === "b"
                ? { _tag: "Died", message: "builder lost" }
                : undefined,
          meanwhile: Effect.gen(function* () {
            yield* Deferred.await(evaluating);
            const { reported: report } = yield* Reported;
            // The worker got a before b, so its report names no use.
            yield* report("app-2", { derivations: { a: derivation("a") }, uses: {} }, pool);
            yield* Deferred.await(asked);
            yield* Deferred.succeed(finish, undefined);
            // b starts only once the result is in, while a's cache check still waits.
            yield* Deferred.await(bStarted);
            yield* Deferred.succeed(answer, undefined);

            aBeforeB = Option.isSome(
              yield* Deferred.await(aStarted).pipe(Effect.timeoutOption("500 millis")),
            );
          }).pipe(
            Effect.ensuring(Deferred.succeed(answer, undefined)),
            Effect.ensuring(Deferred.succeed(releaseB, undefined)),
          ),
        });

        expect(aBeforeB).toBe(false);
        expect(steps.get("b")?.status).toBe("died");
        expect(steps.get("a")?.status).toBe("blocked");
      }),
  );

  it.live(
    "wait for a use the result added after a report gave the build its derivation before it began",
    () =>
      Effect.gen(function* () {
        const evaluating = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const releaseC = yield* Deferred.make<void>();
        const asked = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<void>();
        const bStarted = yield* Deferred.make<void>();
        const releaseB = yield* Deferred.make<void>();
        const aStarted = yield* Deferred.make<void>();
        let aBeforeB: boolean | undefined;

        const { steps } = yield* drive({
          // a waits for c in the plan, so its report lands before its step begins.
          steps: [{ ...build("a"), needs: ["c"] }, build("b"), build("c", derivation("c"))],
          evaluator: true,
          buildSlots: 2,
          stateDir: state(),
          valid: (path) => path.endsWith(".drv"),
          cache: {
            has: (path) =>
              path === derivation("a").out
                ? Deferred.succeed(asked, undefined).pipe(
                    Effect.andThen(Deferred.await(answer)),
                    Effect.as(false),
                  )
                : Effect.succeed(false),
            publish: () => Effect.void,
            pin: () => Effect.succeed(false),
          },
          work: (name, _emit, _gate, job) =>
            job.evaluate !== undefined
              ? Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(finish)))
              : name === "c"
                ? Deferred.await(releaseC)
                : name === "a"
                  ? Deferred.succeed(aStarted, undefined)
                  : Deferred.succeed(bStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseB)),
                    ),
          result: (name, job) =>
            job.evaluate !== undefined
              ? { ...evaluated(["a", "b"]), uses: { a: ["b"] } }
              : name === "b"
                ? { _tag: "Died", message: "builder lost" }
                : undefined,
          meanwhile: Effect.gen(function* () {
            yield* Deferred.await(evaluating);
            const { reported: report } = yield* Reported;
            yield* report("app-2", { derivations: { a: derivation("a") }, uses: {} }, pool);
            yield* Deferred.succeed(releaseC, undefined);
            yield* Deferred.await(asked);
            yield* Deferred.succeed(finish, undefined);
            yield* Deferred.await(bStarted);
            yield* Deferred.succeed(answer, undefined);

            aBeforeB = Option.isSome(
              yield* Deferred.await(aStarted).pipe(Effect.timeoutOption("500 millis")),
            );
          }).pipe(
            Effect.ensuring(Deferred.succeed(releaseC, undefined)),
            Effect.ensuring(Deferred.succeed(answer, undefined)),
            Effect.ensuring(Deferred.succeed(releaseB, undefined)),
          ),
        });

        expect(aBeforeB).toBe(false);
        expect(steps.get("b")?.status).toBe("died");
        expect(steps.get("a")?.status).toBe("blocked");
      }),
  );

  it.live("ask the plan's uses again before a build's retry after an infrastructure failure", () =>
    Effect.gen(function* () {
      const evaluating = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const aStarted = yield* Deferred.make<void>();
      const releaseA = yield* Deferred.make<void>();
      const bStarted = yield* Deferred.make<void>();
      const releaseB = yield* Deferred.make<void>();
      let attempts = 0;

      const { steps } = yield* drive({
        steps: [build("a"), build("b")],
        evaluator: true,
        buildSlots: 2,
        stateDir: state(),
        valid: (path) => path.endsWith(".drv"),
        work: (name, _emit, _gate, job) =>
          job.evaluate !== undefined
            ? Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(finish)))
            : name === "b"
              ? Deferred.succeed(bStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseB)))
              : Effect.sync(() => {
                  attempts++;
                }).pipe(
                  Effect.andThen(Deferred.succeed(aStarted, undefined)),
                  Effect.andThen(Deferred.await(releaseA)),
                ),
        result: (name, job) =>
          job.evaluate !== undefined
            ? { ...evaluated(["a", "b"]), uses: { a: ["b"] } }
            : name === "b"
              ? { _tag: "Died", message: "builder lost" }
              : {
                  _tag: "Failed",
                  tag: "Infrastructure",
                  message: "builder could not be reached",
                  error: Values.encode({ cause: "builder could not be reached" }),
                  key: derivation("a").drv,
                },
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(evaluating);
          const { reported: report } = yield* Reported;
          // The worker got a before b, so a starts early, with no use.
          yield* report("app-2", { derivations: { a: derivation("a") }, uses: {} }, pool);
          yield* Deferred.await(aStarted);
          yield* Deferred.succeed(finish, undefined);
          // b starts once the result is in, which says a uses b.
          yield* Deferred.await(bStarted);
          yield* Deferred.succeed(releaseA, undefined);
        }).pipe(
          Effect.ensuring(Deferred.succeed(releaseA, undefined)),
          Effect.ensuring(
            Effect.sleep("500 millis").pipe(Effect.andThen(Deferred.succeed(releaseB, undefined))),
          ),
        ),
      });

      expect(attempts).toBe(1);
      expect(steps.get("b")?.status).toBe("died");
      expect(steps.get("a")?.status).toBe("blocked");
    }),
  );

  it.live("take back a build a restart left running, though the result added a use since", () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const evaluating = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const bStarted = yield* Deferred.make<void>();

      const { jobs, steps } = yield* drive({
        steps: [build("a", derivation("a")), build("b")],
        adoptedBuild: "a",
        adoptedEvaluations: ["b"],
        buildSlots: 2,
        stateDir: state(),
        valid: (path) => path.endsWith(".drv"),
        resume: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          yield* sql`update steps set status = 'running', started_at = 1, attempts = 1
            where run_id = 'app-2' and name = 'a'`;
        }),
        cache: {
          has: (path) =>
            path === derivation("a").out
              ? Deferred.succeed(checking, undefined).pipe(
                  Effect.andThen(Deferred.await(answer)),
                  Effect.as(false),
                )
              : Effect.succeed(false),
          publish: () => Effect.void,
          pin: () => Effect.succeed(false),
        },
        work: (name, _emit, _gate, job) =>
          job.evaluate !== undefined
            ? Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(finish)))
            : name === "b"
              ? Deferred.succeed(bStarted, undefined)
              : Effect.void,
        result: (name, job) =>
          job.evaluate !== undefined
            ? { ...evaluated(["a", "b"]), uses: { a: ["b"] } }
            : name === "b"
              ? { _tag: "Died", message: "builder lost" }
              : // An adopted worker's result comes from the worker, which says it passed.
                { _tag: "Passed", value: null, outputs: {}, key: null },
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(evaluating);
          // The result says a uses b while the restarted controller checks a's cache.
          yield* Deferred.await(checking);
          yield* Deferred.succeed(finish, undefined);
          yield* Deferred.await(bStarted);
          yield* Deferred.succeed(answer, undefined);
        }).pipe(Effect.ensuring(Deferred.succeed(answer, undefined))),
      });

      expect(jobs).toContain("a (adopted)");
      expect(steps.get("b")?.status).toBe("died");
      expect(steps.get("a")?.status).toBe("passed");
    }),
  );

  it.live("end the run without the report whose store stopped answering, which it refuses", () =>
    Effect.gen(function* () {
      const stateDir = state();
      const evaluating = yield* Deferred.make<void>();
      const checking = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      let stalls = 1;
      let ended: { readonly finished: boolean; readonly rooted: boolean } | undefined;
      let refused: Option.Option<ReadonlyArray<string>> | undefined;

      const { steps } = yield* drive({
        steps: [build("a")],
        evaluator: true,
        stateDir,
        reportLimit: "300 millis",
        valid: (path) => path === derivation("a").drv,
        // The store's first check of the derivation never answers, until the test ends, and its command
        // outlives even SIGKILL, as one in an uninterruptible wait does.
        beforeValidity: Effect.suspend(() =>
          stalls-- > 0
            ? Deferred.succeed(checking, undefined).pipe(
                Effect.andThen(Effect.uninterruptible(Deferred.await(answered))),
              )
            : Effect.void,
        ),
        work: (_name, _emit, _gate, job) =>
          job.evaluate === undefined
            ? Effect.void
            : Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(done))),
        result: (_name, job) => (job.evaluate === undefined ? undefined : evaluated(["a"])),
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(evaluating);

          const report = yield* Effect.forkChild(
            (yield* Reported).reported(
              "app-2",
              { derivations: { a: derivation("a") }, uses: {} },
              pool,
            ),
          );

          yield* Deferred.await(checking);
          // a takes its derivation from the result, builds, and the run ends.
          yield* Deferred.succeed(done, undefined);
          const sql = yield* SqlClient.SqlClient;
          const roots = join(stateDir, "derivations", "app-2");

          const finished = yield* sql<{
            finished_at: number | null;
          }>`select finished_at from runs where id = 'app-2'`.pipe(
            Effect.repeat({
              until: (rows) => (rows[0]?.finished_at ?? null) !== null && !existsSync(roots),
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeoutOption("3 seconds"),
            Effect.orDie,
          );

          ended = { finished: Option.isSome(finished), rooted: existsSync(roots) };
          yield* Deferred.succeed(answered, undefined);
          refused = yield* Fiber.join(report).pipe(Effect.timeoutOption("3 seconds"));
        }).pipe(Effect.ensuring(Deferred.succeed(answered, undefined))),
      });

      expect(ended).toEqual({ finished: true, rooted: false });
      expect(refused).toEqual(Option.some([]));
      expect(steps.get("a")?.status).toBe("passed");
    }),
  );

  it.live("answer a report in its time, rooting nothing in the run's own directory meanwhile", () =>
    Effect.gen(function* () {
      const stateDir = state();
      const evaluating = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      const stuck = yield* Deferred.make<void>();
      let reporting = false;
      let answer: Option.Option<ReadonlyArray<string>> | undefined;

      const { steps } = yield* drive({
        steps: [build("a")],
        evaluator: true,
        stateDir,
        reportLimit: "300 millis",
        valid: (path) => path === derivation("a").drv,
        // A root in the run's own directory never comes while the report runs.
        beforeRooting: (_drvs, link) =>
          reporting && dirname(link) === join(stateDir, "derivations", "app-2")
            ? Deferred.await(stuck)
            : Effect.void,
        work: (_name, _emit, _gate, job) =>
          job.evaluate === undefined
            ? Effect.void
            : Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(done))),
        result: (_name, job) => (job.evaluate === undefined ? undefined : evaluated(["a"])),
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(evaluating);
          reporting = true;

          const report = yield* Effect.forkChild(
            (yield* Reported).reported(
              "app-2",
              { derivations: { a: derivation("a") }, uses: {} },
              pool,
            ),
          );

          answer = yield* Fiber.join(report).pipe(Effect.timeoutOption("1 second"));
          reporting = false;
          yield* Deferred.succeed(stuck, undefined);
          yield* Deferred.succeed(done, undefined);
        }).pipe(Effect.ensuring(Deferred.succeed(stuck, undefined))),
      });

      expect(answer).toEqual(Option.some([derivation("a").drv]));
      expect(steps.get("a")?.status).toBe("passed");
    }),
  );

  it.live.each(["out of time", "whose worker went"] as const)(
    "keep the run, begun again, free of roots a report %s made once it gave up",
    (end) =>
      Effect.gen(function* () {
        const stateDir = state();
        const roots = join(stateDir, "derivations", "app-2");
        // The worker reported a derivation of a that the run's result doesn't keep.
        const reported = derivation("a", "1");
        const evaluating = yield* Deferred.make<void>();
        const rooting = yield* Deferred.make<void>();
        const rooted = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        const again = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<void>();
        let builds = 0;
        let left: ReadonlyArray<string> | undefined;

        const { steps } = yield* drive({
          steps: [build("a")],
          evaluator: true,
          stateDir,
          reportLimit: end === "out of time" ? "300 millis" : "1 minute",
          valid: (path) => path === derivation("a").drv || path === reported.drv,
          // The report's root comes only once the run began again, as from a command stuck past SIGKILL.
          beforeRooting: (drvs) =>
            drvs.includes(reported.drv)
              ? Deferred.succeed(rooting, undefined).pipe(Effect.andThen(Deferred.await(rooted)))
              : Effect.void,
          work: (_name, _emit, _gate, job) =>
            job.evaluate !== undefined
              ? Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(done)))
              : ++builds === 1
                ? Effect.void
                : Deferred.succeed(again, undefined).pipe(Effect.andThen(Deferred.await(ended))),
          // The first build's builder dies, so the run fails and begins again.
          result: (_name, job) =>
            job.evaluate !== undefined
              ? evaluated(["a"])
              : builds === 1
                ? { _tag: "Died", message: "builder lost" }
                : undefined,
          meanwhile: Effect.gen(function* () {
            yield* Deferred.await(evaluating);

            const report = yield* Effect.forkChild(
              (yield* Reported).reported("app-2", { derivations: { a: reported }, uses: {} }, pool),
            );

            yield* Deferred.await(rooting);

            if (end === "out of time") yield* Fiber.join(report);
            else yield* Fiber.interrupt(report);

            yield* Deferred.succeed(done, undefined);
            const sql = yield* SqlClient.SqlClient;

            yield* sql<{
              finished_at: number | null;
            }>`select finished_at from runs where id = 'app-2'`.pipe(
              Effect.repeat({
                until: (rows) => (rows[0]?.finished_at ?? null) !== null && !existsSync(roots),
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.timeout("3 seconds"),
              Effect.orDie,
            );

            yield* (yield* Runs).rerun("app-2").pipe(Effect.orDie);
            yield* Deferred.await(again).pipe(Effect.timeout("3 seconds"), Effect.orDie);
            yield* Deferred.succeed(rooted, undefined);
            const held = Effect.sync(() => links(roots).map((link) => readlinkSync(link)));

            // The late root shows, then goes with its report, while the run runs again.
            yield* held.pipe(
              Effect.repeat({
                until: (l) => l.includes(reported.drv),
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.timeoutOption("1 second"),
            );

            left = yield* held.pipe(
              Effect.repeat({
                until: (l) => !l.includes(reported.drv),
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.timeoutOption("2 seconds"),
              Effect.andThen(held),
            );
          }).pipe(
            Effect.ensuring(
              Deferred.succeed(rooted, undefined).pipe(
                Effect.andThen(Deferred.succeed(ended, undefined)),
              ),
            ),
          ),
        });

        expect(steps.get("a")?.status).toBe("passed");
        expect(left).toBeDefined();
        expect(left).not.toContain(reported.drv);
      }),
  );
});
