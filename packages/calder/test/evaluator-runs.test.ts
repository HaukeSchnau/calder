import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Evaluators from "#/Evaluators.ts";
import { appAttr, type Job, type JobResult, type PlannedStep } from "#/Protocol.ts";
import { RunsCore } from "#/controller/Runs.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const derivation = (name: string) => ({
  drv: `/nix/store/00000000000000000000000000000000-${name}.drv`,
  out: `/nix/store/00000000000000000000000000000000-${name}`,
  system: "aarch64-linux",
});

const deferred = (name: string): PlannedStep => ({
  ...step,
  name,
  kind: "build",
  needs: [],
  detail: `checks.aarch64-linux.${name}`,
  build: { attr: `checks.aarch64-linux.${name}`, drv: null, out: null, system: null },
});

/** What an evaluation of `srv-1` returns, with the footprint it recorded. */
const evaluated: JobResult = {
  _tag: "Evaluated",
  derivations: { "srv-1": derivation("srv-1") },
  tooLarge: {},
  uses: {},
  recorded: {
    footprints: [{ id: "1", revision: "a".repeat(40), entries: [["flake.nix", "blob"]] }],
    evaluations: [
      {
        attr: "checks.aarch64-linux.srv-1",
        footprint: "1",
        count: 1,
        digest: "d",
        derivation: derivation("srv-1"),
      },
    ],
  },
} as unknown as JobResult;

const pullRequest = {
  _tag: "PullRequest",
  number: 7,
  head: "feature",
  base: "main",
  fork: false,
} as const;

describe("evaluating a run's builds with an evaluator agent connected", () => {
  it.live("goes to the agent for a trusted run, whose derivations then build here", () =>
    Effect.gen(function* () {
      let sent: Extract<Job, { _tag: "Step" }> | undefined;

      const { status, jobs, evaluations } = yield* drive({
        steps: [deferred("srv-1")],
        evaluator: true,
        valid: () => true,
        result: (_step, job) => {
          if (job.evaluate === undefined) return undefined;
          sent = job;

          return evaluated;
        },
      });

      expect(status).toBe("passed");
      expect(evaluations).toEqual(["srv-1 evaluates"]);
      expect(jobs).toEqual(["srv-1 evaluates", "srv-1"]);
      // The flake's forge inputs come from the controller's mirrors, through its git endpoint.
      expect(sent?.run.mirrors).toEqual({
        "ssh://git@gitea.test/schnau/lib.git": "http://calder.test/git/lib.git",
      });
      expect(sent?.run.mirror).toBe("http://calder.test/git/app.git");
    }),
  );

  it.live(
    "goes to an agent's pull-request sandbox for a same-repo pull request, whose records count for pull requests only",
    () =>
      Effect.gen(function* () {
        const { evaluations, records, trusted, pools } = yield* drive({
          steps: [deferred("srv-1")],
          event: pullRequest,
          evaluator: true,
          valid: () => true,
          result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
        });

        expect(evaluations).toEqual(["srv-1 evaluates"]);
        expect(pools.get("srv-1")).toBe("pr");
        // The pull request's tasks run as the evaluation's user there, so a trusted run doesn't take them.
        expect(records).toEqual([{ attr: "checks.aarch64-linux.srv-1", trust: "pr" }]);
        expect(trusted?.evaluations ?? []).toEqual([]);
      }),
  );

  it.live("goes to an agent's forks' sandbox for a fork's pull request", () =>
    Effect.gen(function* () {
      let sent: Extract<Job, { _tag: "Step" }> | undefined;

      const { evaluations, jobs, pools } = yield* drive({
        steps: [deferred("srv-1")],
        event: { ...pullRequest, fork: true },
        evaluator: true,
        valid: () => true,
        result: (_step, job) => {
          if (job.evaluate === undefined) return undefined;
          sent = job;

          return evaluated;
        },
      });

      expect(evaluations).toEqual(["srv-1 evaluates"]);
      expect(jobs).toEqual(["srv-1 evaluates", "srv-1"]);
      expect(pools.get("srv-1")).toBe("fork");
      // The default branch's flake.lock says which other repositories it reads, not the fork's.
      expect(Object.values(sent?.run.mirrors ?? {})).toEqual([
        "http://calder.test/git/trusted.git",
      ]);
    }),
  );

  it.live(
    "sizes an evaluation by what one evaluator of the last ones held, at most all it may",
    () =>
      Effect.gen(function* () {
        const GiB = 1024 ** 3;

        const first = yield* drive({
          steps: [deferred("srv-1")],
          evaluator: true,
          valid: () => true,
          result: (_step, job) =>
            job.evaluate === undefined ? undefined : { ...evaluated, peak: 3 * GiB },
        });

        expect(first.evaluationMemory).toEqual([Evaluators.memory]);
        expect(first.peaks).toEqual([{ project: "app", run_id: "app-2", peak: 3 * GiB }]);

        const next = yield* drive({
          steps: [deferred("srv-1")],
          evaluator: true,
          valid: () => true,
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`insert into evaluation_peaks (project, run_id, peak, finished_at)
              values ('app', 'app-0', ${4 * GiB}, 1), ('app', 'app-1', ${2 * GiB}, 2),
                ('other', 'other-1', ${9 * GiB}, 3)`;
          }),
          result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
        });

        expect(next.evaluationMemory).toEqual([4 * GiB]);

        // Peaks from before compatibility 12 count all of an evaluation's evaluators, as fleet's 12.3 GiB did.
        const older = yield* drive({
          steps: [deferred("srv-1")],
          evaluator: true,
          valid: () => true,
          seed: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`insert into evaluation_peaks (project, run_id, peak, finished_at)
              values ('app', 'app-0', ${12.3 * GiB}, 1), ('app', 'app-1', ${2 * GiB}, 2)`;
          }),
          result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
        });

        expect(older.evaluationMemory).toEqual([Evaluators.memory]);
      }),
  );

  it.live("keeps a same-repo pull request's records its own when it evaluated here", () =>
    Effect.gen(function* () {
      const { records } = yield* drive({
        steps: [deferred("srv-1")],
        event: pullRequest,
        result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
      });

      expect(records).toEqual([{ attr: "checks.aarch64-linux.srv-1", trust: "pr" }]);
    }),
  );

  it.live(
    "of a same-repo pull request gives a trusted run of its tree the builds it evaluated, like the plan's own evaluations",
    () =>
      Effect.gen(function* () {
        const { plan } = yield* drive({
          steps: [deferred("srv-1")],
          event: pullRequest,
          plan: { trusted: [appAttr] },
          result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
        });

        expect(plan.trusted).toEqual(["checks.aarch64-linux.srv-1", appAttr]);
      }),
  );

  it.live(
    "of a run whose branch stopped being the default runs in the run's pool, records nothing and leaves a plan no run takes",
    () =>
      Effect.gen(function* () {
        const { status, read } = yield* drive({
          steps: [deferred("srv-1")],
          // It planned while main was the default branch, which trunk is now.
          project: { defaultBranch: "trunk" },
          result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
          read: Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`select (select count(*) from evaluations) as records,
              (select provenance from run_plans where run_id = 'app-2') as plan`,
          ),
        });

        expect(status).toBe("passed");
        expect(read).toEqual([{ records: 0, plan: "trusted" }]);
      }),
  );

  it.live(
    "of a run that planned before plans carried their pool gives the plan the run's pool now",
    () =>
      Effect.gen(function* () {
        const { read } = yield* drive({
          steps: [deferred("srv-1")],
          // main isn't the default branch now, so it evaluates in the trusted pool.
          project: { defaultBranch: "trunk" },
          resume: Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`update run_plans set provenance = null where run_id = 'app-2'`,
          ),
          result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
          read: Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`select provenance from run_plans where run_id = 'app-2'`,
          ),
        });

        // Once main is the default again, what it evaluated still counts as a push of another branch's.
        expect(read).toEqual([{ provenance: "trusted" }]);
      }),
  );

  it.live(
    "of a run that planned before plans carried their pool leaves it without one when it evaluates as the default branch's",
    () =>
      Effect.gen(function* () {
        const { read } = yield* drive({
          steps: [deferred("srv-1")],
          resume: Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`update run_plans set provenance = null where run_id = 'app-2'`,
          ),
          result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
          read: Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`select provenance from run_plans where run_id = 'app-2'`,
          ),
        });

        // main may not have been the default branch when it planned: its pool stays the one the default branch decides.
        expect(read).toEqual([{ provenance: null }]);
      }),
  );

  it.live("keeps an adopted evaluation's records as of the pool its worker ran in", () =>
    Effect.gen(function* () {
      const { read } = yield* drive({
        steps: [deferred("srv-1")],
        // Its worker started while main was the default branch, which trunk is now.
        project: { defaultBranch: "trunk" },
        evaluator: true,
        adoptedEvaluations: ["srv-1"],
        valid: () => true,
        result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
        read: Effect.flatMap(SqlClient.SqlClient, (sql) => sql`select provenance from evaluations`),
      });

      expect(read).toEqual([{ provenance: "default-branch" }]);
    }),
  );

  it.live("evaluates here when the agent's derivations didn't reach this store", () =>
    Effect.gen(function* () {
      const { status, jobs, evaluations, records } = yield* drive({
        steps: [deferred("srv-1")],
        evaluator: true,
        valid: () => false,
        result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
      });

      expect(status).toBe("passed");
      expect(evaluations).toEqual(["srv-1 evaluates"]);
      expect(jobs).toEqual(["srv-1 evaluates", "srv-1 evaluates", "srv-1"]);
      // The local evaluation's records are the run's: a push to main is trusted either way.
      expect(records.map((r) => r.trust)).toEqual(["trusted"]);
    }),
  );

  it.live("tries the agent once more when its evaluation died, before evaluating here", () =>
    Effect.gen(function* () {
      const where: Array<string> = [];

      const { status, jobs } = yield* drive({
        steps: [deferred("srv-1")],
        event: pullRequest,
        evaluator: true,
        valid: () => true,
        result: (_step, job) => {
          if (job.evaluate === undefined) return undefined;
          where.push(job.run.flake === "" ? "agent" : "here");

          return where.length === 1
            ? { _tag: "Died", message: "pushing the derivations to the controller's store failed" }
            : evaluated;
        },
      });

      expect(status).toBe("passed");
      expect(where).toEqual(["agent", "agent"]);
      expect(jobs).toEqual(["srv-1 evaluates", "srv-1 evaluates", "srv-1"]);
    }),
  );

  it.live("evaluates here at once when no evaluator agent took it", () =>
    Effect.gen(function* () {
      const where: Array<string> = [];

      const { status } = yield* drive({
        steps: [deferred("srv-1")],
        evaluator: true,
        valid: () => true,
        placed: (_step, job) => job.evaluate === undefined || job.run.flake !== "",
        result: (_step, job) => {
          if (job.evaluate === undefined) return undefined;
          where.push(job.run.flake === "" ? "agent" : "here");

          return job.run.flake === ""
            ? { _tag: "Lost", message: "no agent could evaluate it" }
            : evaluated;
        },
      });

      expect(status).toBe("passed");
      expect(where).toEqual(["agent", "here"]);
    }),
  );

  it.live("never starts for a plan with an attribute path that could be Nix code", () =>
    Effect.gen(function* () {
      const injected = {
        ...deferred("srv-1"),
        build: {
          attr: 'checks.aarch64-linux.srv-1 or { drvPath = "/nix/store/forged.drv"; }',
          drv: null,
          out: null,
          system: null,
        },
      };

      const { status, jobs } = yield* drive({
        steps: [injected],
        unplanned: true,
        event: pullRequest,
        evaluator: true,
      });

      expect(status).toBe("errored");
      expect(jobs).toEqual(["plan"]);
    }),
  );

  it.live(
    "evaluates here what the agent couldn't, such as an import from another system's build, all of it under the run's trust",
    () =>
      Effect.gen(function* () {
        const asked: Array<{
          readonly where: string;
          readonly builds: ReadonlyArray<string>;
          readonly planned: ReadonlyArray<string>;
        }> = [];

        const { status, jobs, evaluations, records, steps } = yield* drive({
          steps: [deferred("srv-1"), deferred("mbp"), deferred("throws")],
          event: pullRequest,
          evaluator: true,
          valid: () => true,
          result: (_step, job) => {
            if (job.evaluate === undefined) return undefined;
            const where = job.run.flake === "" ? "agent" : "here";
            asked.push({
              where,
              builds: job.evaluate.builds.map((b) => b.name),
              planned: job.evaluate.planned.map((p) => p.name),
            });

            const recorded = (attr: string) => ({
              footprints: [
                { id: "1", revision: "a".repeat(40), entries: [["flake.nix", "read"] as const] },
              ],
              evaluations: [{ attr, footprint: "1", count: 1, digest: "d", derivation: null }],
            });

            return where === "agent"
              ? {
                  _tag: "Evaluated",
                  derivations: { "srv-1": derivation("srv-1"), mbp: null, throws: null },
                  tooLarge: {},
                  uses: {},
                  errors: { mbp: "a 'aarch64-darwin' with features {} is required to build it" },
                  recorded: recorded("checks.aarch64-linux.srv-1"),
                }
              : {
                  _tag: "Evaluated",
                  derivations: { mbp: derivation("mbp") },
                  tooLarge: {},
                  uses: { mbp: ["srv-1"] },
                  recorded: recorded("checks.aarch64-linux.mbp"),
                };
          },
        });

        // The build that threw, which tryEval caught on the agent, isn't evaluated again with the others.
        expect(status).toBe("failed");
        expect(steps.get("throws")?.status).toBe("failed");
        expect(asked).toEqual([
          { where: "agent", builds: ["srv-1", "mbp", "throws"], planned: [] },
          { where: "here", builds: ["mbp"], planned: ["srv-1"] },
          // Its step then evaluates it alone, here, as any build left without a derivation does.
          { where: "here", builds: ["throws"], planned: [] },
        ]);
        expect(evaluations).toEqual(["srv-1 evaluates"]);
        expect(jobs.filter((j) => !j.endsWith("evaluates")).toSorted()).toEqual(["mbp", "srv-1"]);
        expect(steps.get("throws")?.error?.tag).toBe("EvaluationFailed");
        expect(steps.get("mbp")?.needs).toEqual(["srv-1"]);
        // The fake's evaluations here all record mbp, the alone one of `throws` too.
        expect(records).toEqual([
          { attr: "checks.aarch64-linux.srv-1", trust: "pr" },
          { attr: "checks.aarch64-linux.mbp", trust: "pr" },
          { attr: "checks.aarch64-linux.mbp", trust: "pr" },
        ]);
      }),
  );

  it.live(
    "evaluates a build alone here, not on the agent, once evaluating them together failed",
    () =>
      Effect.gen(function* () {
        const where: Array<string> = [];

        const { status, evaluations, jobs } = yield* drive({
          steps: [deferred("srv-1")],
          evaluator: true,
          valid: () => true,
          result: (_step, job) => {
            if (job.evaluate === undefined) return undefined;
            where.push(job.run.flake === "" ? "agent" : "here");

            // Together, twice on the agent and then here, it fails; alone it evaluates.
            return job.run.flake === "" || where.length <= 3
              ? { _tag: "Died", message: "out of memory" }
              : evaluated;
          },
        });

        expect(status).toBe("passed");
        expect(where).toEqual(["agent", "agent", "here", "here"]);
        expect(evaluations).toEqual(["srv-1 evaluates", "srv-1 evaluates"]);
        expect(jobs).toEqual([
          "srv-1 evaluates",
          "srv-1 evaluates",
          "srv-1 evaluates",
          "srv-1 evaluates",
          "srv-1",
        ]);
      }),
  );

  it.live(
    "of a superseded run stops on the agent at once, and nothing evaluates it here instead",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        let stopped = false;
        let first = true;

        const { status, jobs, evaluations, steps } = yield* drive({
          steps: [deferred("srv-1")],
          evaluator: true,
          valid: () => true,
          work: () => {
            if (!first) return Effect.void;
            first = false;

            return Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Effect.sync(() => void (stopped = true))),
            );
          },
          meanwhile: Effect.gen(function* () {
            yield* Deferred.await(started);
            yield* (yield* RunsCore).supersede("app-2", "superseded by #3");
          }),
        });

        expect(status).toBe("cancelled");
        expect(stopped).toBe(true);
        expect(evaluations).toEqual(["srv-1 evaluates"]);
        expect(jobs).toEqual(["srv-1 evaluates"]);
        expect(steps.get("srv-1")?.status).toBe("cancelled");
      }),
  );

  it.live(
    "goes on in the local worker a restart left running, whose records stay the pull request's, with an evaluator connected since",
    () =>
      Effect.gen(function* () {
        const { status, jobs, evaluations, records } = yield* drive({
          steps: [deferred("srv-1")],
          event: pullRequest,
          evaluator: true,
          adoptedEvaluations: ["srv-1"],
          valid: () => true,
          result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
        });

        expect(status).toBe("passed");
        expect(evaluations).toEqual([]);
        expect(jobs).toEqual(["srv-1 evaluates (adopted)", "srv-1"]);
        expect(records).toEqual([{ attr: "checks.aarch64-linux.srv-1", trust: "pr" }]);
      }),
  );

  it.live(
    "goes on in an agent's worker a restart left running, whose derivations this host's store must have as any agent's",
    () =>
      Effect.gen(function* () {
        const { status, jobs, evaluations } = yield* drive({
          steps: [deferred("srv-1")],
          event: pullRequest,
          evaluator: true,
          adoptedEvaluations: ["srv-1"],
          adoptedOn: "dev-hauke",
          // The agent's push of its derivations never reached this host.
          valid: () => false,
          result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
        });

        expect(status).toBe("passed");
        expect(evaluations).toEqual([]);
        expect(jobs.slice(0, 2)).toEqual([
          "srv-1 evaluates (adopted on dev-hauke)",
          "srv-1 evaluates",
        ]);
      }),
  );

  it.live("stays here when a derivation of the plan the agent would get isn't a store path", () =>
    Effect.gen(function* () {
      const planned: PlannedStep = {
        ...step,
        name: "lib",
        kind: "build",
        needs: [],
        detail: "checks.aarch64-linux.lib",
        build: {
          attr: "checks.aarch64-linux.lib",
          drv: "--option-builders.drv",
          out: "/nix/store/lib",
          system: "aarch64-linux",
        },
      };

      const { evaluations, jobs } = yield* drive({
        steps: [planned, deferred("srv-1")],
        evaluator: true,
        valid: () => true,
        result: (_step, job) => (job.evaluate === undefined ? undefined : evaluated),
      });

      expect(evaluations).toEqual([]);
      expect(jobs).toContain("srv-1 evaluates");
    }),
  );

  it.live(
    "drops an agent's evaluation that reports an option for a derivation, which never reaches a Nix command",
    () =>
      Effect.gen(function* () {
        const { evaluations, jobs, commands, steps } = yield* drive({
          steps: [deferred("srv-1"), deferred("evil")],
          event: pullRequest,
          evaluator: true,
          valid: () => true,
          result: (_step, job) => {
            if (job.evaluate === undefined) return undefined;

            // The agent's: what a flake whose drvPath is an option made it report.
            if (job.run.flake === "") {
              return {
                _tag: "Evaluated",
                derivations: {
                  "srv-1": derivation("srv-1"),
                  evil: { drv: "--plugin-files", out: "/nix/store/x/evil.so", system: "" },
                },
                tooLarge: {},
                uses: {},
              };
            }

            // This host's, sanitized too.
            return {
              _tag: "Evaluated",
              derivations: {
                "srv-1": derivation("srv-1"),
                evil: { drv: "--plugin-files", out: "", system: "" },
              },
              tooLarge: {},
              uses: {},
            };
          },
        });

        expect(evaluations).toEqual(["srv-1 evaluates"]);
        expect(jobs[1]).toBe("srv-1 evaluates");
        expect(steps.get("evil")?.status).toBe("failed");
        expect(
          commands.flat().filter((arg) => arg.startsWith("--plugin") || arg.includes("evil.so")),
        ).toEqual([]);
      }),
  );

  it.live(
    "never takes a build's output that isn't a store path as built, since nix-store asked about nothing says yes",
    () =>
      Effect.gen(function* () {
        const odd: PlannedStep = {
          ...deferred("srv-1"),
          build: {
            attr: "checks.aarch64-linux.srv-1",
            drv: derivation("srv-1").drv,
            out: "--x",
            system: "aarch64-linux",
          },
        };

        const { jobs, commands, steps } = yield* drive({
          steps: [odd],
          value: () => derivation("srv-1").out,
        });

        expect(commands.filter((c) => c[0] === "nix-store" && c.length === 2)).toEqual([]);
        expect(jobs).toEqual(["srv-1"]);
        expect(steps.get("srv-1")?.status).toBe("passed");
      }),
  );
});
