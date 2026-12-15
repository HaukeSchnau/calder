import { cmd, Files, type Flake, Setup, type Step } from "@calder-ci/core";
import { strict } from "@calder-ci/core/Options";

export interface InstallOptions {
  /** The step's name, `install` by default. Name a second install that needs another shell or `keep`. */
  readonly name?: string;
  /** The dev shell with bun. */
  readonly shell?: Flake.FlakeRef<"devShells">;
  /** The agents' platform, for tasks that run there: a setup and its tasks share one. The controller's by default. */
  readonly platform?: Step.Platform;
  /** The directory with its own lockfile, relative to the repository root. The root by default. */
  readonly dir?: string;
  /** Arguments after `bun install --frozen-lockfile`. */
  readonly args?: ReadonlyArray<string>;
  /**
   * More caches that tools check against the sources themselves (`.vite`), as gitignore patterns.
   * Not build output such as `dist`: see `Setup.Options.keep`.
   */
  readonly keep?: ReadonlyArray<string>;
}

const check = strict<InstallOptions>("Bun.install", {
  name: true,
  shell: true,
  platform: true,
  dir: true,
  args: true,
  keep: true,
});

/**
 * `$1` is the directory with the lockfile, the rest are arguments after `bun install --frozen-lockfile`.
 * A slot keeps `node_modules`, and bun installs over one from pnpm without replacing every package pnpm
 * linked into `.pnpm` (hopwatch-152 on srv-2: react-native-worklets stayed pnpm's, and Expo computed
 * the runtime version of the pnpm install). The first install after a move to Bun starts from none,
 * so it also removes the workspace packages' `node_modules`, whose links point into the root's `.pnpm`.
 */
const installScript = `set -euo pipefail
cd "$1"
shift
if [ -d node_modules/.pnpm ]; then
  echo "removing the node_modules directories pnpm installed: bun would keep packages they link" >&2
  find . -name node_modules -type d -prune -exec rm -rf {} +
fi
bun install --frozen-lockfile "$@"`;

/**
 * `bun install` of the committed lockfile as a setup: current as long as manifests, the lockfile,
 * Bun's configuration and the patches it applies are. `node_modules` and TypeScript build info stay
 * across tasks, and `node_modules/.bin` is on PATH. A `node_modules` that pnpm installed is removed
 * first.
 */
export const install = (options: InstallOptions = {}) => {
  check(options, options.name);
  const dir = options.dir ?? ".";
  const inDir = (path: string) => (dir === "." ? path : `${dir}/${path}`);
  const args = [...(options.args ?? [])];

  return Setup.make(options.name ?? "install", {
    ...(options.shell === undefined ? {} : { shell: options.shell }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    inputs: Files.union(
      Files.glob(inDir("**/package.json")),
      Files.optional(
        Files.glob(
          ...["bun.lock", "bun.lockb", "bunfig.toml", ".npmrc", "patches/**/*.patch"].map(inDir),
        ),
      ),
    ),
    run: cmd`bash -c ${installScript} calder-bun ${dir} ${args}`,
    keep: ["node_modules", "*.tsbuildinfo", ...(options.keep ?? [])],
    path: [inDir("node_modules/.bin")],
  });
};
