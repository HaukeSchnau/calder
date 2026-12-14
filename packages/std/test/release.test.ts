import { describe, expect, it } from "@effect/vitest";
import {
  Cache,
  CurrentRun,
  Event,
  Fleet,
  Git,
  type HostStatus,
  type Lease,
  Rejected,
  Sha,
  StorePath,
} from "@calder-ci/core";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as Release from "#/Release.ts";

const revision = Sha.make("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
const release = StorePath.make("/nix/store/0000000000000000000000000000000a-release");

/** The status of a host whose active revision is `active`, without an update in flight. */
const idle = (active: string | null): HostStatus => ({
  revision: active,
  pending: null,
  deferred: null,
  healthy: true,
  updating: false,
  lastFailure: null,
});

const activated = Effect.succeed(idle(revision));

const promoting = (
  lease: Lease,
  head: () => Sha = () => revision,
  releases: StorePath | Release.Releases = release,
  published: Array<string> = [],
  descriptor: unknown = {},
) =>
  Effect.provide(Release.promote(releases), [
    Layer.succeed(CurrentRun, {
      id: "calder-1",
      project: "calder",
      revision,
      branch: "main",
      trust: "trusted",
      event: Event.push("main"),
      system: "x86_64-linux",
      descriptor: Effect.succeed(descriptor),
    }),
    Layer.succeed(Fleet, { deploying: () => Effect.succeed(lease) }),
    Layer.succeed(Git, { head: () => Effect.sync(head) }),
    Layer.succeed(Cache, {
      publish: (path, options) =>
        Effect.sync(() => published.push(`${options?.system ?? "own"} ${path}`)),
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die(new Error("no requests expected"))),
    ),
  ]);

describe("Release.promote", () => {
  it.effect("fails instead of going live when no host runs the app", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        promoting({ _tag: "Held", fence: 1, targets: [], unreachable: [] }),
      );

      expect(error).toEqual(Release.NoHosts.make({ project: "calder" }));
    }),
  );

  it.effect("deploys nowhere while a host that might run the app can't be reached", () =>
    Effect.gen(function* () {
      const touched: Array<string> = [];

      const hostA = {
        host: "host-a",
        system: "x86_64-linux",
        preflight: () => Effect.sync(() => touched.push("preflight")),
        deploy: () => Effect.sync(() => touched.push("deploy")),
        status: activated,
      };

      const error = yield* Effect.flip(
        promoting({ _tag: "Held", fence: 1, targets: [hostA], unreachable: ["host-b"] }),
      );

      expect(error).toEqual(Release.Unreachable.make({ project: "calder", hosts: ["host-b"] }));
      expect(touched).toEqual([]);
    }),
  );

  const topology = Rejected.make({
    target: "host-a",
    status: 409,
    reason: "Release topology differs from the host-compatible contract",
  });

  /** A host that refuses the first `refusals` preflights with `refused`. */
  const host = (refusals: number, refused: Rejected, touched: Array<string>) => ({
    host: "host-a",
    system: "x86_64-linux",
    preflight: () =>
      Effect.suspend(() => {
        touched.push("preflight");

        return touched.length <= refusals ? Effect.fail(refused) : Effect.void;
      }),
    deploy: () => Effect.sync(() => touched.push("deploy")),
    status: activated,
  });

  it.effect("waits for the switch that gives a host the release's topology, then deploys", () =>
    Effect.gen(function* () {
      const touched: Array<string> = [];

      const promotion = yield* Effect.forkChild(
        promoting({
          _tag: "Held",
          fence: 1,
          targets: [host(2, topology, touched)],
          unreachable: [],
        }),
      );

      yield* TestClock.adjust("1 minute");
      const result = yield* Fiber.join(promotion);
      expect(result._tag).toBe("Live");
      expect(touched).toEqual(["preflight", "preflight", "preflight", "deploy"]);
    }),
  );

  it.effect("stops waiting when a newer push supersedes the revision", () =>
    Effect.gen(function* () {
      const touched: Array<string> = [];
      let head = revision;

      const promotion = yield* Effect.forkChild(
        promoting(
          { _tag: "Held", fence: 1, targets: [host(Infinity, topology, touched)], unreachable: [] },
          () => head,
        ),
      );

      yield* TestClock.adjust("30 seconds");
      head = Sha.make("0000000000000000000000000000000000000001");
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(promotion)).toEqual(Release.Skipped.make({ reason: "Superseded" }));
      expect(touched).not.toContain("deploy");
    }),
  );

  it.effect("fails at once when a host refuses for anything but the topology", () =>
    Effect.gen(function* () {
      const touched: Array<string> = [];

      const secret = Rejected.make({
        target: "host-a",
        status: 409,
        reason: "missing required Secret binding: token",
      });

      const error = yield* Effect.flip(
        promoting({ _tag: "Held", fence: 1, targets: [host(1, secret, touched)], unreachable: [] }),
      );

      expect(error).toEqual(secret);
      expect(touched).toEqual(["preflight"]);
    }),
  );

  const linux = StorePath.make("/nix/store/0000000000000000000000000000000b-release");
  const darwin = StorePath.make("/nix/store/0000000000000000000000000000000c-release");

  /** A host of `system` that records what it is asked to deploy. */
  const of = (host: string, system: string, deployed: Array<string>) => ({
    host,
    system,
    preflight: () => Effect.void,
    deploy: (r: { readonly storePath: StorePath }) =>
      Effect.sync(() => deployed.push(`${host} ${r.storePath}`)),
    status: activated,
  });

  it.effect("gives each host the release of its system and publishes each one a host needs", () =>
    Effect.gen(function* () {
      const deployed: Array<string> = [];
      const published: Array<string> = [];
      const unused = StorePath.make("/nix/store/0000000000000000000000000000000d-release");

      const targets = [
        of("m1", "aarch64-darwin", deployed),
        of("tower", "x86_64-linux", deployed),
        of("dev", "x86_64-linux", deployed),
      ];

      const releases = { "x86_64-linux": linux, "aarch64-darwin": darwin, "aarch64-linux": unused };

      const result = yield* promoting(
        { _tag: "Held", fence: 1, targets, unreachable: [] },
        undefined,
        releases,
        published,
      );

      expect(result).toEqual(Release.Live.make({ revision, hosts: ["m1", "tower", "dev"] }));
      expect(deployed).toEqual([`m1 ${darwin}`, `tower ${linux}`, `dev ${linux}`]);
      expect(published.toSorted()).toEqual([`aarch64-darwin ${darwin}`, `own ${linux}`]);
    }),
  );

  it.effect("deploys nowhere when a host's system has no release", () =>
    Effect.gen(function* () {
      const deployed: Array<string> = [];
      const published: Array<string> = [];
      const targets = [of("tower", "x86_64-linux", deployed), of("m1", "aarch64-darwin", deployed)];

      const error = yield* Effect.flip(
        promoting(
          { _tag: "Held", fence: 1, targets, unreachable: [] },
          undefined,
          release,
          published,
        ),
      );

      expect(error).toEqual(
        Release.NoRelease.make({
          project: "calder",
          host: "m1",
          system: "aarch64-darwin",
          built: ["x86_64-linux"],
        }),
      );
      expect([...deployed, ...published]).toEqual([]);
    }),
  );

  const previous = "0000000000000000000000000000000000000002";

  /** A host that accepts the release and then answers `statuses` in turn, the last one from then on. */
  const answering = (
    host: string,
    statuses: ReadonlyArray<HostStatus | null>,
    asked: Array<string>,
  ) => ({
    host,
    system: "x86_64-linux",
    preflight: () => Effect.void,
    deploy: () => Effect.void,
    status: Effect.sync(() => {
      asked.push(host);

      return statuses[Math.min(asked.filter((h) => h === host).length, statuses.length) - 1]!;
    }),
  });

  const held = (...targets: ReadonlyArray<ReturnType<typeof answering>>): Lease => ({
    _tag: "Held",
    fence: 1,
    targets,
    unreachable: [],
  });

  it.effect(
    "waits while a host updates, past the old request's two minutes, until it activates",
    () =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const updating = { ...idle(previous), pending: revision, updating: true };
        const statuses = [...Array.from({ length: 36 }, () => updating), idle(revision)];

        const promotion = yield* Effect.forkChild(
          promoting(held(answering("dev", statuses, asked))),
        );

        yield* TestClock.adjust("2 minutes");
        expect(promotion.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 minute");
        expect(yield* Fiber.join(promotion)).toEqual(
          Release.Live.make({ revision, hosts: ["dev"] }),
        );
        expect(asked).toHaveLength(37);
      }),
  );

  it.effect("counts a host that waits for idle as delivered", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];

      const deferred = {
        ...idle(previous),
        pending: revision,
        deferred: { task: "wait-for-idle" },
      };

      const result = yield* promoting(
        held(answering("dev", [deferred], asked), answering("srv-1", [idle(revision)], asked)),
      );

      expect(result).toEqual(Release.Live.make({ revision, hosts: ["dev", "srv-1"] }));
    }),
  );

  it.effect(
    "fails naming the host and exit code when the host's update for the revision failed",
    () =>
      Effect.gen(function* () {
        const asked: Array<string> = [];

        const failed = {
          ...idle(previous),
          healthy: false,
          lastFailure: { revision, exitCode: 3 },
        };

        const error = yield* Effect.flip(promoting(held(answering("dev", [failed], asked))));

        expect(error).toEqual(
          Release.UpdateFailed.make({ host: "dev", revision, exitCode: 3, incompatible: true }),
        );
        expect(error.message).toBe(
          "dev rejected the release: its update to 4b825dc642cb exited with 3: the release is incompatible with the host",
        );
      }),
  );

  it.effect(
    "settles an older host, which answered the deploy only after its update, at the first read",
    () =>
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const result = yield* promoting(held(answering("dev", [idle(revision)], asked)));

        expect(result).toEqual(Release.Live.make({ revision, hosts: ["dev"] }));
        expect(asked).toEqual(["dev"]);
      }),
  );

  it.effect(
    "gives a host 10 minutes plus its pre-deploy and health startup timeouts, then names what it last showed",
    () =>
      Effect.gen(function* () {
        const asked: Array<string> = [];

        const descriptor = {
          release: {
            preDeployTasks: { "wait-for-idle": { timeoutSec: 900 } },
            health: { startupTimeoutSec: 1800 },
          },
        };

        const promotion = yield* Effect.forkChild(
          promoting(
            held(answering("dev", [idle(previous)], asked)),
            undefined,
            release,
            [],
            descriptor,
          ),
        );

        yield* TestClock.adjust("54 minutes");
        expect(promotion.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 minute");
        const error = yield* Effect.flip(Fiber.join(promotion));

        expect(error).toEqual(
          Release.Unsettled.make({
            host: "dev",
            revision,
            seen: "active 000000000000, pending none",
          }),
        );
      }),
  );
});
