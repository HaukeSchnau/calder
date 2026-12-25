import type { Domain } from "@calder-ci/api";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
import { layer as sqlite } from "./sqlite.ts";
import { noEstimates, noHosts, noMirror, noReports } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const unused = () => Effect.die(new Error("not used by this test"));
const bundle = "/nix/store/0pnbk1rns4wk6azih0kcz7136aid5x6f-studienbuch-bundle";

/** Pull request #104's preview, which holds the pull request's lease. */
const pull: { readonly event: Domain.Event; readonly lease: string } = {
  event: {
    _tag: "PullRequest",
    number: 104,
    base: "main",
    head: "m1/sync-dataloss",
    fork: false,
  },
  lease: "studienbuch#pr-104",
};

/** The task `preview` of run studienbuch-987 of `event`, holding `lease`. */
const deploy = Effect.fnUntraced(function* ({ event, lease }: typeof pull) {
  const active: ActiveJob = {
    id: "preview@987",
    tokenHash: "",
    delivering: Semaphore.makeUnsafe(1),
    spec: {
      _tag: "Step",
      run: {
        id: "studienbuch-987",
        project: "studienbuch",
        number: 987,
        revision: "rev",
        branch: "m1/sync-dataloss",
        trust: "trusted",
        event,
        flake: "",
        mirror: "",
        mirrors: {},
        pipelineDir: "",
        system: "x86_64-linux",
      },
      step: "preview",
      shard: null,
      attempt: 1,
      workspace: null,
      inputs: {},
      secrets: {},
      derivation: null,
      deps: null,
      files: null,
    } as ActiveJob["spec"],
    pool: "trusted" as ActiveJob["pool"],
    template: "calder-job-trusted",
    remote: false,
    persisted: true,
    running: true,
    onEvent: () => Effect.void,
    result: yield* Deferred.make<JobResult>(),
    samples: [],
    scope: yield* Scope.make(),
    lease: { project: lease, app: "studienbuch", targets: null },
  };

  return active;
});

/**
 * Publishes the task's bundle, which this store lost, through the worker server. `fetch` is what
 * `nix-store --realise` does with it: get it back from the binary cache, fail as Nix does when no substituter
 * has it, or never end, as against a substituter that stalls. Returns the commands Calder ran, what it
 * published, the names it pinned and how the call ended.
 */
const publish = (
  fetch: "substitutes" | "fails" | "stalls",
  run = pull,
  options: {
    /** The binary cache serves the bundle from the start. */
    readonly served?: boolean;
    /** The task runs on an agent. */
    readonly remote?: boolean;
    /** A promotion's lease instead of a task's: the hosts it goes to, and the system it publishes for. */
    readonly promotes?: { readonly to: ReadonlyArray<string>; readonly system?: string };
  } = {},
) =>
  Effect.gen(function* () {
    const stateDir = mkdtempSync(join(tmpdir(), "calder-publish-"));
    const ran: Array<ReadonlyArray<string>> = [];
    const published: Array<string> = [];
    const pinned: Array<string> = [];

    const nix = ChildProcessSpawner.make((command) => {
      const args = ChildProcess.isStandardCommand(command)
        ? [command.command, ...command.args]
        : [];

      ran.push(args);

      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode:
            fetch === "stalls"
              ? Effect.never
              : Effect.succeed(ChildProcessSpawner.ExitCode(fetch === "substitutes" ? 0 : 1)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.make(
            new TextEncoder().encode(
              fetch === "fails"
                ? `error: path '${bundle}' is required, but there is no substituter that can build it\n`
                : "",
            ),
          ),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      );
    });

    const { promotes } = options;
    const task = yield* deploy(run);

    const job: ActiveJob = {
      ...task,
      remote: options.remote === true,
      ...(promotes === undefined
        ? {}
        : {
            lease: {
              project: "studienbuch",
              app: "studienbuch",
              targets: promotes.to.map((host) => `http://${host}:18100`),
              systems: ["x86_64-linux", "aarch64-linux", "aarch64-darwin"],
            },
          }),
    };

    const services = Layer.mergeAll(
      config({ stateDir }),
      Layer.succeed(Jobs)({ authorize: () => Effect.succeed(job) } as unknown as Jobs["Service"]),
      Layer.succeed(Leases.Leases)({} as unknown as Leases.Leases["Service"]),
      Layer.succeed(Fleet.Fleet)({ deployTargets: unused } as unknown as Fleet.Fleet["Service"]),
      Layer.succeed(Live)({ publish: () => Effect.void } as unknown as Live["Service"]),
      forge.gitea({} as unknown as Gitea["Service"]),
      Layer.succeed(Projects)({
        get: () => ({
          name: "studienbuch",
          repo: "schnau/studienbuch",
          defaultBranch: "main",
          targets: null,
          secrets: {},
        }),
      } as unknown as Projects["Service"]),
      Layer.succeed(Cache)({
        has: (path) => Effect.succeed(options.served === true || published.includes(path)),
        keep: unused,
        publish: (path, options) =>
          Effect.sync(() => {
            published.push(path);

            if (options?.pin !== undefined) pinned.push(options.pin);
          }),
        pin: (name) => Effect.sync(() => pinned.push(name)).pipe(Effect.as(true)),
      }),
      Layer.succeed(Comments)({} as unknown as Comments["Service"]),
      noHosts,
      noEstimates,
      noReports,
      noMirror,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(nix),
    );

    const client = yield* RpcTest.makeClient(WorkerRpcs).pipe(
      Effect.provide(handlers.pipe(Layer.provide(services))),
    );

    const call = yield* Effect.forkChild(
      Effect.exit(
        client.cachePublish({
          job: job.id,
          token: "",
          path: bundle,
          ...(promotes === undefined
            ? { artifact: "CALDER_BUNDLE" }
            : promotes.system === undefined
              ? {}
              : { system: promotes.system }),
        }),
      ),
    );

    // A slow one goes on past the 5 minutes that ended t3code's release on 25 Dec.
    yield* TestClock.adjust("29 minutes");

    if (fetch === "stalls") expect(call.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 minute");
    const exit = yield* Fiber.join(call);
    const why = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";

    return {
      ran,
      published,
      pinned,
      exit,
      why,
      root: join(stateDir, "derivations", "studienbuch-987", basename(bundle)),
    };
  }).pipe(Effect.provide(sqlite), Effect.scoped);

describe("publishing an artifact", () => {
  const push = (branch: string) =>
    ({ event: { _tag: "Push", branch }, lease: "studienbuch" }) as const;

  const runs: ReadonlyArray<[string, typeof pull, ReadonlyArray<string>]> = [
    [
      "keeps it as the default branch's release",
      push("main"),
      ["studienbuch-preview-calder_bundle"],
    ],
    ["keeps none of another branch's", push("feature"), []],
    ["keeps none of a pull request's preview", pull, []],
  ];

  it.effect.each(runs)("%s, and publishes it either way", ([, run, pins]) =>
    Effect.gen(function* () {
      const { exit, published, pinned } = yield* publish("substitutes", run);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(published).toEqual([bundle]);
      expect(pinned).toEqual(pins);
    }),
  );

  it.effect(
    "gets a path this store lost back from the binary cache and keeps it for the run, before it signs it",
    () =>
      Effect.gen(function* () {
        const { ran, published, exit, root } = yield* publish("substitutes");
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(ran).toEqual([["nix-store", "--add-root", root, "--realise", bundle]]);
        expect(published).toEqual([bundle]);
      }),
  );

  it.effect(
    "says it couldn't fetch a path from the binary cache, with Nix's reason, and publishes nothing",
    () =>
      Effect.gen(function* () {
        const { published, why } = yield* publish("fails");
        expect(published).toEqual([]);
        expect(why).toContain(
          `${bundle} isn't in this store, and fetching it from the binary cache failed; \`calder rerun studienbuch-987\` builds it again`,
        );
        expect(why).toContain("there is no substituter that can build it");
      }),
  );

  // The job holds its deploy lease while it publishes, so a stalled substituter would hold every other deploy up.
  it.effect("gives up fetching a path after 30 minutes, and publishes nothing", () =>
    Effect.gen(function* () {
      const { published, why } = yield* publish("stalls");
      expect(published).toEqual([]);
      expect(why).toContain("fetching it from the binary cache failed");
      expect(why).toContain("timed out after 30 minutes");
    }),
  );

  const elsewhere: ReadonlyArray<[string, NonNullable<Parameters<typeof publish>[2]>, string]> = [
    ["a task on an agent deploys", { remote: true }, "studienbuch-preview-calder_bundle"],
    ["other hosts run", { promotes: { to: ["host-1"] } }, "studienbuch"],
    [
      "is of another system, also beside this host's",
      { promotes: { to: ["test", "mac"], system: "aarch64-darwin" } },
      "studienbuch-aarch64-darwin",
    ],
  ];

  it.effect.each(elsewhere)(
    "only pins what the binary cache has and this store lost when %s",
    ([, options, pin]) =>
      Effect.gen(function* () {
        const { ran, published, pinned, exit } = yield* publish("substitutes", push("main"), {
          served: true,
          ...options,
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(pinned).toEqual([pin]);
        expect({ ran, published }).toEqual({ ran: [], published: [] });
      }),
  );

  const local: ReadonlyArray<[string, NonNullable<Parameters<typeof publish>[2]>]> = [
    ["a task here reads it", {}],
    ["the promotion goes to this host too", { promotes: { to: ["test", "host-1"] } }],
  ];

  it.effect.each(local)("still fetches it when %s", ([, options]) =>
    Effect.gen(function* () {
      const { ran, published, pinned } = yield* publish("substitutes", push("main"), {
        served: true,
        ...options,
      });

      expect(ran).toHaveLength(1);
      expect(published).toEqual([bundle]);
      expect(pinned).toHaveLength(1);
    }),
  );
});
