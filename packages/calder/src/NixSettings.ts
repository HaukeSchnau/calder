import * as Effect from "effect/Effect";
import * as Exec from "./Exec.ts";
import { sha256 } from "./Keys.ts";

/**
 * Experimental features that change only how Nix builds or stores, never what an evaluation gives. srv-2
 * enables cgroups for its builders' limits and dev-hauke doesn't, and they evaluate alike.
 */
const buildOnly = new Set([
  "auto-allocate-uids",
  "cgroups",
  "daemon-trust-override",
  "external-builders",
  "local-overlay-store",
  "mounted-ssh-store",
  "read-only-local-store",
]);

/** What `nix --version` says here. */
export const nixVersion = Effect.map(Exec.run(["nix", "--version"]), (out) => out.trim());

/**
 * This host's Nix version, import-from-derivation setting and a hash of `NIX_CONFIG`, which decide what
 * an evaluation gives, and the rest of its configuration that can (`features`): the experimental features
 * that aren't `buildOnly` and the plugins, which can add builtins. "?" where Nix didn't say.
 */
export const nixSettings = Effect.gen(function* () {
  const nix = yield* nixVersion;

  const show = (setting: string) =>
    Exec.run(["nix", "config", "show", setting]).pipe(
      Effect.map((value) => value.trim()),
      Effect.orElseSucceed(() => "?"),
    );

  const ifd = yield* show("allow-import-from-derivation");
  const experimental = yield* show("experimental-features");
  const plugins = yield* show("plugin-files");

  const features =
    experimental === "?" || plugins === "?"
      ? "?"
      : [
          ...experimental
            .split(/\s+/)
            .filter((f) => f !== "" && !buildOnly.has(f))
            .toSorted(),
          ...(plugins === "" ? [] : [`plugins ${plugins}`]),
        ].join(" ");

  return { nix, ifd, config: sha256(process.env.NIX_CONFIG ?? "").slice(0, 12), features };
});
