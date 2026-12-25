import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { vi } from "vite-plus/test";
import { thinNext } from "#/controller/Db.ts";
import * as Outputs from "#/controller/Outputs.ts";
import { retryable, RunsCore } from "#/controller/Runs.ts";
import * as Workflow from "#/controller/Workflow.ts";
import type { JobResult, PlannedStep } from "#/Protocol.ts";
import { drive, step, unused } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const task = (name: string, needs: ReadonlyArray<string> = []): PlannedStep => ({
  ...step,
  name,
  kind: "task",
  needs: [...needs],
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

/** An action, which takes an action slot, so it runs beside the tests' one task slot. */
const action = (name: string): PlannedStep => ({
  ...step,
  name,
  kind: "action",
  needs: [],
  detail: name,
  action: { deploy: false, secrets: [] },
});

const failed: JobResult = {
  _tag: "Failed",
  tag: "BuildFailed",
  message: "failed to start SSH connection",
  error: null,
  key: null,
};

/** Fails `name`'s first job, as a builder that dropped its connection would. */
const failingOnce = (name: string) => {
  let calls = 0;

  return (s: string) => (s === name && calls++ === 0 ? failed : undefined);
};

const statusOf = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [row] = yield* sql<{
      status: string;
    }>`select status from steps where run_id = 'app-2' and name = ${name}`;

    return row?.status;
  }).pipe(Effect.orDie);

const runOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    status: string;
    retries: number;
  }>`select status, retries from runs where id = 'app-2'`;

  return row!;
}).pipe(Effect.orDie);

const until = <A>(effect: Effect.Effect<A, never, SqlClient.SqlClient>, done: (a: A) => boolean) =>
  effect.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("10 millis") }),
    Effect.timeout("5 seconds"),
    Effect.orDie,
  );

const rerun = Effect.gen(function* () {
  const runs = yield* Workflow.Runs;

  return yield* runs.rerun("app-2").pipe(Effect.orDie);
});

describe("a rerun in place", () => {
  it("runs the failed steps and what they blocked again, downstream of each, and leaves what passed", () => {
    const steps = [
      { name: "a", status: "passed", spec: task("a") },
      { name: "b", status: "failed", spec: task("b") },
      { name: "c", status: "blocked", spec: task("c", ["b"]) },
      { name: "d", status: "blocked", spec: task("d", ["c"]) },
      { name: "e", status: "pending", spec: task("e", ["b", "a"]) },
      { name: "f", status: "skipped", spec: task("f", ["a"]) },
    ] as const;

    expect(retryable(steps)).toEqual(["b", "c", "d"]);
  });

  it.live(
    "of a run that ended runs its failed step and the step it blocked in the same run, which then passes",
    () =>
      Effect.gen(function* () {
        let retried: { readonly id: string } | undefined;
        let after: { readonly status: string; readonly retries: number } | undefined;

        const { status, jobs, steps } = yield* drive({
          steps: [task("a"), task("b"), task("c", ["b"]), task("d", ["a"])],
          result: failingOnce("b"),
          meanwhile: Effect.gen(function* () {
            yield* until(runOf, (r) => r.status === "failed");
            retried = yield* rerun;
            after = yield* until(runOf, (r) => r.status === "passed");
          }),
        });

        expect(status).toBe("passed");
        expect(retried?.id).toBe("app-2");
        expect(after?.retries).toBe(1);
        expect(jobs.filter((j) => j === "b")).toHaveLength(2);
        expect(jobs.filter((j) => j === "a" || j === "d").toSorted()).toEqual(["a", "d"]);
        expect(jobs.at(-1)).toBe("c");
        expect(steps.get("c")?.status).toBe("passed");
      }),
  );

  it.live(
    "of a run whose steps gave up their lists of files runs them as it would have before",
    () =>
      Effect.gen(function* () {
        const listed = (name: string, needs: ReadonlyArray<string> = []): PlannedStep => {
          const of = task(name, needs);

          return { ...of, task: { ...of.task!, inputs: [`${name}/src`, `${name}/test`] } };
        };

        const files = listed("files", ["b"]);

        const each = ["a", "b"].map((f) => ({
          file: `${f}.test.ts`,
          key: `key-${f}`,
          always: false,
        }));

        const steps = [listed("a"), listed("b"), { ...files, task: { ...files.task!, each } }];

        const run = (thinned: boolean) =>
          Effect.gen(function* () {
            const jobs: Array<unknown> = [];
            const fails = failingOnce("b");
            let sizes: ReadonlyArray<number> = [];

            const driven = yield* drive({
              steps,
              result: (name, job) => {
                jobs.push({ name, shard: job.shard, files: job.files, inputs: job.inputs });

                return fails(name);
              },
              meanwhile: Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;

                const specs = sql<{
                  spec: string;
                }>`select spec from steps where run_id = 'app-2' order by position`.pipe(
                  Effect.map((rows) => rows.map((r) => r.spec)),
                  Effect.orDie,
                );

                yield* until(runOf, (r) => r.status === "failed");
                const before = yield* specs;

                // Two days later.
                if (thinned) {
                  yield* thinNext(Date.now() + 2 * 86_400_000).pipe(Effect.orDie);
                  sizes = (yield* specs).map((s, i) => before[i]!.length - s.length);
                }

                yield* rerun;
                expect(yield* specs).toEqual(before);
                yield* until(runOf, (r) => r.status === "passed");
              }),
            });

            const keys = [...driven.steps].map(([name, s]) => [name, s.status, s.key]);

            return { jobs, keys, sizes };
          });

        const asBefore = yield* run(false);
        const after = yield* run(true);
        expect(after.jobs).toEqual(asBefore.jobs);
        expect(after.keys).toEqual(asBefore.keys);
        expect(after.sizes.every((size) => size > 0)).toBe(true);
      }),
  );

  it.live(
    "while the run goes on starts the failed step at once, and a dependent that hadn't started waits for it",
    () =>
      Effect.gen(function* () {
        let slowEnded = false;
        let againBeforeSlowEnded: boolean | undefined;
        let bJobs = 0;
        let retries: number | undefined;

        const { status, jobs, steps, history, statuses } = yield* drive({
          steps: [action("slow"), task("b"), task("c", ["b", "slow"])],
          result: (s) => (s === "b" && bJobs === 1 ? failed : undefined),
          work: (s) =>
            s === "slow"
              ? Effect.sleep("600 millis").pipe(
                  Effect.andThen(Effect.sync(() => void (slowEnded = true))),
                )
              : s === "b"
                ? Effect.suspend(() => {
                    bJobs++;

                    if (bJobs === 1) return Effect.void;
                    againBeforeSlowEnded = !slowEnded;

                    // b's second job outlasts slow, so c is ready to run while b still runs again.
                    return Effect.sleep("1200 millis");
                  })
                : Effect.void,
          meanwhile: Effect.gen(function* () {
            yield* until(statusOf("b"), (s) => s === "failed");
            yield* rerun;
            retries = (yield* until(runOf, (r) => r.status === "passed")).retries;
          }),
        });

        expect(status).toBe("passed");
        expect(againBeforeSlowEnded).toBe(true);
        expect(jobs.filter((j) => j === "c")).toHaveLength(1);
        expect(steps.get("c")?.status).toBe("passed");
        // Waiting, c never settled blocked, which the driver would have had to run again.
        expect(retries).toBe(1);
        expect(history).toContain("calder: failure: failed: b; 2 steps left");
        expect(history.indexOf("calder: failure: failed: b; 2 steps left")).toBeLessThan(
          history.indexOf("calder: pending: running again: b"),
        );
        expect(statuses.get("calder")).toMatch(/^success/);
      }),
  );

  it.live("refuses a run that still goes on with nothing failed yet", () =>
    Effect.gen(function* () {
      let refused: string | undefined;
      yield* drive({
        steps: [task("slow")],
        work: () => Effect.sleep("300 millis"),
        meanwhile: Effect.gen(function* () {
          yield* until(statusOf("slow"), (s) => s === "running");
          const runs = yield* Workflow.Runs;
          refused = yield* runs.rerun("app-2").pipe(
            Effect.flip,
            Effect.map((e) => e.message),
            Effect.orElseSucceed(() => "it reran"),
          );
        }),
      });
      expect(refused).toContain("nothing of app-2 failed so far");
    }),
  );

  it.live(
    "of a step whose row ended while its attempt still reports it waits for that attempt, so its failure lands before the retry",
    () =>
      Effect.gen(function* () {
        const { status, history } = yield* drive({
          steps: [task("b"), task("c", ["b"])],
          result: failingOnce("b"),
          // Gitea takes a while to take b's failure, which the step reports after its row ended.
          statusDelay: (context, state) =>
            context === "calder/b" && state === "failure" ? 300 : undefined,
          meanwhile: Effect.gen(function* () {
            yield* until(statusOf("b"), (s) => s === "failed");
            yield* rerun;
            yield* until(runOf, (r) => r.status === "passed");
          }),
        });

        expect(status).toBe("passed");
        const ofB = history.filter((h) => h.startsWith("calder/b: "));
        expect(ofB.indexOf("calder/b: pending: runs again")).toBeGreaterThan(
          ofB.findIndex((h) => h.startsWith("calder/b: failure")),
        );
        expect(ofB.at(-1)).toMatch(/^calder\/b: success/);
      }),
  );

  it.live(
    "asks again whether a build's output exists, which came since its first attempt was blocked",
    () =>
      Effect.gen(function* () {
        const b: PlannedStep = {
          ...step,
          name: "b",
          kind: "build",
          needs: ["a"],
          detail: "checks.x86_64-linux.b",
          build: {
            attr: "checks.x86_64-linux.b",
            drv: "/nix/store/00000000000000000000000000000000-b.drv",
            out: "/nix/store/00000000000000000000000000000000-b",
            system: "x86_64-linux",
          },
        };

        let cached = false;
        let as = 0;
        const again = yield* Deferred.make<void>();
        const ends = yield* Deferred.make<void>();

        const { status } = yield* drive({
          steps: [task("a"), b, action("x")],
          result: failingOnce("a"),
          cache: { has: () => Effect.sync(() => cached), publish: () => Effect.void, pin: unused },
          // a's second job runs until b settled; x keeps the run going, so its driver retries in place.
          work: (name) =>
            name === "a" && as++ > 0
              ? Deferred.await(again)
              : name === "x"
                ? Deferred.await(ends)
                : Effect.void,
          meanwhile: Effect.gen(function* () {
            yield* until(statusOf("b"), (s) => s === "blocked");
            cached = true;
            yield* rerun;
            yield* until(statusOf("b"), (s) => s === "passed" || s === "reused");
            yield* Deferred.succeed(again, undefined);
            yield* Deferred.succeed(ends, undefined);
            yield* until(runOf, (r) => r.status === "passed");
          }),
        });

        expect(status).toBe("passed");
      }),
  );

  it.live("that the driver makes itself neither counts as a retry nor tells Gitea", () =>
    Effect.gen(function* () {
      let retries: number | undefined;

      const { statuses } = yield* drive({
        steps: [task("b")],
        result: () => failed,
        meanwhile: Effect.gen(function* () {
          yield* until(runOf, (r) => r.status === "failed");
          const core = yield* RunsCore;
          yield* core.retry("app-2", "a test", { only: ["b"], quiet: true });
          retries = (yield* runOf).retries;
          // No driver runs b again here; the run ends as it was.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`update runs set status = 'failed' where id = 'app-2'`.pipe(Effect.orDie);
        }),
      });

      expect(retries).toBe(0);
      expect(statuses.get("calder/b")).toMatch(/^failure/);
    }),
  );

  it.live(
    "runs the steps it reset again when whoever asked for it goes away while Gitea is slow to hear of it",
    () =>
      Effect.gen(function* () {
        const { status, jobs } = yield* drive({
          steps: [task("b")],
          result: failingOnce("b"),
          statusDelay: (_context, _state, description) =>
            description === "runs again" ? 300 : undefined,
          meanwhile: Effect.gen(function* () {
            yield* until(runOf, (r) => r.status === "failed");
            // The CLI's connection drops while the rerun waits for Gitea.
            const asked = yield* Effect.forkChild(rerun);
            yield* Effect.sleep("50 millis");
            yield* Fiber.interrupt(asked);
            yield* until(runOf, (r) => r.status === "passed");
          }),
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["b", "b"]);
      }),
  );
});

describe("a task's keepOutputs", () => {
  const packaged = (keepOutputs?: number): PlannedStep => {
    const plain = task("package");

    return {
      ...plain,
      task: {
        ...plain.task!,
        outputs: ["release"],
        ...(keepOutputs === undefined ? {} : { keepOutputs }),
      },
    };
  };

  it.live.each([
    { who: "the default branch's run", event: { _tag: "Push", branch: "main" }, pr: 0 },
    {
      who: "a pull request's run",
      event: { _tag: "PullRequest", number: 7, base: "main", head: "feature" },
      pr: 7,
    },
    { who: "another branch's run", event: { _tag: "Push", branch: "topic" }, pr: null },
  ] as const)("of $who is noted as it passes, until its pipeline says nothing", ({ event, pr }) =>
    Effect.gen(function* () {
      const limits = (keepOutputs?: number) =>
        Effect.gen(function* () {
          const { status, read } = yield* drive({
            event,
            steps: [packaged(keepOutputs)],
            result: () => ({
              _tag: "Passed",
              value: null,
              outputs: { release: "/nix/store/0pnbk1rns4wk6azih0kcz7136aid5x6f-release" },
              key: null,
            }),
            // What an earlier run said.
            seed: Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`insert into output_limits (project, step, pr, keep, run) values ('app', 'package', ${pr ?? 0}, 5, 1)`;
            }),
            read: Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;

              return yield* sql`select pr, keep from output_limits`;
            }),
          });

          expect(status).toBe("passed");

          return read;
        });

      expect(yield* limits(1000)).toEqual([{ pr: pr ?? 0, keep: pr === null ? 5 : 1000 }]);
      expect(yield* limits()).toEqual([{ pr: pr ?? 0, keep: pr === null ? 5 : null }]);
    }),
  );
});

describe("a rerun in place of a step that reads a build", () => {
  const lost = "/nix/store/0pnbk1rns4wk6azih0kcz7136aid5x6f-studienbuch-bundle";
  // The runtime running this test lives in the store, so this store holds it.
  const held = realpathSync(process.execPath).split("/").slice(0, 4).join("/");

  const bundle = (out: string): PlannedStep => ({
    ...step,
    name: "bundle",
    kind: "build",
    needs: [],
    detail: "packages.bundle",
    build: { attr: "packages.bundle", drv: `${out}.drv`, out, system: null },
  });

  const preview = task("preview", ["bundle"]);

  /**
   * Drives a run whose bundle `out` was in the binary cache and whose preview failed, then reruns it, after the
   * cache dropped the bundle too if `forget` says so. Returns how it ended, and whether the preview's last job
   * found the bundle: publishing it signs what this store holds, which it substitutes from the cache first.
   */
  /**
   * `rootable` says whether `nix-store --realise` without substituting finds the bundle valid, as it does unless
   * the nightly collection deletes it between the rerun's check and its root.
   */
  const rerunAfter = (
    out: string,
    forget: { readonly cache: boolean; readonly rootable?: boolean },
  ) =>
    Effect.gen(function* () {
      const stateDir = mkdtempSync(join(tmpdir(), "calder-rerun-"));
      let cached = true;
      let built = false;
      let previews = 0;
      let found: boolean | undefined;

      const driven = yield* drive({
        steps: [bundle(out), preview],
        stateDir,
        cache: {
          has: (path) => Effect.succeed(path === out && cached),
          publish: () => Effect.void,
          pin: unused,
        },
        valid: (path) => path === out && out === held && forget.rootable !== false,
        value: (s) => (s === "bundle" ? out : null),
        work: (s) =>
          Effect.sync(() => {
            if (s === "bundle") built = true;
          }),
        result: (s) => {
          if (s !== "preview") return undefined;
          previews++;

          if (previews === 1)
            return {
              _tag: "Failed",
              tag: "Exit",
              message: "3 previews are running (pr-102, pr-103, pr-106)",
              error: null,
              key: null,
            };
          found = built || cached || out === held;

          return found
            ? undefined
            : {
                _tag: "Died",
                message: `publishing ${out} failed: nix-cache-sign: not all paths are valid`,
              };
        },
        meanwhile: Effect.gen(function* () {
          yield* until(runOf, (r) => r.status === "failed");

          // srv-2's nightly collection, and maybe the cache's, dropped the bundle between the run and its rerun.
          if (forget.cache) cached = false;
          yield* rerun;
          yield* until(runOf, (r) => r.status !== "running" && r.retries === 1);
        }),
      });

      return { ...driven, found, stateDir };
    });

  const realises = (commands: ReadonlyArray<ReadonlyArray<string>>, out: string) =>
    commands.filter((c) => c[0] === "nix-store" && c.includes("--realise") && c.at(-1) === out);

  it.live(
    "builds a kept build again whose output left this store and the binary cache, before the step that reads it",
    () =>
      Effect.gen(function* () {
        const { status, jobs, found, steps } = yield* rerunAfter(lost, { cache: true });
        expect(found).toBe(true);
        expect(status).toBe("passed");
        expect(jobs).toEqual(["preview", "bundle", "preview"]);
        expect(steps.get("bundle")?.status).toBe("passed");
      }),
  );

  it.live(
    "puts a kept build this store lost back without fetching it, and its step takes what the binary cache still has",
    () =>
      Effect.gen(function* () {
        const { status, jobs, history, commands, steps } = yield* rerunAfter(lost, {
          cache: false,
        });

        expect(status).toBe("passed");
        expect(history).toContain("calder/bundle: pending: runs again");
        expect(steps.get("bundle")?.status).toBe("reused");
        expect(jobs).toEqual(["preview", "preview"]);
        // The rerun itself asks no substituter, which can take minutes.
        expect(realises(commands, lost)).toEqual([]);
      }),
  );

  it.live(
    "roots a kept build's output that this store still holds again, for the reopened run",
    () =>
      Effect.gen(function* () {
        const { status, jobs, history, commands, stateDir } = yield* rerunAfter(held, {
          cache: false,
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["preview", "preview"]);
        expect(history).not.toContain("calder/bundle: pending: runs again");

        // Once as the run took the bundle, and again for the reopened run, since the first root went with the run.
        const root = [
          "nix-store",
          "--option",
          "substitute",
          "false",
          "--add-root",
          join(stateDir, "derivations", "app-2", basename(held)),
          "--realise",
          held,
        ];

        expect(realises(commands, held)).toEqual([root, root]);
      }),
  );

  it.live(
    "puts a kept build back that left this store between the rerun's check and its root",
    () =>
      Effect.gen(function* () {
        const { status, jobs, history } = yield* rerunAfter(held, {
          cache: false,
          rootable: false,
        });

        expect(status).toBe("passed");
        expect(history).toContain("calder/bundle: pending: runs again");
        // The cache still has it, so the bundle's step takes it from there instead of building.
        expect(jobs).toEqual(["preview", "preview"]);
      }),
  );

  it.live(
    "leaves a lost build alone that a task running again only runs after, since the task doesn't read it",
    () =>
      Effect.gen(function* () {
        let cached = true;
        let deploys = 0;
        // `afterEnded: [bundle]`: the deploy goes after the bundle ended, whatever its outcome, and reads nothing of it.
        const deploy: PlannedStep = { ...task("deploy"), exits: ["bundle"] };

        const { status, jobs, history } = yield* drive({
          steps: [bundle(lost), deploy],
          cache: {
            has: (path) => Effect.succeed(path === lost && cached),
            publish: () => Effect.void,
            pin: unused,
          },
          value: (s) => (s === "bundle" ? lost : null),
          result: (s) => (s === "deploy" && deploys++ === 0 ? failed : undefined),
          meanwhile: Effect.gen(function* () {
            yield* until(runOf, (r) => r.status === "failed");
            cached = false;
            yield* rerun;
            yield* until(runOf, (r) => r.status !== "running" && r.retries === 1);
          }),
        });

        expect(status).toBe("passed");
        expect(jobs).toEqual(["deploy", "deploy"]);
        expect(history).not.toContain("calder/bundle: pending: runs again");
      }),
  );

  // Such as a release's last step, run again after its package's `keepOutputs`.
  it.live.each([
    { what: "runs a task again whose output left this store", out: lost, again: true },
    { what: "keeps a task's output that this store still holds", out: held, again: false },
  ])("$what, before the step that reads it", ({ out, again }) =>
    Effect.gen(function* () {
      let publishes = 0;
      const packaged = task("package");

      const { status, jobs } = yield* drive({
        steps: [
          { ...packaged, task: { ...packaged.task!, outputs: ["release"] } },
          {
            ...step,
            name: "package.release",
            kind: "output",
            needs: ["package"],
            detail: "release",
            output: { task: "package", output: "release" },
          },
          task("publish", ["package.release"]),
        ],
        valid: (path) => path === out && out === held,
        result: (s) =>
          s === "package"
            ? { _tag: "Passed", value: null, outputs: { release: out }, key: null }
            : publishes++ === 0
              ? failed
              : undefined,
        meanwhile: Effect.gen(function* () {
          yield* until(runOf, (r) => r.status === "failed");
          yield* rerun;
          yield* until(runOf, (r) => r.status !== "running" && r.retries === 1);
        }),
      });

      expect(status).toBe("passed");
      expect(jobs).toEqual(["package", "publish", ...(again ? ["package"] : []), "publish"]);
    }),
  );

  it.live(
    "reopens a run between two looks of the output sweep, and roots what it keeps again",
    () =>
      Effect.gen(function* () {
        const stateDir = mkdtempSync(join(tmpdir(), "calder-rerun-"));
        let deploys = 0;
        const packaged = task("package");

        const { status, jobs, commands } = yield* drive({
          // The deploy doesn't read the package.
          steps: [
            { ...packaged, task: { ...packaged.task!, outputs: ["release"] } },
            task("deploy"),
          ],
          stateDir,
          result: (s) =>
            s === "package"
              ? { _tag: "Passed", value: null, outputs: { release: held }, key: null }
              : deploys++ === 0
                ? failed
                : undefined,
          meanwhile: Effect.gen(function* () {
            yield* until(runOf, (r) => r.status === "failed");

            const again = yield* Outputs.rooting.withPermits(1000)(
              Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(rerun);
                yield* Effect.sleep("200 millis");
                expect((yield* runOf).status).toBe("failed");

                return fiber;
              }),
            );

            yield* Fiber.join(again);
            yield* until(runOf, (r) => r.status !== "running" && r.retries === 1);
          }),
        });

        expect(status).toBe("passed");
        expect(jobs.filter((j) => j === "package")).toHaveLength(1);
        // Once as the package passed, and again for the reopened run, without asking the network. No command here makes
        // the link.
        const root = join(stateDir, "gcroots", basename(held));
        const roots = realises(commands, held).filter((c) => c.includes(root));
        expect(roots.map((c) => c.includes("substitute"))).toEqual([false, true]);
      }),
  );

  it.live(
    "roots again what a shard that passed before left, which the sweep may have let go of",
    () =>
      Effect.gen(function* () {
        const stateDir = mkdtempSync(join(tmpdir(), "calder-shards-"));
        const packaged = task("package");

        const { jobs, commands } = yield* drive({
          steps: [{ ...packaged, task: { ...packaged.task!, shards: 2, outputs: ["release"] } }],
          stateDir,
          result: (_, job) =>
            job.shard?.index === 1
              ? { _tag: "Passed", value: null, outputs: { release: held }, key: null }
              : failed,
          meanwhile: Effect.gen(function* () {
            yield* until(runOf, (r) => r.status === "failed");
            yield* rerun;
            yield* until(runOf, (r) => r.status === "failed" && r.retries === 1);
          }),
        });

        // The first shard ran once, and the second failed both times.
        expect(jobs).toHaveLength(3);
        expect(realises(commands, held)).toHaveLength(2);
      }),
  );

  it.live("takes all outputs of a task that runs again from the same run of it", () =>
    Effect.gen(function* () {
      let packages = 0;
      let publishes = 0;
      const packaged = task("package");
      const again = "/nix/store/1pnbk1rns4wk6azih0kcz7136aid5x6f-again";

      const output = (name: string): PlannedStep => ({
        ...step,
        name: `package.${name}`,
        kind: "output",
        needs: ["package"],
        detail: name,
        output: { task: "package", output: name },
      });

      const { status, steps } = yield* drive({
        steps: [
          { ...packaged, task: { ...packaged.task!, outputs: ["app", "map"] } },
          output("app"),
          output("map"),
          task("publish", ["package.app", "package.map"]),
        ],
        // The map of the first package is still here, its app isn't.
        valid: (path) => path === held,
        result: (s) =>
          s === "package"
            ? {
                _tag: "Passed",
                value: null,
                outputs: packages++ === 0 ? { app: lost, map: held } : { app: again, map: again },
                key: null,
              }
            : publishes++ === 0
              ? failed
              : undefined,
        meanwhile: Effect.gen(function* () {
          yield* until(runOf, (r) => r.status === "failed");
          yield* rerun;
          yield* until(runOf, (r) => r.status !== "running" && r.retries === 1);
        }),
      });

      expect(status).toBe("passed");
      expect(["package.app", "package.map"].map((s) => steps.get(s)?.value?.text)).toEqual([
        again,
        again,
      ]);
    }),
  );
});
