import type { Domain } from "@calder-ci/api";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { Cache } from "#/controller/Cache.ts";
import { Comments } from "#/controller/Comments.ts";
import * as Fleet from "#/controller/Fleet.ts";
import type { Gitea } from "#/controller/Gitea.ts";
import { type ActiveJob, Jobs } from "#/controller/Jobs.ts";
import * as Leases from "#/controller/Leases.ts";
import { Live } from "#/controller/Live.ts";
import { Projects } from "#/controller/Projects.ts";
import { handlers } from "#/controller/WorkerServer.ts";
import { type JobResult, WorkerRpcs } from "#/Protocol.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { noEstimates, noHosts, noMirror, noReports, step } from "./drive.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const unused = () => Effect.die(new Error("not used by this test"));
const revision = "a".repeat(40);

/**
 * Asks for the deploy lease as the step of a run of `shop` for `event`: a promotion, or with `task` a task that
 * holds a lease. The run's plan says its flake declares the app `flakeApp`. Then asks for the release's preflight
 * on host-1. Returns how both calls ended, the projects whose hosts Calder looked up, and those it asked a host for.
 */
const acquire = (
  event: Domain.Event,
  options: { readonly task?: boolean; readonly flakeApp?: string } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const looked: Array<string> = [];
    const asked: Array<string> = [];
    let fence = 0;

    const spec = {
      ...step,
      name: "deploy",
      kind: options.task === true ? "task" : "action",
      needs: [],
      detail: "deploy",
      ...(options.task === true
        ? { task: { secrets: [], lease: true } }
        : { action: { secrets: [], deploy: true } }),
    };

    yield* sql`insert into runs (id, project, number, event, sha, commit_title, author, commit_time, trust, status, created_at, trace_id, span_id, app)
      values ('shop-7', 'shop', 7, ${JSON.stringify(event)}, ${revision}, 'title', 'hauke', 1, 'trusted', 'running', 1, 't', 's', ${options.flakeApp ?? null})`;
    yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
      values ('shop-7', 'deploy', ${spec.kind}, 'running', ${JSON.stringify(spec)}, 0, 's')`;

    const job: ActiveJob = {
      id: "deploy@7",
      tokenHash: "",
      delivering: Semaphore.makeUnsafe(1),
      spec: {
        _tag: "Step",
        run: {
          id: "shop-7",
          project: "shop",
          number: 7,
          revision,
          branch: "branch" in event ? event.branch : "main",
          trust: "trusted",
          event,
        },
        step: "deploy",
      } as ActiveJob["spec"],
      pool: "trusted",
      template: "calder-job-trusted",
      remote: false,
      persisted: true,
      running: true,
      onEvent: () => Effect.void,
      result: yield* Deferred.make<JobResult>(),
      samples: [],
      scope: yield* Scope.make(),
      lease: undefined,
    };

    const services = Layer.mergeAll(
      config(),
      Layer.succeed(Jobs)({ authorize: () => Effect.succeed(job) } as unknown as Jobs["Service"]),
      Layer.succeed(Leases.Leases)(
        Leases.make({
          nextFence: () => Effect.sync(() => ++fence),
          held: () => Effect.void,
          released: () => Effect.void,
          kept: () => Effect.void,
        }),
      ),
      Layer.succeed(Fleet.Fleet)({
        deployTargets: ({ name }: { readonly name: string }) =>
          Effect.sync(() => {
            looked.push(name);

            return {
              targets: [{ url: "http://host-1:18100", system: "x86_64-linux" }],
              unreachable: [],
            };
          }),
        preflight: (_target: string, project: string) =>
          Effect.sync(() => void asked.push(project)),
      } as unknown as Fleet.Fleet["Service"]),
      Layer.succeed(Live)({ publish: () => Effect.void } as unknown as Live["Service"]),
      forge.gitea({
        head: () => Effect.succeed(revision),
        pull: () => Effect.succeed({ state: "open", sha: revision }),
      } as unknown as Gitea["Service"]),
      Layer.succeed(Projects)({
        get: () => ({
          name: "shop",
          repo: "schnau/shop",
          defaultBranch: "main",
          targets: null,
          secrets: {},
        }),
      } as unknown as Projects["Service"]),
      Layer.succeed(Cache)({ has: unused, publish: unused } as unknown as Cache["Service"]),
      Layer.succeed(Comments)({} as unknown as Comments["Service"]),
      noHosts,
      noEstimates,
      noReports,
      noMirror,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(ChildProcessSpawner.make(unused)),
    );

    const client = yield* RpcTest.makeClient(WorkerRpcs).pipe(
      Effect.provide(handlers.pipe(Layer.provide(services))),
    );

    const exit = yield* Effect.exit(
      client.fleetAcquire({ job: job.id, token: "", project: "shop" }),
    );

    const preflight = yield* Effect.exit(
      client.fleetPreflight({ job: job.id, token: "", target: "host-1", descriptor: {} }),
    );

    /** As the step's log shows it. */
    const why = (ended: Exit.Exit<unknown, unknown>) =>
      Exit.isFailure(ended) ? Cause.pretty(ended.cause) : "";

    return { exit, looked, asked, job, why: why(exit), preflight: why(preflight) };
  }).pipe(Effect.provide(sqlite), Effect.scoped);

const push = (branch: string): Domain.Event => ({ _tag: "Push", branch });

describe("a release", () => {
  const default_: ReadonlyArray<[string, Domain.Event]> = [
    ["a push to the default branch", push("main")],
    ["a manual run of the default branch", { _tag: "Manual", inputs: {}, branch: "main" }],
    ["a schedule", { _tag: "Schedule", cron: "0 3 * * *" }],
  ];

  it.effect.each(default_)("deploys from %s, to the hosts that run the project", ([, event]) =>
    Effect.gen(function* () {
      const { exit, looked, asked, job } = yield* acquire(event);

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({
        _tag: "Held",
        targets: [{ host: "host-1", system: "x86_64-linux" }],
      });
      expect(asked).toEqual(["shop"]);
      expect(looked).toEqual(["shop"]);
      expect(job.lease).toMatchObject({ project: "shop", app: "shop" });
    }),
  );

  const others: ReadonlyArray<[string, Domain.Event, string]> = [
    ["a push to another branch", push("feature"), "push to feature"],
    [
      "a manual run of another branch",
      { _tag: "Manual", inputs: {}, branch: "feature" },
      "manual run",
    ],
    ["a manual run that names no branch", { _tag: "Manual", inputs: {} }, "manual run"],
    [
      "a closed pull request",
      { _tag: "PullRequestClosed", number: 5, base: "main", head: "feature" },
      "closed pull request #5",
    ],
  ];

  it.effect.each(others)("doesn't deploy from %s, and asks no host", ([, event, described]) =>
    Effect.gen(function* () {
      const { looked, asked, job, why } = yield* acquire(event);

      expect(why).toContain("shop releases only from main");
      expect(why).toContain(described);
      expect(looked).toEqual([]);
      expect(asked).toEqual([]);
      expect(job.lease).toBeUndefined();
    }),
  );

  it.effect("deploys under the project's name in Calder, whatever its flake calls the app", () =>
    Effect.gen(function* () {
      const { looked, asked, job } = yield* acquire(push("main"), { flakeApp: "store" });

      expect(looked).toEqual(["shop"]);
      expect(asked).toEqual(["shop"]);
      expect(job.lease).toMatchObject({ app: "shop" });
    }),
  );
});

describe("a task that holds a lease", () => {
  const events: ReadonlyArray<[string, Domain.Event]> = [
    [
      "a pull request's preview",
      { _tag: "PullRequest", number: 5, base: "main", head: "feature", fork: false },
    ],
    [
      "a closed pull request's removal",
      { _tag: "PullRequestClosed", number: 5, base: "main", head: "feature" },
    ],
    ["an environment another branch deploys", push("staging")],
  ];

  it.effect.each(events)("gets it for %s, but releases to no host with it", ([, event]) =>
    Effect.gen(function* () {
      const { exit, looked, asked, job, preflight } = yield* acquire(event, { task: true });

      expect(Exit.isSuccess(exit) && exit.value).toMatchObject({ _tag: "Held", targets: [] });
      expect(looked).toEqual([]);
      expect(job.lease?.targets).toBeNull();
      expect(preflight).toContain("a task's lease has no promotion endpoints");
      expect(asked).toEqual([]);
    }),
  );
});
