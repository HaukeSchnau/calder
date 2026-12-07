import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exec from "./Exec.ts";

/** A derivation's store path. */
export const drvPath = /^\/nix\/store\/[0-9a-df-np-sv-z]{32}-[A-Za-z0-9+._?=-]+\.drv$/;

/** What a publish of a build's outputs came to, as an agent answers its worker (ControllerProxy `serve`). */
export interface Published {
  readonly ok: boolean;
  readonly message: string;
}

/**
 * Puts the outputs of `drv` that this host's store holds into the binary cache with the host's `command`
 * (`calder agent --publish`), which gets their paths as arguments and returns once the cache serves them,
 * such as fleet's `nix-cache-publish`. Only the derivation's own outputs: an agent publishes for a build's
 * worker the outputs of the derivation its job builds and nothing else the worker might name.
 */
export const outputs = (command: string, drv: string) =>
  Effect.gen(function* () {
    if (!drvPath.test(drv))
      return { ok: false, message: `${JSON.stringify(drv)} isn't a derivation's store path` };

    const queried = yield* Exec.exec(["nix-store", "--query", "--outputs", drv]);

    if (queried.exitCode !== 0)
      return {
        ok: false,
        message: `nix-store couldn't read ${drv}'s outputs: ${queried.stderr.trim().split("\n").at(-1)}`,
      };

    const paths = queried.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");

    const answer = yield* Exec.exec(["nix-store", "--check-validity", "--print-invalid", ...paths]);
    const invalid = new Set(answer.stdout.split("\n").map((line) => line.trim()));
    const valid = answer.exitCode === 0 ? paths.filter((p) => !invalid.has(p)) : [];

    if (valid.length === 0)
      return { ok: false, message: `this host's store holds none of ${drv}'s outputs` };
    const started = Date.now();
    const said: Array<string> = [];

    // Its process group, such as nix-cache-publish's `nix copy`, goes when the publish is interrupted.
    const exitCode = yield* Exec.stream([command, ...valid], {}, (stream, line) =>
      Effect.sync(() => {
        if (stream === "stderr" && line.trim() !== "") said.push(line.trim());
      }),
    );

    return exitCode === 0
      ? {
          ok: true,
          message: `published ${valid.join(" ")} in ${Math.round((Date.now() - started) / 1000)} s`,
        }
      : {
          ok: false,
          message: said.slice(-3).join(" ") || `${command} exited with ${exitCode}`,
        };
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.succeed<Published>({ ok: false, message: Cause.pretty(cause) }),
    ),
  );
