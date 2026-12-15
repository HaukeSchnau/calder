import * as Effect from "effect/Effect";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";
import { only, storeDrv } from "#/StorePaths.ts";

/**
 * Keeps derivations from Nix's garbage collector while `dir` holds their indirect roots. `nix build
 * --out-link` of a bare `.drv` path registers one to the derivation itself without building it. The host's
 * Nix daemon must see `dir` at the same path, or it drops the roots as stale (Steps `shellRoots`).
 * Derivations `dir` already holds are left out; a batch Nix refuses, such as one with a derivation that is
 * gone already, is rooted one by one, so the rest still get theirs.
 */
export const rootDerivations = (dir: string, drvs: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const held = yield* Effect.try(() => {
      mkdirSync(dir, { recursive: true });

      return new Set(readdirSync(dir).map((name) => readlinkSync(join(dir, name))));
    });

    const missing = [...new Set(drvs)].filter((drv) => storeDrv.test(drv) && !held.has(drv));

    if (missing.length === 0) return;

    const root = (some: ReadonlyArray<string>) =>
      Exec.run([
        "nix",
        "--extra-experimental-features",
        "nix-command",
        "build",
        "--out-link",
        join(dir, randomUUID().slice(0, 8)),
        "--",
        ...only(some),
      ]);

    yield* root(missing).pipe(
      Effect.catch((e) =>
        missing.length === 1
          ? Effect.fail(e)
          : Effect.forEach(missing, (drv) => root([drv]), { discard: true }),
      ),
    );
  });
