import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cache, hashOf, layer } from "#/controller/Cache.ts";
import { config } from "./config.ts";

// Paths this host's store has: the cache publishes only what it has.
const [here, there] = readdirSync("/nix/store")
  .map((name) => `/nix/store/${name}`)
  .filter((path) => hashOf(path) !== undefined && existsSync(path));

const gone = `/nix/store/${"a".repeat(32)}-gone`;

/**
 * The real cache service, whose publish command is a script that records its arguments once it ends, takes a
 * second for `slow`, and fails when told to, and whose cache serves the narinfos of `served`. Returns its layer
 * and what the command was asked.
 */
const fake = (
  served: ReadonlyArray<string>,
  options: {
    readonly fails?: boolean;
    readonly slow?: string;
    readonly sleep?: number;
    readonly unanswered?: number;
  } = {},
) => {
  let unanswered = options.unanswered ?? 0;
  const dir = mkdtempSync(join(tmpdir(), "calder-pin-"));
  const asked = join(dir, "asked");
  const command = join(dir, "nix-cache-publish");

  writeFileSync(
    command,
    [
      "#!/bin/sh",
      options.slow === undefined ? "" : `[ "$3" = ${options.slow} ] && sleep ${options.sleep ?? 1}`,
      `echo "$@" >> ${asked}`,
      options.fails === true ? 'echo "nix-cache-publish: not in the cache" >&2; exit 1' : "",
    ].join("\n"),
  );
  chmodSync(command, 0o755);

  return {
    layer: layer.pipe(
      Layer.provide(config({ cache: { url: "http://cache.test", publish: [command] } })),
      Layer.provide(
        BunChildProcessSpawner.layer.pipe(Layer.provide([BunFileSystem.layer, BunPath.layer])),
      ),
      Layer.provide(
        Layer.succeed(HttpClient.HttpClient)(
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(null, {
                  status:
                    unanswered-- > 0
                      ? 502
                      : served.some((p) => request.url.endsWith(`/${hashOf(p)}.narinfo`))
                        ? 200
                        : 404,
                }),
              ),
            ),
          ),
        ),
      ),
    ),
    asked: () => (existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n") : []),
  };
};

describe("a pin in the binary cache", () => {
  it.live("only pins a path the cache serves", () => {
    const cache = fake([here!]);

    return Effect.gen(function* () {
      expect(yield* (yield* Cache).pin("host-mbp", here!)).toBe(true);
      expect(cache.asked()).toEqual([`--pin-only host-mbp ${here}`]);
    }).pipe(Effect.provide(cache.layer));
  });

  it.live("publishes a path only this store has, with the pin", () => {
    const cache = fake([]);

    return Effect.gen(function* () {
      yield* (yield* Cache).pin("host-srv-2", here!);

      expect(cache.asked()).toEqual([`--pin host-srv-2 ${here}`]);
    }).pipe(Effect.provide(cache.layer));
  });

  it.live("fails, asking nothing, for a path neither the cache nor this store has", () => {
    const cache = fake([]);

    return Effect.gen(function* () {
      const exit = yield* Effect.exit((yield* Cache).pin("host-mbp", gone));

      expect(exit).toEqual(
        Exit.fail({
          reason: `the binary cache doesn't serve ${gone}, and this host's store doesn't have it`,
          served: false,
        }),
      );
      expect(cache.asked()).toEqual([]);
    }).pipe(Effect.provide(cache.layer));
  });

  it.live("asks again when the cache doesn't answer whether it serves a path", () => {
    const cache = fake([here!], { unanswered: 2 });

    return Effect.gen(function* () {
      expect(yield* (yield* Cache).pin("host-mbp", here!)).toBe(true);
      expect(cache.asked()).toEqual([`--pin-only host-mbp ${here}`]);
    }).pipe(Effect.provide(cache.layer));
  });

  it.live(
    "counts a path the cache never said it lacks as one a host may fetch, so its deploy goes on",
    () => {
      const cache = fake([], { unanswered: 3 });

      return Effect.gen(function* () {
        const exit = yield* Effect.exit((yield* Cache).pin("host-mbp", gone));

        expect(exit).toEqual(
          Exit.fail({
            reason: `the binary cache didn't say whether it serves ${gone}, and this host's store doesn't have it`,
            served: true,
          }),
        );
        expect(cache.asked()).toEqual([]);
      }).pipe(Effect.provide(cache.layer));
    },
  );

  it.live("fails with what the cache said, and whether it serves the path, when a pin fails", () =>
    Effect.gen(function* () {
      // Served: as when the cache dropped the path between the look and the pin. Not served: the publish failed.
      for (const served of [true, false]) {
        const cache = fake(served ? [here!] : [], { fails: true });

        const error = yield* Effect.flip(
          Effect.gen(function* () {
            return yield* (yield* Cache).pin("host-mbp", here!);
          }).pipe(Effect.provide(cache.layer)),
        );

        expect(error.served).toBe(served);
        expect(error.reason).toContain("nix-cache-publish: not in the cache");
      }
    }),
  );

  it.live("keeps the later of two pins of a name when the earlier one is slow", () => {
    const cache = fake([here!, there!], { slow: here! });

    return Effect.gen(function* () {
      const pins = yield* Cache;
      const older = yield* Effect.forkChild(pins.pin("host-mbp", here!));
      yield* Effect.sleep("100 millis");
      yield* pins.pin("host-mbp", there!);
      yield* Fiber.join(older);

      expect(cache.asked()).toEqual([
        `--pin-only host-mbp ${here}`,
        `--pin-only host-mbp ${there}`,
      ]);
    }).pipe(Effect.provide(cache.layer));
  });

  it.live("frees a name for the next pin when a pin is interrupted", () => {
    // As when its run is cancelled while the cache stalls.
    const cache = fake([here!, there!], { slow: here!, sleep: 600 });

    return Effect.gen(function* () {
      const pins = yield* Cache;
      const stalled = yield* Effect.forkChild(pins.pin("host-mbp", here!));
      yield* Effect.sleep("100 millis");
      yield* Fiber.interrupt(stalled);

      expect(yield* pins.pin("host-mbp", there!).pipe(Effect.timeout("5 seconds"))).toBe(true);
      expect(cache.asked()).toEqual([`--pin-only host-mbp ${there}`]);
    }).pipe(Effect.provide(cache.layer));
  });
});

describe("keeping paths in the binary cache", () => {
  it.live("renews them in one call, and asks nothing about none", () => {
    const cache = fake([]);

    return Effect.gen(function* () {
      const { keep } = yield* Cache;
      yield* keep([]);
      yield* keep([here!, gone]);
      expect(cache.asked()).toEqual([`--renew ${here} ${gone}`]);
    }).pipe(Effect.provide(cache.layer));
  });
});
