import { describe, expect, it } from "@effect/vitest";
import { Cmd, Flake } from "@calder-ci/core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Bun from "#/Bun.ts";

const shell = Flake.make({ packages: [], checks: [], devShells: ["ci"] }).devShells.ci;

/**
 * Runs a `Bun.install` setup's command in a scratch repository against a stand-in for bun, which
 * records where it ran, its arguments and which of `watch` existed then. `prepare` lays out the
 * repository first.
 */
const run = (
  setup: ReturnType<typeof Bun.install>,
  prepare: (repo: string) => void,
  watch: ReadonlyArray<string>,
) => {
  const repo = mkdtempSync(join(tmpdir(), "bun-install-"));
  const bin = mkdtempSync(join(tmpdir(), "bun-install-bin-"));
  const log = join(bin, "log");
  prepare(repo);
  writeFileSync(
    join(bin, "bun"),
    `#!/usr/bin/env bash
{
  echo "cwd $PWD"
  echo "args $*"
  for path in ${watch.map((path) => `"${join(repo, path)}"`).join(" ")}; do
    if [ -e "$path" ] || [ -L "$path" ]; then echo "has \${path#${repo}/}"; else echo "lacks \${path#${repo}/}"; fi
  done
} >>"${log}"
`,
    { mode: 0o755 },
  );

  if (setup.def._tag !== "Setup") throw new Error("not a setup");
  const [command, ...args] = Cmd.render(setup.def.run, {}, {});

  execFileSync(command!, args, {
    cwd: repo,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    stdio: ["ignore", "pipe", "pipe"],
  });

  return { repo, log: readFileSync(log, "utf8").trim().split("\n") };
};

const file = (path: string, contents = "") => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, contents);
};

/** What `pnpm install` leaves: packages linked into `node_modules/.pnpm`, in the root and each workspace package. */
const pnpmInstall = (dir: string) => {
  file(join(dir, "node_modules/.pnpm/expo@57.0.26/node_modules/expo/package.json"), "{}");
  file(join(dir, "node_modules/.modules.yaml"), "packageManager: pnpm@12.9.0\n");
  symlinkSync(".pnpm/expo@57.0.26/node_modules/expo", join(dir, "node_modules/expo"));
};

describe("Bun.install", () => {
  it("installs afresh over a node_modules that pnpm installed, workspace packages' included", () => {
    const { log } = run(
      Bun.install({ shell, args: ["--linker", "hoisted"] }),
      (repo) => {
        pnpmInstall(repo);
        mkdirSync(join(repo, "packages/web/node_modules"), { recursive: true });
        symlinkSync(
          "../../../node_modules/.pnpm/expo@57.0.26/node_modules/expo",
          join(repo, "packages/web/node_modules/expo"),
        );
        // What Calder links for ci.ts, which isn't an install.
        mkdirSync(join(repo, ".calder"));
        symlinkSync(tmpdir(), join(repo, ".calder/node_modules"));
      },
      ["node_modules", "packages/web/node_modules", ".calder/node_modules"],
    );

    expect(log.slice(1)).toEqual([
      "args install --frozen-lockfile --linker hoisted",
      "lacks node_modules",
      "lacks packages/web/node_modules",
      "has .calder/node_modules",
    ]);
  });

  it("keeps a node_modules that bun installed", () => {
    const { log } = run(
      Bun.install({ shell }),
      (repo) => file(join(repo, "node_modules/expo/package.json"), "{}"),
      ["node_modules/expo/package.json"],
    );

    expect(log.slice(1)).toEqual([
      "args install --frozen-lockfile",
      "has node_modules/expo/package.json",
    ]);
  });

  it("installs afresh in its directory only", () => {
    const { repo, log } = run(
      Bun.install({ shell, dir: "site", name: "site-install" }),
      (repo) => {
        pnpmInstall(join(repo, "site"));
        file(join(repo, "node_modules/kept/package.json"), "{}");
      },
      ["site/node_modules", "node_modules/kept/package.json"],
    );

    expect(log).toEqual([
      `cwd ${join(repo, "site")}`,
      "args install --frozen-lockfile",
      "lacks site/node_modules",
      "has node_modules/kept/package.json",
    ]);
  });
});
