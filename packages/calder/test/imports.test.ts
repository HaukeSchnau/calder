import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Imports from "#/worker/Imports.ts";
import type { Repo } from "#/worker/Repo.ts";
import { memoryRepo } from "./memory-repo.ts";

// The repository is in memory; nothing here runs git.
const noProcesses = ChildProcessSpawner.make(() =>
  Effect.die(new Error("no processes in this test")),
);

const graphOf = (
  r: Repo,
  workspace: ReadonlyArray<string> = ["packages/contracts", "apps/server", "apps/web"],
) =>
  Imports.make(r, workspace).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noProcesses),
  );

const fixture = memoryRepo({
  "package.json": JSON.stringify({ name: "root" }),
  "packages/contracts/package.json": JSON.stringify({
    name: "@t3/contracts",
    exports: { ".": { types: "./src/index.ts", import: "./src/index.ts" }, "./*": "./src/*.ts" },
  }),
  "packages/contracts/src/index.ts": `export * from "./schema.js"`,
  "packages/contracts/src/schema.ts": `export const a = 1`,
  "packages/contracts/src/settings.ts": `import type { Opts } from "./types"\nexport const s = 1`,
  "packages/contracts/src/types.d.ts": `export type Opts = {}`,
  "apps/server/package.json": JSON.stringify({ name: "server" }),
  "apps/server/src/git.ts": `import { a } from "@t3/contracts"\nimport { s } from "@t3/contracts/settings"\nimport * as Effect from "effect/Effect";`,
  "apps/server/src/git.test.ts": `import {\n  thing,\n} from "./git.ts"\nvi.mock("./mocked")\nconst fixtures = new URL("./fixtures/repo", import.meta.url)`,
  "apps/server/src/mocked/index.ts": `export {}`,
  "apps/server/src/fixtures/repo/HEAD": "ref: refs/heads/main",
  "apps/server/src/plugin.ts": `export const load = (name: string) => import(name)`,
  "apps/server/src/plugin.test.ts": `// calder: always\nimport { load } from "./plugin"`,
  "apps/server/src/quoted.test.ts": `const marker = "// calder: always"`,
  "apps/server/README.md": "docs",
  "apps/web/package.json": JSON.stringify({ name: "web" }),
  "apps/web/src/app.test.tsx": `import { x } from "~/lib/x"`,
  "apps/web/src/lib/x.ts": `export const x = 1`,
});

describe("Imports", () => {
  it.effect("follows relative, workspace, type-only and mocked imports to repository files", () =>
    Effect.gen(function* () {
      const graph = yield* graphOf(fixture);

      const closure = yield* graph.closure(["apps/server/src/git.test.ts"], {
        aliases: {},
        types: true,
      });

      expect([...closure].toSorted()).toEqual([
        "apps/server/src/fixtures/repo",
        "apps/server/src/git.test.ts",
        "apps/server/src/git.ts",
        "apps/server/src/mocked/index.ts",
        "packages/contracts/src/index.ts",
        "packages/contracts/src/schema.ts",
        "packages/contracts/src/settings.ts",
        "packages/contracts/src/types.d.ts",
      ]);
      // At run time the type-only import is gone.
      expect(
        yield* graph.closure(["apps/server/src/git.test.ts"], { aliases: {}, types: false }),
      ).not.toContain("packages/contracts/src/types.d.ts");
    }),
  );

  it.effect("resolves aliases and widens a computed import to its package", () =>
    Effect.gen(function* () {
      const graph = yield* graphOf(fixture);
      expect(
        [
          ...(yield* graph.closure(["apps/web/src/app.test.tsx"], {
            aliases: { "~": "apps/web/src" },
            types: false,
          })),
        ].toSorted(),
      ).toEqual(["apps/web/src/app.test.tsx", "apps/web/src/lib/x.ts"]);
      expect(
        yield* graph.closure(["apps/server/src/plugin.test.ts"], { aliases: {}, types: false }),
      ).toContain("apps/server");
      expect(graph.always("apps/server/src/plugin.test.ts")).toBe(true);
      expect(graph.always("apps/server/src/git.test.ts")).toBe(false);
      yield* graph.closure(["apps/server/src/quoted.test.ts"], { aliases: {}, types: false });
      expect(graph.always("apps/server/src/quoted.test.ts")).toBe(false);
    }),
  );

  it.effect("tells the files that name a Nix command from those that only mention Nix", () =>
    Effect.gen(function* () {
      const calls = {
        "eval.ts": `Exec.run(["nix", "--version"])`,
        "store.ts": `spawnSync("nix-store", ["--realise"])`,
        "script.ts": "execSync(`nix build .#app`)",
        "path.ts": `const bin = "/run/current-system/sw/bin/nix"`,
      };

      const mentions = {
        "docs.ts": `// runs nix eval, see https://nix.dev\nconst dir = "/nix/store"`,
        "name.ts": `import { a } from "nix-darwin"\nconst file = "flake.nix"`,
      };

      const graph = yield* graphOf(memoryRepo({ ...calls, ...mentions }), []);
      const files = [...Object.keys(calls), ...Object.keys(mentions)];
      yield* graph.closure(files, { aliases: {}, types: false });
      expect(files.filter(graph.nix)).toEqual(Object.keys(calls));
    }),
  );

  it.effect("finds a package's data files, without code or docs", () =>
    Effect.gen(function* () {
      const graph = yield* graphOf(fixture);
      expect(graph.packageOf("apps/server/src/git.ts")).toBe("apps/server");
      expect(graph.data("apps/server")).toEqual([
        "apps/server/package.json",
        "apps/server/src/fixtures/repo/HEAD",
      ]);
      expect(graph.match(["apps/server/**/*.test.ts"])).toEqual([
        "apps/server/src/git.test.ts",
        "apps/server/src/plugin.test.ts",
        "apps/server/src/quoted.test.ts",
      ]);
    }),
  );

  it.effect("a single-package repository's data files belong to its root package", () =>
    Effect.gen(function* () {
      const graph = yield* graphOf(
        memoryRepo({
          "package.json": JSON.stringify({ name: "app" }),
          "README.md": "docs",
          "src/a.ts": "export const a = 1",
          "src/a.test.ts": `import { a } from "./a"`,
          "src/__snapshots__/a.test.ts.snap": "exports[`a`] = `1`",
        }),
        [],
      );

      expect(graph.data(graph.packageOf("src/a.test.ts"))).toEqual([
        "package.json",
        "src/__snapshots__/a.test.ts.snap",
      ]);
    }),
  );

  it.effect("follows subpath imports through the nearest manifest's imports", () =>
    Effect.gen(function* () {
      const graph = yield* graphOf(
        memoryRepo({
          "package.json": JSON.stringify({ name: "root" }),
          "packages/calder/package.json": JSON.stringify({
            name: "calder",
            imports: { "#/*": "./src/*", "#config": { node: "./config.ts" } },
          }),
          "packages/calder/config.ts": "export {}",
          "packages/calder/src/Exec.ts": "export const run = 1",
          "packages/calder/src/worker/Steps.ts": `import { run } from "#/Exec.ts"`,
          "packages/calder/test/steps.test.ts": `import { run } from "#/worker/Steps.ts"\nimport "#config"`,
          "packages/calder/test/unmapped.test.ts": `import "#nowhere"`,
        }),
        ["packages/calder"],
      );

      const follow = { aliases: {}, types: false };

      expect(
        [...(yield* graph.closure(["packages/calder/test/steps.test.ts"], follow))].toSorted(),
      ).toEqual([
        "packages/calder/config.ts",
        "packages/calder/src/Exec.ts",
        "packages/calder/src/worker/Steps.ts",
        "packages/calder/test/steps.test.ts",
      ]);
      // A specifier the map doesn't explain counts the whole package rather than nothing.
      expect(yield* graph.closure(["packages/calder/test/unmapped.test.ts"], follow)).toContain(
        "packages/calder",
      );
    }),
  );
});
