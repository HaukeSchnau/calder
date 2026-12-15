import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";
import { only, storeDrv } from "#/StorePaths.ts";

/** The store paths `dir` holds roots for. */
export const held = (dir: string) =>
  Effect.try(() => {
    mkdirSync(dir, { recursive: true });

    return new Set(readdirSync(dir).map((name) => readlinkSync(join(dir, name))));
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

    const root = (some: ReadonlyArray<string>) => {
      const link = join(dir, randomUUID().slice(0, 8));
      const paths = only(some);

      return Exec.run([
        "nix",
        "--extra-experimental-features",
        "nix-command",
        "build",
        ...(options.substitute === false ? ["--option", "substitute", "false"] : []),
        "--out-link",
        link,
        "--",
        ...paths,
      ]).pipe(
        // Nix makes each link before it registers the root, so a failed call can leave a link that holds nothing.
        Effect.tapError(() =>
          Effect.sync(() =>
            paths.forEach((_, i) => rmSync(i === 0 ? link : `${link}-${i}`, { force: true })),
          ),
        ),
      );
    };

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
