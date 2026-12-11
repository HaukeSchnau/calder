import { describe, expect, it } from "@effect/vitest";
import { cmd, Flake, Nix, Task } from "@calder-ci/core";
import * as Effect from "effect/Effect";
import { type Job as JobSpec, stopsUntil } from "#/Protocol.ts";
import type { Job } from "#/worker/Client.ts";
import { deploying } from "#/worker/Steps.ts";

const flake = Flake.make({ packages: ["bundle", "tool"], checks: [], devShells: [] });
const bundle = Nix.build(flake.packages.bundle, { name: "bundle" });
const tool = Nix.build(flake.packages.tool, { name: "tool" });

// `tool` is interpolated, not declared: it never goes to the cache, as a NixOS host's closure wouldn't.
const deploy = Task.make("deploy-beta", {
  run: cmd`${tool}/bin/deploy beta`,
  artifacts: { CALDER_BUNDLE: bundle },
  lease: true,
});

const defOf = (step: typeof deploy) => (step.def._tag === "Task" ? step.def : undefined!);
const def = defOf(deploy);
const path = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-bundle";
const revision = "a".repeat(40);

type Lease =
  | { _tag: "Held"; fence: number }
  | { _tag: "Replaced"; by: number }
  | { _tag: "Stale"; reason: string };

/** A job of a push of `revision` to main, whose controller answers with `lease` and then the branch's `heads`, in turn. */
const harness = (options: {
  readonly heads?: ReadonlyArray<string>;
  readonly lease: Lease;
  readonly publish?: Effect.Effect<void>;
  /** How the controller answers a head request instead, such as with a defect when Gitea is down. */
  readonly head?: Effect.Effect<string>;
  readonly def?: typeof def;
}) => {
  const calls: Array<string> = [];
  const logs: Array<string> = [];
  const heads = [...(options.heads ?? [revision])];

  const client = {
    fleetAcquire: () =>
      Effect.sync(() => calls.push("acquire")).pipe(
        Effect.as({ ...options.lease, targets: [], unreachable: [] }),
      ),
    fleetRelease: () => Effect.sync(() => void calls.push("release")),
    gitHead: ({ branch }: { readonly branch: string }) =>
      Effect.sync(() => calls.push(`head ${branch}`)).pipe(
        Effect.andThen(options.head ?? Effect.sync(() => heads.shift() ?? revision)),
      ),
    cachePublish: ({ path, artifact }: { readonly path: string; readonly artifact?: string }) =>
      Effect.sync(() => void calls.push(`publish ${artifact} ${path}`)).pipe(
        Effect.andThen(options.publish ?? Effect.void),
      ),
  };

  const self = {
    id: "job",
    token: "token",
    remote: null,
    client,
    emit: () => Effect.void,
    log: (_stream: string, text: string) => Effect.sync(() => void logs.push(text)),
    flush: Effect.void,
  } as unknown as Job["Service"];

  const job = {
    run: { project: "app", revision, branch: "main", event: { _tag: "Push", branch: "main" } },
  } as unknown as Extract<JobSpec, { _tag: "Step" }>;

  return {
    calls,
    logs,
    run: Effect.scoped(
      deploying(self, job, "deploy-beta", options.def ?? def, {
        bundle: path,
        tool: "/nix/store/1123456789abcdfghijklmnpqrsvwxyz-nixos-system",
      }),
    ),
  };
};

describe("a task that holds the deploy lease", () => {
  // The controller stops a superseded run's deploy before its point of no return only once it heard this.
  it.effect("says it may stop until its point of no return, once it holds the lease", () =>
    Effect.gen(function* () {
      const store = Task.make("testflight", {
        run: cmd`${tool}/bin/upload`,
        lease: "testflight",
        pointOfNoReturn: "uploading",
      });

      const gated = harness({ lease: { _tag: "Held", fence: 7 }, def: defOf(store) });
      expect(yield* gated.run).toEqual({ _tag: "Held", fence: 7 });
      expect(gated.logs.at(-1)).toBe(stopsUntil("uploading"));

      const plain = harness({ lease: { _tag: "Held", fence: 7 } });
      yield* plain.run;
      expect(plain.logs).not.toContain(stopsUntil("uploading"));
    }),
  );

  it.effect(
    "publishes only the artifacts it declares, by name, and hands the command the lease's fence",
    () =>
      Effect.gen(function* () {
        const { calls, run } = harness({ lease: { _tag: "Held", fence: 7 } });
        expect(yield* run).toEqual({ _tag: "Held", fence: 7 });
        expect(calls).toEqual(["acquire", `publish CALDER_BUNDLE ${path}`, "head main", "release"]);
      }),
  );

  it.effect(
    "doesn't deploy when the controller finds its revision is no longer the branch's head",
    () =>
      Effect.gen(function* () {
        const { calls, run } = harness({
          lease: { _tag: "Stale", reason: "main moved on to bbbbbbbbbbbb" },
        });

        expect(yield* run).toEqual({
          _tag: "Ended",
          result: {
            _tag: "Skipped",
            reason: "main moved on to bbbbbbbbbbbb, so this run doesn't deploy",
          },
        });
        expect(calls).toEqual(["acquire", "release"]);
      }),
  );

  it.effect("doesn't deploy when the branch moved on while its artifacts were published", () =>
    Effect.gen(function* () {
      const { run } = harness({ heads: ["c".repeat(40)], lease: { _tag: "Held", fence: 7 } });
      expect(yield* run).toMatchObject({
        _tag: "Ended",
        result: {
          _tag: "Skipped",
          reason: "main moved on to cccccccccccc, so this run doesn't deploy",
        },
      });
    }),
  );

  it.effect("doesn't deploy when a newer run's same step took the lease", () =>
    Effect.gen(function* () {
      const { calls, run } = harness({ lease: { _tag: "Replaced", by: 12 } });
      expect(yield* run).toMatchObject({
        _tag: "Ended",
        result: { reason: "#12 took deploy-beta's deploy lease, so this older run doesn't deploy" },
      });
      expect(calls).toEqual(["acquire", "release"]);
    }),
  );

  it.effect("dies saying why when an artifact can't reach the binary cache", () =>
    Effect.gen(function* () {
      const { run } = harness({
        lease: { _tag: "Held", fence: 7 },
        publish: Effect.die(new Error(`${path} is not in the binary cache after publishing`)),
      });

      expect(yield* run).toEqual({
        _tag: "Ended",
        result: { _tag: "Died", message: `${path} is not in the binary cache after publishing` },
      });
    }),
  );

  it.effect(
    "deploys what it published when Gitea can't tell the head again, as the controller does",
    () =>
      Effect.gen(function* () {
        const { calls, run } = harness({
          lease: { _tag: "Held", fence: 7 },
          head: Effect.die(new Error("Gitea answered 502")),
        });

        expect(yield* run).toEqual({ _tag: "Held", fence: 7 });
        expect(calls).toEqual(["acquire", `publish CALDER_BUNDLE ${path}`, "head main", "release"]);
      }),
  );
});
