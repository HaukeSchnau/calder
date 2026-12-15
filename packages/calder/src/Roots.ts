import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";
import { only, storeDrv } from "#/StorePaths.ts";

/**
 * Keeps derivations from Nix's garbage collector while `dir` holds their indirect roots. `nix build
 * --out-link` of a bare `.drv` path registers one to the derivation itself without building it. The host's
 * Nix daemon must see `dir` at the same path, or it drops the roots as stale (Steps `shellRoots`).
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
        "--option",
        "substitute",
        "false",
        "--out-link",
        join(dir, randomUUID().slice(0, 8)),
        "--",
        ...only(some),
      ]);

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
