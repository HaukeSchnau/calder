import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Flake } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vite-plus/test";
import type { Job as JobSpec } from "#/Protocol.ts";
import { inShell } from "#/worker/Steps.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

const shell = Flake.make({ packages: [], checks: [], devShells: ["ci"] }).devShells.ci;

const github = (rev: string) => ({
  type: "github",
  owner: "NixOS",
  repo: "nixpkgs",
  rev,
  narHash: "sha256-IoNisKcGbUjdd45qCqywGMCYmZ5EnkxezvLII0FWwNA=",
  lastModified: 1,
});

const [a, b] = [
  "02c087f3fe673c9e317f206a627cb6b910336dbe",
  "c59305bab2065cfecc4944690d9eedbb56f3a9fa",
];

/** Puts shell scripts before the programs of their names until the test ends. */
const programs = (dir: string, scripts: Readonly<Record<string, string>>) => {
  const bin = join(dir, "bin");
  mkdirSync(bin);

  for (const [name, script] of Object.entries(scripts))
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  onTestFinished(() => void (process.env.PATH = path));
};

describe("a task's dev shell", () => {
  it.live.skipIf(spawnSync("nix", ["--version"]).status !== 0)(
    "is the plan's derivation with bash from the flake's own nixpkgs, or the flake where the store lacks it, rooted by a profile",
    () =>
      Effect.gen(function* () {
        const workspace = mkdtempSync(join(tmpdir(), "calder-devshell-"));

        const lock = (nixpkgs: string | ReadonlyArray<string>) =>
          writeFileSync(
            join(workspace, "flake.lock"),
            JSON.stringify({
              version: 7,
              root: "root",
              nodes: {
                root: { inputs: { nixpkgs, tools: "tools" } },
                nixpkgs: { locked: github(a) },
                tools: {
                  inputs: { nixpkgs: "nixpkgs_2" },
                  locked: {
                    type: "github",
                    owner: "o",
                    repo: "tools",
                    rev: b,
                    narHash: "sha256-AAAA",
                  },
                },
                nixpkgs_2: { locked: github(b) },
              },
            }),
          );

        // Stands in for the derivation in the store.
        const drv = join(workspace, "0000-nix-shell.drv");
        writeFileSync(drv, "");
        programs(workspace, { "nix-store": `[ "$1 $2" = "--check-validity ${drv}" ]` });

        const job = {
          run: { flake: "git+file:///mirror?rev=abc", revision: "abc", system: "x86_64-linux" },
          shells: { "devShells.x86_64-linux.ci": drv },
        } as unknown as Extract<JobSpec, { _tag: "Step" }>;

        const profile = join(workspace, ".calder-shell");
        const command = (j = job) => inShell(j, workspace, shell, ["bash", "-c", "true"], profile);

        lock("nixpkgs");
        expect(yield* command()).toEqual([
          "nix",
          "develop",
          `${drv}^*`,
          "--override-flake",
          "nixpkgs",
          expect.stringMatching(new RegExp(`^github:NixOS/nixpkgs/${a}\\?`)),
          "--profile",
          profile,
          "--command",
          "bash",
          "-c",
          "true",
        ]);
        // A nixpkgs that follows another input's is that one.
        lock(["tools", "nixpkgs"]);
        expect((yield* command())[5]).toMatch(new RegExp(`^github:NixOS/nixpkgs/${b}\\?`));

        // An agent's store lacks the controller's derivation.
        const agent = {
          ...job,
          shells: {
            "devShells.x86_64-linux.ci": "/nix/store/00000000000000000000000000000000-missing.drv",
          },
        };

        expect(yield* command(agent)).toEqual([
          "nix",
          "develop",
          "git+file:///mirror?rev=abc#devShells.x86_64-linux.ci",
          "--profile",
          profile,
          "--command",
          "bash",
          "-c",
          "true",
        ]);
      }).pipe(Effect.provide(processes)),
  );

  it.live.each([
    ["Nix collected the derivation while the shell's bash was looked up", true],
    ["the store holds the derivation's file without knowing it", false],
  ] as const)("is the flake's once %s", ([, collected]) =>
    Effect.gen(function* () {
      const workspace = mkdtempSync(join(tmpdir(), "calder-devshell-"));
      const drv = join(workspace, "0000-nix-shell.drv");
      writeFileSync(drv, "");
      writeFileSync(
        join(workspace, "flake.lock"),
        JSON.stringify({
          version: 7,
          root: "root",
          nodes: { root: { inputs: { nixpkgs: "nixpkgs" } }, nixpkgs: { locked: github(a) } },
        }),
      );

      // Collected, its file is gone too. One that a stopped job left behind stays.
      programs(workspace, {
        nix: collected ? `rm ${drv}` : "",
        "nix-store": collected ? `[ -e ${drv} ]` : "exit 1",
      });

      const job = {
        run: { flake: "git+file:///mirror?rev=abc", revision: "abc", system: "aarch64-darwin" },
        shells: { "devShells.aarch64-darwin.ci": drv },
      } as unknown as Extract<JobSpec, { _tag: "Step" }>;

      const command = yield* inShell(job, workspace, shell, ["true"], join(workspace, "profile"));
      expect(command[2]).toBe("git+file:///mirror?rev=abc#devShells.aarch64-darwin.ci");
    }).pipe(Effect.provide(processes)),
  );
});
