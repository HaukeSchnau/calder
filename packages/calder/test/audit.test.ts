import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { RunsCore } from "#/controller/Runs.ts";
import type { Job, JobResult, Mismatch, PlannedStep, PlanSpec, Records } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const derivation = (name: string) => ({
  drv: `/nix/store/00000000000000000000000000000000-${name}.drv`,
  out: `/nix/store/00000000000000000000000000000000-${name}`,
  system: "x86_64-linux",
});

const attr = "checks.x86_64-linux.srv-1";

/** The run's one step, a build its plan evaluated. */
const build: PlannedStep = {
  ...step,
  name: "app",
  kind: "build",
  needs: [],
  detail: "packages.x86_64-linux.app",
  build: { attr: "packages.x86_64-linux.app", ...derivation("app") },
};

/** srv-1's record, which app-1's plan took. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`insert into footprints (id, project, revision, entries, created_at)
    values (1, 'app', 'a', '[["flake.nix","read"]]', 1)`;
  yield* sql`insert into evaluations (id, project, attr, footprint, count, digest, derivation, trust, run_id, created_at, provenance)
    values (7, 'app', ${attr}, 1, 1, 'd', ${JSON.stringify(derivation("srv-1"))}, 'trusted', 'app-1', 1, 'default-branch')`;
  yield* sql`insert into run_records (run_id, attr, evaluation) values ('app-1', ${attr}, 7)`;
});

/** The audit's plan: srv-1's record holds at the head. */
const held: Records = {
  footprints: [{ id: "1", revision: "a", entries: [["flake.nix", "read"]] }],
  evaluations: [
    { id: 7, attr, footprint: "1", count: 1, digest: "d", derivation: derivation("srv-1") },
  ],
};

/** The Nix settings the audit's plan picked the records under. */
const settings = { nix: "nix (Nix) 2.34.9", ifd: "false", config: "e3b0c44298fc" };

const audited: PlanSpec = {
  version: 1,
  app: null,
  trust: "trusted",
  reuse: "all",
  schedules: [],
  steps: [],
  held: { records: held, settings },
};

const checked = (mismatches: ReadonlyArray<Mismatch>): JobResult => ({
  _tag: "Evaluated",
  derivations: {},
  tooLarge: {},
  uses: {},
  mismatches,
});

describe("the audit", () => {
  it.live("waits for this host's memory before its plan, though it takes no slot", () =>
    Effect.gen(function* () {
      const building = yield* Deferred.make<void>();
      const built = yield* Deferred.make<void>();
      let planned = false;
      let plannedBeside: boolean | undefined;

      const { status } = yield* drive({
        steps: [build],
        seed,
        // The host stalls on memory, so only its first job runs: the run's build.
        hostMemory: { live: () => ({ free: 0, pressure: 80 }) },
        work: (name) =>
          name === "app"
            ? Deferred.succeed(building, undefined).pipe(Effect.andThen(Deferred.await(built)))
            : Effect.void,
        plans: (job) =>
          job.audit === true
            ? Effect.sync(() => {
                planned = true;

                return { _tag: "Planned", plan: { ...audited, held: undefined } } as const;
              })
            : Effect.undefined,
        meanwhile: Effect.gen(function* () {
          yield* Deferred.await(building);
          const auditing = yield* Effect.forkChild((yield* RunsCore).audit("app"));
          yield* Effect.sleep("300 millis");
          plannedBeside = planned;
          yield* Deferred.succeed(built, undefined);
          yield* Fiber.join(auditing);
        }),
      });

      expect(status).toBe("passed");
      expect(plannedBeside).toBe(false);
      expect(planned).toBe(true);
    }),
  );

  it.live("holds no plan slot, so a run plans while it evaluates on the evaluator agent", () =>
    Effect.gen(function* () {
      const evaluating = yield* Deferred.make<void>();
      const planned = yield* Deferred.make<void>();
      let mismatches: ReadonlyArray<Mismatch> | undefined;
      let sent: Extract<Job, { _tag: "Step" }> | undefined;

      const { status, jobs, evaluations, background, pools } = yield* drive({
        steps: [build],
        unplanned: true,
        evaluator: true,
        seed,
        // The run's plan, in the controller's one plan slot, ends only once the audit evaluates.
        plans: (job) =>
          job.audit === true
            ? Effect.succeed({ _tag: "Planned", plan: audited })
            : Deferred.await(evaluating).pipe(
                Effect.andThen(Deferred.succeed(planned, undefined)),
                Effect.as(undefined),
              ),
        work: (name) =>
          name === "audit"
            ? Deferred.succeed(evaluating, undefined).pipe(Effect.andThen(Deferred.await(planned)))
            : Effect.void,
        result: (name, job) => {
          if (name !== "audit") return undefined;
          sent = job;

          return checked([]);
        },
        meanwhile: Effect.gen(function* () {
          mismatches = yield* (yield* RunsCore).audit("app");
        }),
      });

      expect(status).toBe("passed");
      expect(mismatches).toEqual([]);
      expect(jobs).toContain("plan");
      expect(evaluations).toEqual(["audit evaluates"]);
      expect(background).toEqual(["audit plan", "audit evaluates"]);
      expect(pools.get("audit plan")).toBe("default-branch");
      expect(sent?.evaluate?.audit).toEqual(held);
      // An older worker would evaluate builds as a run's.
      expect(sent?.evaluate?.builds).toEqual([]);
      // The agent checks them only under the settings they were picked under, not the controller service's.
      expect(sent?.evaluate?.controller).toEqual(settings);
      // The agent fetches the flake from the controller's mirror, through its git endpoint.
      expect(sent?.run.mirror).toBe("http://calder.test/git/app.git");
    }),
  );

  it.live(
    "evaluates here when the evaluator agent fails, and drops the records it contradicts",
    () =>
      Effect.gen(function* () {
        let tries = 0;

        const wrong: Mismatch = {
          attr,
          recorded: derivation("srv-1"),
          evaluated: derivation("srv-1-fresh"),
          missed: ["lib/hosts.nix"],
          record: 7,
        };

        const logged: Array<string> = [];

        const { jobs, evaluations, background, read } = yield* drive({
          steps: [build],
          evaluator: true,
          seed,
          plans: (job) =>
            Effect.succeed(job.audit === true ? { _tag: "Planned", plan: audited } : undefined),
          work: (name, emit) =>
            name === "audit"
              ? emit({
                  _tag: "Log",
                  stream: "stderr",
                  text: "evaluating 1 attribute",
                  timestamp: 0,
                })
              : Effect.void,
          result: (name) =>
            name !== "audit"
              ? undefined
              : tries++ === 0
                ? { _tag: "Died", message: "nix eval exited with 1" }
                : checked([wrong]),
          meanwhile: Effect.gen(function* () {
            yield* (yield* RunsCore).audit("app");
          }).pipe(
            Effect.provide(
              Logger.layer([Logger.make((log) => void logged.push(String(log.message)))]),
            ),
          ),
          read: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;

            return {
              mismatches: yield* sql<{
                attr: string;
                detail: string;
              }>`select attr, detail from audit_mismatches`,
              records: yield* sql<{ id: number }>`select id from evaluations where attr = ${attr}`,
              blocks: yield* sql<{ digest: string }>`select digest from record_blocks`,
            };
          }),
        });

        expect(evaluations).toEqual(["audit evaluates"]);
        expect(jobs.filter((j) => j.startsWith("audit"))).toEqual([
          "audit plan",
          "audit evaluates",
          "audit evaluates",
        ]);
        // This host's jobs of it are background jobs too, in their own small unit.
        expect(background).toEqual(["audit plan", "audit evaluates", "audit evaluates"]);
        // What its jobs said is in the controller's log.
        expect(logged.filter((l) => l.endsWith(": evaluating 1 attribute"))).toEqual([
          expect.stringContaining("(evaluating on an agent)"),
          expect.stringContaining("(evaluating here)"),
        ]);

        const { mismatches, records, blocks } = read as {
          readonly mismatches: ReadonlyArray<{ readonly attr: string; readonly detail: string }>;
          readonly records: ReadonlyArray<unknown>;
          readonly blocks: ReadonlyArray<{ readonly digest: string }>;
        };

        expect(mismatches.map((m) => m.attr)).toEqual([attr]);
        expect(JSON.parse(mismatches[0]!.detail)).toMatchObject({ record: 7, runs: ["app-1"] });
        expect(records).toEqual([]);
        expect(blocks).toEqual([{ digest: "d" }]);
      }),
  );

  it.live("goes back to the evaluator agent after a run's evaluation stopped it there", () =>
    Effect.gen(function* () {
      let tries = 0;
      let mismatches: ReadonlyArray<Mismatch> | undefined;

      const { evaluations } = yield* drive({
        steps: [build],
        evaluator: true,
        seed,
        plans: (job) =>
          Effect.succeed(job.audit === true ? { _tag: "Planned", plan: audited } : undefined),
        result: (name) =>
          name !== "audit"
            ? undefined
            : tries++ === 0
              ? {
                  _tag: "Lost",
                  message: "the worker exited with 143 on the agent without a result",
                }
              : checked([]),
        meanwhile: Effect.gen(function* () {
          mismatches = yield* (yield* RunsCore).audit("app");
        }),
      });

      expect(evaluations).toEqual(["audit evaluates", "audit evaluates"]);
      expect(mismatches).toEqual([]);
    }),
  );

  it.live("evaluates here what the evaluator agent couldn't check, and only that", () =>
    Effect.gen(function* () {
      const other = "checks.x86_64-linux.srv-2";

      const both: Records = {
        footprints: held.footprints,
        evaluations: [
          ...held.evaluations,
          {
            id: 9,
            attr: other,
            footprint: "1",
            count: 1,
            digest: "e",
            derivation: derivation("srv-2"),
          },
        ],
      };

      const sent: Array<ReadonlyArray<number | undefined>> = [];
      let mismatches: ReadonlyArray<Mismatch> | undefined;

      const wrong: Mismatch = {
        attr,
        recorded: derivation("srv-1"),
        evaluated: derivation("srv-1-fresh"),
        missed: [],
        record: 7,
      };

      const { evaluations } = yield* drive({
        steps: [build],
        evaluator: true,
        seed,
        plans: (job) =>
          Effect.succeed(
            job.audit === true
              ? { _tag: "Planned", plan: { ...audited, held: { records: both, settings } } }
              : undefined,
          ),
        result: (name, job) => {
          if (name !== "audit") return undefined;
          sent.push(job.evaluate?.audit?.evaluations.map((e) => e.id) ?? []);

          // Too large for the agent's memory, srv-1 goes unchecked there.
          return sent.length === 1 ? { ...checked([]), unchecked: [attr] } : checked([wrong]);
        },
        meanwhile: Effect.gen(function* () {
          mismatches = yield* (yield* RunsCore).audit("app");
        }),
      });

      expect(evaluations).toEqual(["audit evaluates"]);
      expect(sent).toEqual([[7, 9], [7]]);
      expect(mismatches).toEqual([wrong]);
    }),
  );
});
