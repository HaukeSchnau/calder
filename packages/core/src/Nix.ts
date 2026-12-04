import type { FlakeRef } from "./Flake.ts";
import type { BuildFailed, Infrastructure, StorePath } from "./Calder.ts";
import { make, type Reserve, type Step } from "./Step.ts";

/**
 * A derivation of the repository's flake. Nix decides whether anything needs building, and the value
 * is the output path.
 *
 * `reserve` is for a build that holds much memory on the host Nix sends it to, which a Calder agent
 * shares with its jobs, such as a NixOS test whose VMs lock theirs: the build waits until `memory` bytes
 * fit beside the agent's jobs and other reserves, and while it runs the agent takes only jobs that fit
 * beside it and the evaluator agents on its host evaluate nothing. Nix picks the builder, so the build
 * must be one that only the agent's host takes.
 */
export const build = (
  ref: FlakeRef<"packages" | "checks" | "attr">,
  options: { readonly name?: string; readonly reserve?: Reserve } = {},
): Step<StorePath, BuildFailed | Infrastructure> =>
  make("build", options.name ?? [ref.name, ...(ref.path ?? [])].join("."), {
    _tag: "Build",
    ref,
    ...(options.reserve === undefined ? {} : { reserve: options.reserve }),
  }) as Step<StorePath, BuildFailed | Infrastructure>;
