import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import * as Exec from "#/Exec.ts";
import { only, storeDrv } from "#/StorePaths.ts";

/**
 * Where the host's Nix registers indirect roots: a link named `registration(root)` to each root (Nix 2.34
 * `LocalStore::addIndirectRoot`). A collection keeps what a root links to only while it is registered here.
 * An agent whose Nix keeps its state outside `/nix/var/nix` finds no roots, and its evaluations die `Unrooted`.
 */
export const Registered = Context.Reference<string>("calder/Roots/Registered", {
  defaultValue: () => "/nix/var/nix/gcroots/auto",
});

const nix32 = "0123456789abcdfghijklmnpqrsvwxyz";

/** The name Nix registers the root at `link` under: its absolute path's SHA-1 in Nix's base-32 (`BaseNix32`). */
export const registration = (link: string) => {
  const bytes = createHash("sha1").update(resolve(link)).digest();
  let name = "";

  for (let n = Math.ceil((bytes.length * 8) / 5) - 1; n >= 0; n--) {
    const [i, j] = [(n * 5) >> 3, (n * 5) % 8];
    name += nix32[((bytes[i]! >> j) | ((bytes[i + 1] ?? 0) << (8 - j))) & 0x1f];
  }

  return name;
};

/**
 * The store paths `dir` holds roots for: its links Nix registered. Nix makes a link at a temporary name,
 * renames it into place and registers it last, so a failed call can leave a link that holds nothing.
 */
export const held = (dir: string) =>
  Effect.gen(function* () {
    const registered = yield* Registered;

    return yield* Effect.try(() => {
      mkdirSync(dir, { recursive: true });

      return new Set(
        readdirSync(dir).flatMap((name) => {
          const link = resolve(dir, name);
          const entry = join(registered, registration(link));

          return lstatSync(entry, { throwIfNoEntry: false }) !== undefined &&
            readlinkSync(entry) === link
            ? [readlinkSync(link)]
            : [];
        }),
      );
    });
  });

/**
 * Keeps derivations from Nix's garbage collector while `dir` holds their indirect roots. `nix build
 * --out-link` of a bare `.drv` path registers one to the derivation itself without building it. The host's
 * Nix daemon must see `dir` at the same path, or it drops the roots as stale (Steps `shellRoots`).
 *
 * Nix fetches a derivation that is gone from the binary caches, where an agent's build publishes its own
 * (WorkerServer `cacheDerivation`). `substitute: false` skips them, for derivations an evaluation has just
 * written, which no cache holds: asking costs each one a collection took 0.7 s.
 */
export const rootDerivations = (
  dir: string,
  drvs: ReadonlyArray<string>,
  options: { readonly substitute?: boolean } = {},
) =>
  Effect.gen(function* () {
    const kept = yield* held(dir);
    const missing = [...new Set(drvs)].filter((drv) => storeDrv.test(drv) && !kept.has(drv));

    if (missing.length === 0) return;

    // Interrupted, as a report out of time is (Runs `reported`), it ends within seconds.
    const root = (some: ReadonlyArray<string>) =>
      Exec.run(
        [
          "nix",
          "--extra-experimental-features",
          "nix-command",
          "build",
          ...(options.substitute === false ? ["--option", "substitute", "false"] : []),
          "--out-link",
          join(dir, randomUUID()),
          "--",
          ...only(some),
        ],
        { forceKillAfter: "5 seconds" },
      );

    yield* root(missing).pipe(
      Effect.catch((e) =>
        missing.length === 1
          ? Effect.fail(e)
          : Effect.forEach(missing, (drv) => Effect.exit(root([drv]))).pipe(
              Effect.flatMap((exits) => exits.find(Exit.isFailure) ?? Effect.void),
            ),
      ),
    );
  });
