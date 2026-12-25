import {
  Cache,
  CurrentRun,
  Fleet,
  Git,
  Calder,
  type HostStatus,
  type Rejected,
  type StorePath,
  type Target,
} from "@calder-ci/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Duration from "effect/Duration";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export class Live extends Calder.Result<Live>("@calder-ci/std/Release")("Live", {
  revision: Schema.String,
  hosts: Schema.Array(Schema.String),
}) {}

export class Skipped extends Calder.Result<Skipped>("@calder-ci/std/Release")("Skipped", {
  reason: Schema.Literals(["Superseded"]),
}) {}

export class NotReady extends Calder.Failure<NotReady>("@calder-ci/std/Release")("NotReady", {
  url: Schema.String,
  revision: Schema.String,
  seen: Schema.NullOr(Schema.String),
}) {
  override get message() {
    return `${this.url} did not report ${this.revision.slice(0, 12)} in time (last seen ${this.seen ?? "nothing"})`;
  }
}

export class NoHosts extends Calder.Failure<NoHosts>("@calder-ci/std/Release")("NoHosts", {
  project: Schema.String,
}) {
  override get message() {
    return `no host runs ${this.project}: no promotion endpoint's /health lists its app, or none answered`;
  }
}

export class Unreachable extends Calder.Failure<Unreachable>("@calder-ci/std/Release")(
  "Unreachable",
  {
    project: Schema.String,
    hosts: Schema.Array(Schema.String),
  },
) {
  override get message() {
    return `${this.hosts.join(", ")} didn't answer /health, so Calder can't tell whether ${this.project} runs there; nothing was deployed`;
  }
}

export class NoRelease extends Calder.Failure<NoRelease>("@calder-ci/std/Release")("NoRelease", {
  project: Schema.String,
  host: Schema.String,
  system: Schema.String,
  built: Schema.Array(Schema.String),
}) {
  override get message() {
    return `${this.host} runs ${this.system}, but ${this.project} has no release built for it (only for ${this.built.join(", ")}); nothing was deployed`;
  }
}

export class UpdateFailed extends Calder.Failure<UpdateFailed>("@calder-ci/std/Release")(
  "UpdateFailed",
  {
    host: Schema.String,
    revision: Schema.String,
    exitCode: Schema.Number,
    incompatible: Schema.Boolean,
  },
) {
  override get message() {
    const why = this.incompatible ? ": the release is incompatible with the host" : "";

    return `${this.host} rejected the release: its update to ${this.revision.slice(0, 12)} exited with ${this.exitCode}${why}`;
  }
}

export class Unsettled extends Calder.Failure<Unsettled>("@calder-ci/std/Release")("Unsettled", {
  host: Schema.String,
  revision: Schema.String,
  seen: Schema.String,
}) {
  override get message() {
    return `${this.host} neither activated ${this.revision.slice(0, 12)} nor deferred it in time (its status last showed ${this.seen})`;
  }
}

/** A project's release per Nix system, such as `{ "x86_64-linux": path, "aarch64-darwin": path }`. */
export interface Releases {
  readonly [system: string]: StorePath;
}

const every = (interval: Duration.Input, deadline: Duration.Input) =>
  Schedule.spaced(interval).pipe(Schedule.upTo({ duration: deadline }));

/**
 * Whether a host refuses the release only because its compiled configuration doesn't have the
 * release's topology yet: infra adopts it with a lock bump and a switch, which follow the push.
 */
const awaitsSwitch = (e: Rejected) =>
  e.status === 409 &&
  e.reason
    .split("; ")
    .every(
      (reason) =>
        reason === "Release topology differs from the host-compatible contract" ||
        reason.startsWith("host-managed maintenance job is not declared by the candidate"),
    );

/** What a host's status says about its update to one revision. */
type Outcome =
  | { readonly _tag: "Updating" }
  | { readonly _tag: "Activated" }
  /** Delivered, and waiting for a pre-deploy task, such as `wait-for-idle`, before it activates. */
  | { readonly _tag: "Deferred"; readonly task: string }
  | { readonly _tag: "Failed"; readonly exitCode: number; readonly incompatible: boolean }
  /** Not queued yet, or a host that didn't answer. */
  | { readonly _tag: "Undecided" };

const outcome = (status: HostStatus | null, revision: string): Outcome => {
  if (status === null) return { _tag: "Undecided" };

  if (status.updating) return { _tag: "Updating" };

  if (status.revision === revision) return { _tag: "Activated" };

  if (status.pending === revision && status.deferred !== null)
    return { _tag: "Deferred", task: status.deferred.task };

  if (status.lastFailure?.revision === revision)
    return {
      _tag: "Failed",
      exitCode: status.lastFailure.exitCode,
      incompatible: status.healthy === false,
    };

  return { _tag: "Undecided" };
};

const shown = (status: HostStatus | null) => {
  if (status === null) return "no answer";
  const short = (revision: string | null) => revision?.slice(0, 12) ?? "none";

  return [
    `active ${short(status.revision)}`,
    `pending ${short(status.pending)}`,
    ...(status.updating ? ["updating"] : []),
  ].join(", ");
};

const ReleaseWaits = Schema.Struct({
  release: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        preDeployTasks: Schema.optional(
          Schema.Record(
            Schema.String,
            Schema.Struct({ timeoutSec: Schema.optional(Schema.Number) }),
          ),
        ),
        health: Schema.optional(
          Schema.NullOr(Schema.Struct({ startupTimeoutSec: Schema.optional(Schema.Number) })),
        ),
      }),
    ),
  ),
});

const releaseWaits = Schema.decodeUnknownOption(ReleaseWaits);

/**
 * 10 minutes, plus what the host may wait for before it activates or rolls back: the release's
 * pre-deploy tasks and its health check's startup.
 */
const settleMillis = (descriptor: unknown) => {
  const release = Option.getOrUndefined(releaseWaits(descriptor))?.release;

  const tasks = Object.values(release?.preDeployTasks ?? {}).reduce(
    (sum, t) => sum + (t.timeoutSec ?? 900),
    0,
  );

  return 600_000 + (tasks + (release?.health?.startupTimeoutSec ?? 60)) * 1000;
};

const Readiness = Schema.Struct({ revision: Schema.optional(Schema.String) });

/** Polls a readiness URL until its JSON reports `revision`. */
export const awaitReadiness = Effect.fn("Release.awaitReadiness")(function* (
  url: string,
  revision: string,
) {
  const client = yield* HttpClient.HttpClient;
  let seen: string | null = null;

  const check = client.get(url).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Readiness)),
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => ({ revision: undefined })),
    Effect.flatMap((body) => {
      seen = body.revision ?? seen;

      return body.revision === revision
        ? Effect.void
        : Effect.fail(NotReady.make({ url, revision, seen }));
    }),
  );

  yield* check.pipe(Effect.retry({ schedule: every("5 seconds", "5 minutes") }));
});

/**
 * Promotes a release to the project's hosts. Takes the project's deploy lease (latest wins, so an
 * older run gives way to a newer one), fails when a host can't be reached, none runs the app or one's
 * system has no release (`releases` per system; a single path is the controller's system's),
 * preflights every host, puts each release a host needs in the binary cache for hosts other than the controller's,
 * checks once that this revision is still the one to deploy (`Git.head`), and hands every host the release at once
 * with the lease's fencing token.
 *
 * A host queues the release and updates in the background, so the promotion then reads each host's
 * status every 5 seconds until the revision is active there, or delivered and waiting for a pre-deploy
 * task such as `wait-for-idle`, which counts as promoted. It fails when the host's update exits
 * non-zero, or when the host shows neither within 10 minutes plus the release's pre-deploy
 * timeouts and its health check's startup timeout.
 * Older hosts answer only after the update, so their status is settled at the first read. Readiness is
 * checked only when every host activated.
 *
 * A host that refuses the release only for its topology is waiting for infra's lock bump, so the
 * promotion asks again every 30 seconds for an hour, until a newer run is ready to promote instead.
 */
export const promote = Effect.fn("Release.promote")(function* (
  releases: StorePath | Releases,
  options: { readonly readiness?: string } = {},
) {
  const run = yield* CurrentRun;
  const bySystem: Releases = typeof releases === "string" ? { [run.system]: releases } : releases;
  const branch = run.branch;

  if (branch === undefined)
    return yield* Effect.die(new Error("Release.promote needs a branch to check the head against"));

  const lease = yield* Fleet.deploying(run.project, { queue: "latest-wins" });

  if (lease._tag === "Replaced") return Skipped.make({ reason: "Superseded" });

  if (lease.unreachable.length > 0)
    return yield* Unreachable.make({ project: run.project, hosts: lease.unreachable });

  if (lease.targets.length === 0) return yield* NoHosts.make({ project: run.project });
  const missing = lease.targets.find((t) => bySystem[t.system] === undefined);

  if (missing !== undefined) {
    return yield* NoRelease.make({
      project: run.project,
      host: missing.host,
      system: missing.system,
      built: Object.keys(bySystem),
    });
  }

  const descriptor = yield* run.descriptor;
  const current = Effect.map(Git.head(branch), (head) => head === run.revision);

  const preflight = (target: Target) =>
    Effect.gen(function* () {
      if (!(yield* current)) return false;
      yield* target.preflight(descriptor);

      return true;
    }).pipe(Effect.retry({ while: awaitsSwitch, schedule: every("30 seconds", "1 hour") }));

  const preflighted = yield* Effect.forEach(lease.targets, preflight, { concurrency: "unbounded" });

  if (preflighted.includes(false)) return Skipped.make({ reason: "Superseded" });
  const systems = new Set(lease.targets.map((t) => t.system));
  yield* Effect.forEach(
    systems,
    (system) => Cache.publish(bySystem[system]!, system === run.system ? {} : { system }),
    { discard: true },
  );

  if ((yield* Git.head(branch)) !== run.revision) return Skipped.make({ reason: "Superseded" });

  yield* Effect.forEach(
    lease.targets,
    (target) =>
      target.deploy({ revision: run.revision, storePath: bySystem[target.system]! }).pipe(
        Effect.retry({
          while: (e) => e._tag === "Busy",
          schedule: every("10 seconds", "5 minutes"),
        }),
      ),
    { concurrency: "unbounded", discard: true },
  );

  const within = settleMillis(descriptor);

  const settle = (target: Target) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + within;

      while (true) {
        const status = yield* target.status;
        const now = outcome(status, run.revision);

        if (now._tag === "Activated") return now;

        if (now._tag === "Deferred") {
          yield* Effect.logInfo(`${target.host} waits for ${now.task}`);

          return now;
        }

        if (now._tag === "Failed") {
          return yield* UpdateFailed.make({
            host: target.host,
            revision: run.revision,
            exitCode: now.exitCode,
            incompatible: now.incompatible,
          });
        }

        if ((yield* Clock.currentTimeMillis) >= deadline)
          return yield* Unsettled.make({
            host: target.host,
            revision: run.revision,
            seen: shown(status),
          });
        yield* Effect.sleep("5 seconds");
      }
    });

  const settled = yield* Effect.forEach(lease.targets, settle, { concurrency: "unbounded" });

  if (options.readiness !== undefined && settled.every((s) => s._tag === "Activated"))
    yield* awaitReadiness(options.readiness, run.revision);

  return Live.make({ revision: run.revision, hosts: lease.targets.map((t) => t.host) });
}, Effect.scoped);
