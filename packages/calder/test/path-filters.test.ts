import { Event } from "@calder-ci/core";
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as Main from "#/worker/Main.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

const fixture = Effect.gen(function* () {
  const dir = mkdtempSync(join(tmpdir(), "calder-filter-"));

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );

  const git = (...args: Array<string>) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();

  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };

  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "change");

    return git("rev-parse", "HEAD");
  };

  git("init", "-q", "-b", "trunk");
  write("package.json", '{"workspaces":["packages/*"]}');
  write("packages/a/package.json", '{"name":"a","dependencies":{"b":"*"}}');
  write("packages/b/package.json", '{"name":"b"}');
  write("packages/b/file", "before");
  write("boot/last.nix", "before");
  write("src/main.ts", 'import "./dep"');
  write("src/dep.ts", "export {}");
  write("old/name", "renamed");
  const base = commit();
  write("boot/last.nix", "changed only on trunk");
  commit();
  git("checkout", "-qb", "feature", base);

  const plan = (revision: string, event: Event.Event) =>
    Main.plan({
      _tag: "Plan",
      run: {
        id: "app-1",
        project: "app",
        number: 1,
        revision,
        event,
        branch: "feature",
        trust: "pr",
        mirror: join(dir, ".git"),
        flake: `path:${dir}`,
        mirrors: {},
        pipelineDir: join(dir, ".calder"),
        system: "x86_64-linux",
      },
    });

  return { write, git, commit, plan };
});

const core = JSON.stringify(join(import.meta.dirname, "../../core/src/index.ts"));
const pr = Event.pullRequest({ number: 1, base: "trunk" });

const pipeline = (pattern: string) => `
  import { Calder, Files, On, Task, cmd } from ${core};
  const when = Files.glob("${pattern}");
  const vm = Task.make("vm", { run: cmd\`true\` });
  export default Calder.project({ rules: [On.pullRequest({ when }, [vm])] });
`;

describe("pull request file filters", () => {
  it.effect(
    "plans against the merge base and keeps both sides of deletions and renames",
    () =>
      Effect.gen(function* () {
        const { write, git, commit, plan } = yield* fixture;

        write(
          ".calder/ci.ts",
          `
        import { Calder, Files, On, Task, cmd } from ${core};
        const rule = (name, when) => On.pullRequest({ when }, [Task.make(name, { run: cmd\`true\` })]);
        export default Calder.project({ rules: [
          rule("added", Files.optional(Files.of("new/file"))),
          rule("modified", Files.of("packages/b")),
          rule("deleted", Files.glob("boot/**")),
          rule("old", Files.of("old/name")),
          rule("new", Files.optional(Files.glob("new/name"))),
          rule("imports", Files.imports("src/main.ts")),
          rule("workspace", Files.workspace("packages/a")),
          rule("union", Files.union(Files.glob("boot/**"), Files.of("packages/a"))),
          rule("excluded", Files.glob("packages/**", "!packages/b/**")),
          rule("all", Files.all()),
        ] });
      `,
        );
        write("README.md", "docs");

        const docs = commit();

        const names = (revision: string, event: Event.Event) =>
          Effect.map(plan(revision, event), (result) =>
            result._tag === "Planned" ? result.plan.steps.map((s) => s.name) : result.message,
          );

        expect(yield* names(docs, pr)).toEqual(["all"]);
        expect(yield* names(docs, Event.check({ ref: "local", base: "trunk" }))).toEqual(["all"]);
        expect(yield* names(docs, Event.check({ ref: "empty", base: "feature" }))).toEqual([]);

        write("new/file", "added");
        write("packages/b/file", "after");
        git("rm", "-q", "boot/last.nix", "src/dep.ts");
        git("mv", "old/name", "new/name");

        const head = commit();

        const expected = [
          "added",
          "modified",
          "deleted",
          "old",
          "new",
          "imports",
          "workspace",
          "union",
          "all",
        ];

        expect(yield* names(head, pr)).toEqual(expected);
        expect(
          yield* names(head, Event.check({ ref: "calder/check/train-trunk", base: "trunk" })),
        ).toEqual(expected);
      }).pipe(Effect.provide(processes)),
    { timeout: 30_000 },
  );

  it.effect("includes the rule for a missing base or unrelated history", () =>
    Effect.gen(function* () {
      const { write, commit, git, plan } = yield* fixture;
      write(".calder/ci.ts", pipeline("boot/**"));
      const head = commit();
      const orphan = git("commit-tree", "HEAD^{tree}", "-m", "unrelated");
      git("branch", "unrelated", orphan);

      for (const base of ["missing", "unrelated"]) {
        expect(yield* plan(head, Event.pullRequest({ number: 2, base }))).toMatchObject({
          _tag: "Planned",
          plan: { steps: [{ name: "vm" }] },
        });
      }
    }).pipe(Effect.provide(processes)),
  );

  it.effect("passes a pull request into the branch its only rule leaves out", () =>
    Effect.gen(function* () {
      const { write, commit, plan } = yield* fixture;
      write(
        ".calder/ci.ts",
        `
        import { Calder, On, Task, cmd } from ${core};
        const vm = Task.make("vm", { run: cmd\`true\` });
        export default Calder.project({ rules: [On.pullRequest({ notInto: "trunk" }, [vm])] });
      `,
      );
      const head = commit();

      expect(yield* plan(head, pr)).toMatchObject({ plan: { steps: [], filtered: true } });
      expect(yield* plan(head, Event.push("trunk"))).not.toHaveProperty("plan.filtered");
      expect(yield* plan(head, Event.pullRequest({ number: 1, base: "other" }))).toMatchObject({
        plan: { steps: [{ name: "vm" }] },
      });
    }).pipe(Effect.provide(processes)),
  );

  it.effect.each(["boot/**", "booot/**"])(
    "validates %s even when every rule is filtered out",
    (pattern) =>
      Effect.gen(function* () {
        const { write, commit, plan } = yield* fixture;

        write(".calder/ci.ts", pipeline(pattern));

        const result = yield* plan(commit(), pr);

        if (pattern === "boot/**")
          expect(result).toMatchObject({ _tag: "Planned", plan: { steps: [], filtered: true } });
        else
          expect(result).toMatchObject({
            _tag: "PlanFailed",
            message: expect.stringContaining(`"booot/**" (On.pullRequest's when)`),
          });
      }).pipe(Effect.provide(processes)),
  );
});
