import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import { existsSync } from "node:fs";
import * as Exec from "#/Exec.ts";
import { Config } from "./Config.ts";
import { hostOf } from "./Fleet.ts";

/** The hash a store path's narinfo is named after. */
export const hashOf = (path: string) => /^\/nix\/store\/([a-z0-9]{32})-[^/]+$/.exec(path)?.[1];

/** A pin name the cache accepts (`^[a-z0-9][a-z0-9._-]*$`) from any text, such as `studienbuch-deploy-beta-CALDER_BUNDLE`. */
export const pinName = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "") || "pin";

/** Whether a release for these promotion endpoints goes to a host other than `host`. */
export const leavesHost = (targets: ReadonlyArray<string>, host: string) =>
  targets.some((t) => hostOf(t) !== host);

/**
 * Why a pin failed, and whether the cache serves the path anyway, so that only the pin's retention is missing:
 * also when the cache didn't say, so a host away from a slow cache still gets the deploy it may fetch.
 */
export interface PinFailed {
  readonly reason: string;
  readonly served: boolean;
}

/** The fleet's binary cache, which the hosts substitute from. */
export class Cache extends Context.Service<
  Cache,
  {
    /** Whether the cache serves the path. False when it can't be asked. */
    readonly has: (path: string) => Effect.Effect<boolean>;
    /**
     * Has the cache keep those of the paths it still has for its retention from now on, as ones just published.
     * The fleet's drops paths published over 3 hours ago while it is short of room.
     */
    readonly keep: (paths: ReadonlyArray<string>) => Effect.Effect<void, Exec.ExecError>;
    /**
     * Copies the path's closure into the cache, which keeps it for its retention. With `pin`, the cache also keeps
     * it as that name's release until the next pin. One publish runs at a time, except `urgent` ones, such as a
     * deploy's, which don't wait behind builds sharing their output. Without a publish command, nothing happens.
     * A publish a stop signal ended didn't fail, so it ends interrupted: systemd stops the controller with a
     * SIGTERM to its whole cgroup, which ended deploys' publishes on 8 Dec while the stopping controller still
     * answered their workers. A worker asks again on an interrupt, and the next controller publishes again.
     */
    readonly publish: (
      path: string,
      options?: { readonly pin?: string; readonly urgent?: boolean },
    ) => Effect.Effect<void, Exec.ExecError>;
    /**
     * Keeps the path in the cache as `name`'s release until the next pin of `name`, past the cache's retention:
     * only the pin when the cache serves the path, else a publish of it from this store with the pin. Pins of a
     * name run one at a time, in the order they were asked, so a slow publish can't replace a later pin. Without
     * a publish command, nothing happens and it says false.
     */
    readonly pin: (name: string, path: string) => Effect.Effect<boolean, PinFailed>;
  }
>()("calder/controller/Cache") {}

export const layer = Layer.effect(Cache)(
  Effect.gen(function* () {
    const config = yield* Config;
    const http = yield* HttpClient.HttpClient;
    const spawner = yield* Exec.SpawnerTag;
    const url = config.cache.url.replace(/\/$/, "");
    const command = config.cache.publish;
    // Builds finish in bursts; copying their closures one after another keeps the disks and the link calm.
    const one = Semaphore.makeUnsafe(1);
    const pins = new Map<string, Semaphore.Semaphore>();

    const has = (path: string) => {
      const hash = hashOf(path);

      if (hash === undefined) return Effect.succeed(false);

      return http.head(`${url}/${hash}.narinfo`).pipe(
        Effect.map((r) => r.status === 200),
        Effect.timeout("20 seconds"),
        Effect.orElseSucceed(() => false),
      );
    };

    const lookup = (path: string) => {
      const hash = hashOf(path);

      if (hash === undefined) return Effect.succeed(false);

      return http.head(`${url}/${hash}.narinfo`).pipe(
        Effect.timeout("20 seconds"),
        Effect.flatMap((r) =>
          r.status === 200 || r.status === 404
            ? Effect.succeed(r.status === 200)
            : Effect.fail(new Error(`the binary cache answered ${r.status}`)),
        ),
        Effect.retry({ times: 2, schedule: Schedule.spaced("2 seconds") }),
        Effect.orElseSucceed(() => undefined),
      );
    };

    const send = (argv: ReadonlyArray<string>, urgent: boolean) => {
      const queue = urgent
        ? <A, E, R>(effect: Effect.Effect<A, E, R>) => effect
        : one.withPermits(1);

      return queue(
        Exec.run(argv).pipe(
          Effect.provideService(Exec.SpawnerTag, spawner),
          Effect.catchIf(Exec.stopped, () => Effect.interrupt),
          Effect.timeoutOrElse({
            duration: "30 minutes",
            orElse: () =>
              Effect.fail(
                Exec.CommandFailed.make({
                  command: argv.join(" "),
                  exitCode: -1,
                  stderr: "timed out after 30 minutes",
                }),
              ),
          }),
          Effect.asVoid,
        ),
      );
    };

    return {
      has,
      keep: (paths) =>
        command === null || paths.length === 0
          ? Effect.void
          : send([...command, "--renew", ...paths], true),
      publish: (path, options = {}) =>
        command === null
          ? Effect.void
          : send(
              [...command, ...(options.pin === undefined ? [] : ["--pin", options.pin]), path],
              options.urgent === true,
            ),
      pin: (name, path) => {
        if (command === null) return Effect.succeed(false);
        const once = pins.get(name) ?? Semaphore.makeUnsafe(1);
        pins.set(name, once);

        return once
          .withPermits(1)(
            Effect.gen(function* () {
              const served = yield* lookup(path);

              const failed = (e: Exec.ExecError) => ({
                reason: e.message,
                served: served !== false,
              });

              if (served === true)
                return yield* send([...command, "--pin-only", name, path], true).pipe(
                  Effect.mapError(failed),
                );

              if (!existsSync(path))
                return yield* Effect.fail({
                  reason:
                    served === undefined
                      ? `the binary cache didn't say whether it serves ${path}, and this host's store doesn't have it`
                      : `the binary cache doesn't serve ${path}, and this host's store doesn't have it`,
                  served: served !== false,
                });
              yield* send([...command, "--pin", name, path], true).pipe(Effect.mapError(failed));
            }),
          )
          .pipe(Effect.as(true));
      },
    };
  }),
);
