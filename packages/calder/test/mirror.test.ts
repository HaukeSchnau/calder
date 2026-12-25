import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as Exec from "#/Exec.ts";
import { Hosting } from "#/controller/Forge.ts";
import * as GiteaForge from "#/controller/gitea/Forge.ts";
import * as Mirror from "#/controller/Mirror.ts";
import { Projects } from "#/controller/Projects.ts";
import * as Repo from "#/worker/Repo.ts";
import { config } from "./config.ts";
import * as forgePorts from "./forge.ts";
import { insertRun, layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const { extract } = Mirror;

/** A merge that makes no generated files. */
const plain: Mirror.Generation = {
  generated: [],
  build: () => Effect.die("unused"),
  regenerated: [],
  regenerate: () => Effect.die("unused"),
};

const revision = () => join(mkdtempSync(join(tmpdir(), "calder-revs-")), "project", "sha");

/** Writes `.calder/ci.ts` first and `.calder/flake.ts` after other fibers had a turn. */
const fill = (scratch: string) =>
  Effect.gen(function* () {
    mkdirSync(join(scratch, ".calder"));
    writeFileSync(join(scratch, ".calder", "ci.ts"), "");
    yield* Effect.yieldNow;
    writeFileSync(join(scratch, ".calder", "flake.ts"), "");
  });

describe("extract", () => {
  it.effect("leaves one complete copy when two runs extract the same revision at once", () =>
    Effect.gen(function* () {
      const root = revision();
      const seen: Array<ReadonlyArray<string>> = [];

      const watching = (scratch: string) =>
        Effect.andThen(
          fill(scratch),
          Effect.sync(() => seen.push(existsSync(root) ? readdirSync(join(root, ".calder")) : [])),
        );

      yield* Effect.all([extract(root, watching), extract(root, watching)], { concurrency: 2 });
      expect(seen.every((files) => files.length === 0 || files.length === 2)).toBe(true);
      expect(readdirSync(join(root, ".calder")).toSorted()).toEqual(["ci.ts", "flake.ts"]);
      expect(readdirSync(join(root, ".."))).toEqual(["sha"]);
    }),
  );

  it.effect("replaces a revision that was left without ci.ts", () =>
    Effect.gen(function* () {
      const root = revision();
      mkdirSync(join(root, ".calder"), { recursive: true });
      writeFileSync(join(root, ".calder", "flake.ts"), "");
      yield* extract(root, fill);
      expect(readdirSync(join(root, ".calder")).toSorted()).toEqual(["ci.ts", "flake.ts"]);
    }),
  );

  it.effect("leaves nothing behind when the extraction fails", () =>
    Effect.gen(function* () {
      const root = revision();

      const failed = yield* extract(root, (scratch) =>
        Effect.andThen(fill(scratch), Effect.fail("tar failed")),
      ).pipe(Effect.flip);

      expect(failed).toBe("tar failed");
      expect(readdirSync(join(root, ".."))).toEqual([]);
    }),
  );
});

/** Starts the mirror, which sweeps once before it is ready, with `kept` as the only project. */
const sweptOnce = (state: string) =>
  Effect.gen(function* () {
    const projects = Layer.succeed(Projects)({
      get: (name) =>
        name === "kept"
          ? { name, repo: "schnau/kept", defaultBranch: "main", targets: null, secrets: {} }
          : undefined,
      all: () => [],
      byRepo: () => Effect.die("unused"),
      moved: () => Effect.die("unused"),
    });

    const spawner = Layer.succeed(Exec.SpawnerTag)(
      ChildProcessSpawner.make(() => Effect.die("unused")),
    );

    yield* Effect.asVoid(Mirror.Mirror).pipe(
      Effect.provide(
        Mirror.layer.pipe(Layer.provide([controller(state, "/forge"), projects, spawner])),
      ),
    );
  });

/** The controller's configuration and its forge's ports, over the repositories in the directory `gitea`. */
const controller = (state: string, gitea: string) => {
  const settings = {
    stateDir: state,
    gitea: { url: `file://${gitea}`, tokenFile: "", webhookSecretFile: "" },
  };

  return Layer.merge(config(settings), forgePorts.gitea({} as never, settings));
};

const directories = (state: string, dirs: ReadonlyArray<string>) => {
  for (const dir of dirs) mkdirSync(join(state, dir), { recursive: true });
};

describe("Mirror", () => {
  it.effect("gives a project its own mirror and those its revision's flake.lock names", () =>
    Effect.gen(function* () {
      const state = mkdtempSync(join(tmpdir(), "calder-state-"));
      const work = mkdtempSync(join(tmpdir(), "calder-work-"));
      const forge = mkdtempSync(join(tmpdir(), "calder-forge-"));

      const git = (...args: ReadonlyArray<string>) =>
        execFileSync("git", args, {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_AUTHOR_NAME: "t",
            GIT_AUTHOR_EMAIL: "t@t",
            GIT_COMMITTER_NAME: "t",
            GIT_COMMITTER_EMAIL: "t@t",
          },
        }).trim();

      const names = ["app", "lib", "lib-secret", "secret"];

      for (const name of names)
        git("init", "-q", "--bare", "-b", "main", join(state, "mirrors", `${name}.git`));

      const commit = (lock: string | null) => {
        if (lock !== null) writeFileSync(join(work, "flake.lock"), lock);
        git("-C", work, "add", "-A");
        git("-C", work, "commit", "-q", "--allow-empty", "-m", "commit");

        return git("-C", work, "rev-parse", "HEAD");
      };

      const input = (url: string) => ({
        original: { type: "git", url },
        locked: { type: "git", url },
      });

      git("init", "-q", "-b", "main", work);
      const without = commit(null);

      const named = commit(
        JSON.stringify({
          nodes: {
            root: { inputs: { lib: "lib" } },
            lib: input(`file://${forge}/schnau/lib.git`),
            nixpkgs: { locked: { type: "github", owner: "NixOS", repo: "nixpkgs" } },
          },
          root: "root",
          version: 7,
        }),
      );

      // Longer than the URL of the mirrored lib, and another repository.
      const longer = commit(
        JSON.stringify({ nodes: { other: input(`file://${forge}/schnau/lib.git-secret`) } }),
      );

      const broken = commit("{");
      git("-C", work, "push", "-q", join(state, "mirrors", "app.git"), "main");

      const project = (name: string) => ({
        name,
        repo: `schnau/${name}` as const,
        defaultBranch: "main",
        targets: null,
        secrets: {},
      });

      const projects = Layer.succeed(Projects)({
        get: project,
        all: () => names.map(project),
        byRepo: () => Effect.die("unused"),
        moved: () => Effect.die("unused"),
      });

      const processes = BunChildProcessSpawner.layer.pipe(
        Layer.provide([BunFileSystem.layer, BunPath.layer]),
      );

      const read = yield* Effect.gen(function* () {
        const mirror = yield* Mirror.Mirror;

        return yield* Effect.forEach(
          [without, named, longer, broken, "refs/heads/gone"],
          (revision) =>
            Effect.map(mirror.inputs("app", revision), (inputs) => [
              ...new Set(Object.values(inputs).map((path) => basename(path))),
            ]),
        );
      }).pipe(
        Effect.provide(
          Mirror.layer.pipe(Layer.provide([controller(state, forge), projects, processes])),
        ),
      );

      expect(read).toEqual([
        ["app.git"],
        ["app.git", "lib.git"],
        ["app.git"],
        ["app.git"],
        ["app.git"],
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("removes the mirror and revisions of a repository that is no longer a project", () =>
    Effect.gen(function* () {
      const state = mkdtempSync(join(tmpdir(), "calder-state-"));
      directories(state, [
        "mirrors/kept.git",
        "mirrors/gone.git",
        "revs/kept/sha",
        "revs/gone/sha",
      ]);
      yield* sweptOnce(state);
      expect(readdirSync(join(state, "mirrors"))).toEqual(["kept.git"]);
      expect(readdirSync(join(state, "revs"))).toEqual(["kept"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("fetches what calder check pushed outside the forge's branches", () =>
    Effect.gen(function* () {
      const state = mkdtempSync(join(tmpdir(), "calder-state-"));
      const forge = mkdtempSync(join(tmpdir(), "calder-forge-"));
      const work = join(forge, "work");

      const git = (...args: ReadonlyArray<string>) =>
        execFileSync("git", args, {
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_AUTHOR_NAME: "t",
            GIT_AUTHOR_EMAIL: "t@t",
            GIT_COMMITTER_NAME: "t",
            GIT_COMMITTER_EMAIL: "t@t",
          },
        }).trim();

      git("init", "-q", "--bare", join(forge, "schnau", "app.git"));
      git("init", "-q", "-b", "main", work);
      git("-C", work, "commit", "-q", "--allow-empty", "-m", "base");
      git("-C", work, "commit", "-q", "--allow-empty", "-m", "checked");
      const checked = git("-C", work, "rev-parse", "HEAD");
      git(
        "-C",
        work,
        "push",
        "-q",
        join(forge, "schnau", "app.git"),
        "HEAD~1:refs/heads/main",
        `${checked}:refs/calder/check/x`,
      );

      const projects = Layer.succeed(Projects)({
        get: (name) => ({
          name,
          repo: "schnau/app",
          defaultBranch: "main",
          targets: null,
          secrets: {},
        }),
        all: () => [],
        byRepo: () => Effect.die("unused"),
        moved: () => Effect.die("unused"),
      });

      const processes = BunChildProcessSpawner.layer.pipe(
        Layer.provide([BunFileSystem.layer, BunPath.layer]),
      );

      const refs = yield* Effect.gen(function* () {
        const mirror = yield* Mirror.Mirror;
        yield* mirror.fetch("app");

        return yield* Effect.forEach(
          ["refs/calder/check/x", "refs/calder/check/y", "refs/calder/check/x~1", "--help"],
          (name) => mirror.ref("app", name),
        );
      }).pipe(
        Effect.provide(
          Mirror.layer.pipe(Layer.provide([controller(state, forge), projects, processes])),
        ),
      );

      expect(refs).toEqual([checked, null, null, null]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live.each<["did:plc:app" | "schnau/app", string]>([
    ["did:plc:app", "again, with a new token, while a knot answers that it is busy"],
    ["schnau/app", "once from Gitea"],
  ])("fetches %s %s", ([repo]) =>
    Effect.gen(function* () {
      const state = mkdtempSync(join(tmpdir(), "calder-state-"));
      const forge = mkdtempSync(join(tmpdir(), "calder-forge-"));

      const git = (...args: ReadonlyArray<string>) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
          encoding: "utf8",
        }).trim();

      git("init", "-q", "-b", "main", forge);
      git("-C", forge, "commit", "-q", "--allow-empty", "-m", "base");
      git("-C", forge, "update-server-info");
      const tokens = new Set<string | undefined>();

      // Git's plain HTTP protocol: the repository's files, but not to the first token.
      const server = createServer((request, response) => {
        tokens.add(request.headers.authorization);
        const file = join(forge, ".git", new URL(request.url!, "http://forge").pathname);

        if (tokens.size === 1) response.writeHead(503).end("repository index is warming");
        else if (existsSync(file)) response.end(readFileSync(file));
        else response.writeHead(404).end();
      });

      yield* Effect.promise(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)));
      const { port } = server.address() as AddressInfo;
      let minted = 0;

      const hosting = Layer.succeed(Hosting)({
        remote: () =>
          Effect.sync(() => ({
            url: `http://127.0.0.1:${port}/`,
            env: {
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "http.extraHeader",
              GIT_CONFIG_VALUE_0: `Authorization: Bearer ${++minted}`,
            },
            refs: ["+refs/heads/*:refs/heads/*"],
          })),
      } as unknown as Hosting["Service"]);

      const projects = Layer.succeed(Projects)({
        get: (name) => ({ name, repo, defaultBranch: "main", targets: null, secrets: {} }),
        all: () => [],
        byRepo: () => Effect.die("unused"),
        moved: () => Effect.die("unused"),
      });

      const processes = BunChildProcessSpawner.layer.pipe(
        Layer.provide([BunFileSystem.layer, BunPath.layer]),
      );

      const fetched = yield* Effect.flatMap(Mirror.Mirror, (mirror) => mirror.fetch("app")).pipe(
        Effect.provide(
          Mirror.layer.pipe(
            Layer.provide([config({ stateDir: state }), hosting, projects, processes]),
          ),
        ),
        Effect.exit,
        Effect.ensuring(Effect.sync(() => server.close())),
      );

      expect([Exit.isSuccess(fetched), tokens.size]).toEqual(
        repo === "schnau/app" ? [false, 1] : [true, 2],
      );
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "builds a merge train that leaves out a conflicting head, pushes it, and reads back what it merged",
    () =>
      Effect.gen(function* () {
        const state = mkdtempSync(join(tmpdir(), "calder-state-"));
        const forge = mkdtempSync(join(tmpdir(), "calder-forge-"));
        const work = join(forge, "work");
        const remote = join(forge, "schnau", "app.git");

        const git = (...args: ReadonlyArray<string>) =>
          execFileSync("git", args, {
            encoding: "utf8",
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_AUTHOR_NAME: "t",
              GIT_AUTHOR_EMAIL: "t@t",
              GIT_COMMITTER_NAME: "t",
              GIT_COMMITTER_EMAIL: "t@t",
            },
          }).trim();

        git("init", "-q", "--bare", remote);
        git("init", "-q", "-b", "main", work);
        writeFileSync(join(work, "a"), "base\n");
        git("-C", work, "add", "a");
        git("-C", work, "commit", "-q", "-m", "base");
        const base = git("-C", work, "rev-parse", "HEAD");

        const branch = (name: string, file: string, content: string) => {
          git("-C", work, "checkout", "-q", "-b", name, base);
          writeFileSync(join(work, file), content);
          git("-C", work, "add", file);
          git("-C", work, "commit", "-q", "-m", name);

          return git("-C", work, "rev-parse", "HEAD");
        };

        const one = branch("one", "b", "one\n");
        const clash = branch("clash", "b", "clash\n");
        const two = branch("two", "c", "two\n");
        const three = branch("three", "d", "three\n");
        git(
          "-C",
          work,
          "push",
          "-q",
          remote,
          `${base}:refs/heads/main`,
          "one",
          "clash",
          "two",
          "three",
        );

        const projects = Layer.succeed(Projects)({
          get: (name) => ({
            name,
            repo: "schnau/app",
            defaultBranch: "main",
            targets: null,
            secrets: {},
          }),
          all: () => [],
          byRepo: () => Effect.die("unused"),
          moved: () => Effect.die("unused"),
        });

        const processes = BunChildProcessSpawner.layer.pipe(
          Layer.provide([BunFileSystem.layer, BunPath.layer]),
        );

        const { built, of, next } = yield* Effect.gen(function* () {
          const mirror = yield* Mirror.Mirror;
          yield* mirror.fetch("app");

          const built = yield* mirror.train(
            "app",
            base,
            [
              { pr: 1, sha: one },
              { pr: 2, sha: clash },
              { pr: 3, sha: two },
            ],
            plain,
          );

          yield* mirror.push("app", built.sha!, "refs/heads/main");

          // The next train starts from the landed one, whose tip is a train's merge too.
          const second = yield* mirror.train("app", built.sha!, [{ pr: 4, sha: three }], plain);

          return {
            built,
            of: yield* mirror.trainOf("app", built.sha!),
            next: yield* mirror.trainOf("app", second.sha!),
          };
        }).pipe(
          Effect.provide(
            Mirror.layer.pipe(Layer.provide([controller(state, forge), projects, processes])),
          ),
        );

        expect(built.conflicts).toEqual([{ pr: 2, refusal: { conflicts: ["b"] } }]);
        const first = git("--git-dir", remote, "rev-parse", `${built.sha}^1`);
        expect(of).toEqual({
          base,
          heads: [
            { pr: 1, sha: one, tip: first },
            { pr: 3, sha: two, tip: built.sha },
          ],
        });
        // The merge of a member is the train of the members up to it.
        expect(git("--git-dir", remote, "show", `${first}:b`)).toBe("one");
        expect(() => git("--git-dir", remote, "show", `${first}:c`)).toThrow();
        expect(next).toEqual({
          base: built.sha,
          heads: [{ pr: 4, sha: three, tip: next.heads[0]!.tip }],
        });
        expect(git("--git-dir", remote, "rev-parse", "refs/heads/main")).toBe(built.sha);
        expect(git("--git-dir", remote, "show", "main:b")).toBe("one");
        expect(git("--git-dir", remote, "show", "main:c")).toBe("two");
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "takes the generated files of each merge from its generated outputs, which settle conflicts in their content alone",
    () =>
      Effect.gen(function* () {
        const state = mkdtempSync(join(tmpdir(), "calder-state-"));
        const forge = mkdtempSync(join(tmpdir(), "calder-forge-"));
        const work = join(forge, "work");
        const remote = join(forge, "schnau", "app.git");
        const mirrorDir = join(state, "mirrors", "app.git");

        const git = (...args: ReadonlyArray<string>) =>
          execFileSync("git", args, {
            encoding: "utf8",
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_AUTHOR_NAME: "t",
              GIT_AUTHOR_EMAIL: "t@t",
              GIT_COMMITTER_NAME: "t",
              GIT_COMMITTER_EMAIL: "t@t",
            },
          }).trim();

        // gen/ holds what the project generates from in/: how many items there are, and their names.
        const commit = (items: Record<string, string>, gen = true) => {
          rmSync(join(work, "in"), { recursive: true, force: true });
          mkdirSync(join(work, "in"));
          mkdirSync(join(work, "gen"), { recursive: true });

          for (const [name, content] of Object.entries(items))
            writeFileSync(join(work, "in", name), content);
          const names = Object.keys(items).toSorted();

          if (gen) writeFileSync(join(work, "gen", "count"), `${names.length}\n`);
          else rmSync(join(work, "gen", "count"));
          writeFileSync(join(work, "gen", "list"), names.map((n) => `${n}\n`).join(""));
          git("-C", work, "add", "-A");
          git("-C", work, "commit", "-q", "-m", "commit");

          return git("-C", work, "rev-parse", "HEAD");
        };

        git("init", "-q", "--bare", remote);
        git("init", "-q", "-b", "main", work);
        const items = { a: "a\n", m: "m\n", z: "z\n" };
        const base = commit(items);

        const branch = (name: string, change: Record<string, string>, gen = true) => {
          git("-C", work, "checkout", "-q", "-b", name, base);

          return commit({ ...items, ...change }, gen);
        };

        // one and two merge cleanly but leave the count stale; three conflicts in the list with one.
        const one = branch("one", { b: "b\n" });
        const two = branch("two", { y: "y\n" });
        const three = branch("three", { c: "c\n" });
        // edit and clash both change a: a conflict outside the generated files.
        const edit = branch("edit", { a: "edit\n" });
        const clash = branch("clash", { a: "clash\n" });
        // drop deletes the count that one changes: no conflict in content, which no output settles.
        const drop = branch("drop", {}, false);
        // rename moves in/ to moved/ and rewrites the list: Git suggests moving one's in/b to moved/b.
        git("-C", work, "checkout", "-q", "-b", "rename", base);
        git("-C", work, "mv", "in", "moved");
        writeFileSync(join(work, "gen", "list"), "renamed\n");
        git("-C", work, "commit", "-q", "-am", "rename");
        const rename = git("-C", work, "rev-parse", "HEAD");
        git(
          "-C",
          work,
          "push",
          "-q",
          remote,
          `${base}:refs/heads/main`,
          "one",
          "two",
          "three",
          "edit",
          "clash",
          "drop",
          "rename",
        );

        // A secret of the controller's, which no output may hand to a merge.
        const secrets = mkdtempSync(join(tmpdir(), "calder-secrets-"));
        writeFileSync(join(secrets, "token"), "secret\n");

        /**
         * Builds `generated` from the commit's in/ and `summary` from its gen/count; `broken` fails, `escape`
         * is a link to the secrets, `collide` puts a file where in/ is a directory, `dotgit` holds a `.git`,
         * and `all` writes the list, the count and moved/b.
         */
        const build: Mirror.Build = (sha, attr, link) =>
          Effect.gen(function* () {
            if (attr === "broken") return yield* Effect.fail("error: builder for broken failed");
            const out = mkdtempSync(join(tmpdir(), "calder-output-"));

            if (attr === "escape") {
              const escape = join(out, "escape");
              symlinkSync(secrets, escape);
              symlinkSync(escape, link);

              return;
            }

            mkdirSync(join(out, "gen"));

            if (attr === "generated") {
              const names = git("--git-dir", mirrorDir, "ls-tree", "--name-only", sha, "in/")
                .split("\n")
                .map((n) => n.slice("in/".length));

              writeFileSync(join(out, "gen", "list"), names.map((n) => `${n}\n`).join(""));
              writeFileSync(join(out, "gen", "count"), `${names.length}\n`);
            }

            if (attr === "summary") {
              const count = git("--git-dir", mirrorDir, "show", `${sha}:gen/count`);
              writeFileSync(join(out, "gen", "summary"), `count ${count}\n`);
            }

            if (attr === "collide") writeFileSync(join(out, "in"), "a file\n");

            if (attr === "dotgit") writeFileSync(join(out, ".git"), "gitdir: /elsewhere\n");

            if (attr === "tab") writeFileSync(join(out, "gen", "a\tb"), "tab\n");

            if (attr === "cr") writeFileSync(join(out, "gen", "a\r"), "cr\n");

            if (attr === "all") {
              writeFileSync(join(out, "gen", "list"), "all\n");
              writeFileSync(join(out, "gen", "count"), "1\n");
              mkdirSync(join(out, "moved"));
              writeFileSync(join(out, "moved", "b"), "b\n");
            }

            symlinkSync(out, link);
          });

        const projects = Layer.succeed(Projects)({
          get: (name) => ({
            name,
            repo: "schnau/app",
            defaultBranch: "main",
            targets: null,
            secrets: {},
          }),
          all: () => [],
          byRepo: () => Effect.die("unused"),
          moved: () => Effect.die("unused"),
        });

        const processes = BunChildProcessSpawner.layer.pipe(
          Layer.provide([BunFileSystem.layer, BunPath.layer]),
        );

        const results = yield* Effect.gen(function* () {
          const mirror = yield* Mirror.Mirror;
          yield* mirror.fetch("app");

          const merge = (theirs: string, generated: ReadonlyArray<string>) =>
            mirror.merge("app", one, theirs, "update", { ...plain, generated, build });

          const train = yield* mirror.train(
            "app",
            base,
            [
              { pr: 1, sha: one },
              { pr: 2, sha: two },
              { pr: 3, sha: three },
              { pr: 4, sha: edit },
              { pr: 5, sha: clash },
            ],
            { ...plain, generated: ["generated", "summary"], build },
          );

          return {
            train,
            of: yield* mirror.trainOf("app", train.sha!),
            // Every output must build, or the merge isn't made, not even with Git's files.
            broken: yield* merge(two, ["generated", "broken", "summary"]),
            plain: yield* merge(three, []),
            deleted: yield* merge(drop, ["generated"]),
            escape: yield* merge(two, ["escape"]),
            collide: yield* merge(two, ["collide"]),
            dotgit: yield* merge(two, ["dotgit"]),
            tab: yield* merge(two, ["tab"]),
            cr: yield* merge(two, ["cr"]),
            // Every conflicted file is one `all` writes, but Git's directory rename is no conflict in content.
            renamed: yield* merge(rename, ["all"]),
          };
        }).pipe(
          Effect.provide(
            Mirror.layer.pipe(Layer.provide([controller(state, forge), projects, processes])),
          ),
        );

        const show = (rev: string, file: string) =>
          git("--git-dir", mirrorDir, "show", `${rev}:${file}`);

        const { train, of } = results;
        expect(train.conflicts.map((c) => c.pr)).toEqual([5]);
        expect(of.heads.map((h) => h.pr)).toEqual([1, 2, 3, 4]);
        expect(show(train.sha!, "gen/count")).toBe("6");
        expect(show(train.sha!, "gen/list")).toBe(["a", "b", "c", "m", "y", "z"].join("\n"));
        expect(show(train.sha!, "gen/summary")).toBe("count 6");
        expect(show(train.sha!, "in/a")).toBe("edit");
        expect(results.broken).toEqual({
          refused: "generating broken failed: error: builder for broken failed",
        });
        expect(results.plain).toEqual({ conflicts: ["gen/list"] });
        expect(results.deleted).toEqual({ conflicts: ["gen/count"] });
        expect(results.escape).toEqual({ refused: "the output of escape is no directory" });
        expect(results.collide).toEqual({
          refused: "collide would change in/a, in/b, in/m, in/y, in/z, which it holds no file for",
        });
        expect(results.dotgit).toEqual({ refused: "dotgit holds .git, which a tree can't hold" });
        expect("sha" in results.tab && show(results.tab.sha, "gen/a\tb")).toBe("tab");
        expect(results.cr).toEqual({
          refused: "the output of cr holds gen/a\r, which are no files Calder takes",
        });
        expect(results.renamed).toEqual({ conflicts: ["gen/list", "moved/b"] });
        expect(readdirSync(join(state, "generated"))).toEqual([]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect(
    "runs a regenerated command only for a conflict in its files, and takes what it writes",
    () =>
      Effect.gen(function* () {
        const state = mkdtempSync(join(tmpdir(), "calder-state-"));
        const forge = mkdtempSync(join(tmpdir(), "calder-forge-"));
        const work = join(forge, "work");
        const remote = join(forge, "schnau", "app.git");
        const mirrorDir = join(state, "mirrors", "app.git");

        const git = (...args: ReadonlyArray<string>) =>
          execFileSync("git", args, {
            encoding: "utf8",
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_AUTHOR_NAME: "t",
              GIT_AUTHOR_EMAIL: "t@t",
              GIT_COMMITTER_NAME: "t",
              GIT_COMMITTER_EMAIL: "t@t",
            },
          }).trim();

        // `hash` pins `lock`, as nix/pnpm-deps.json pins pnpm-lock.yaml: two changes to the lock that merge
        // cleanly each rewrite the hash, which then conflicts.
        const commit = (files: Record<string, string>) => {
          for (const [name, content] of Object.entries(files))
            writeFileSync(join(work, name), content);
          git("-C", work, "add", "-A");
          git("-C", work, "commit", "-q", "-m", "commit");

          return git("-C", work, "rev-parse", "HEAD");
        };

        git("init", "-q", "--bare", remote);
        git("init", "-q", "-b", "main", work);
        const base = commit({ a: "a\n", c: "c\n", lock: "1\n2\n3\n4\n5\n", hash: "h0\n" });

        const branch = (name: string, files: Record<string, string>) => {
          git("-C", work, "checkout", "-q", "-b", name, base);

          return commit(files);
        };

        const one = branch("one", { a: "one\n", lock: "one\n2\n3\n4\n5\n", hash: "h1\n" });
        const two = branch("two", { lock: "1\n2\n3\n4\ntwo\n", hash: "h2\n" });
        // clash conflicts with one in a, which nothing regenerates, as well as in hash.
        const clash = branch("clash", { a: "clash\n", hash: "h3\n" });
        const three = branch("three", { c: "three\n" });
        git(
          "-C",
          work,
          "push",
          "-q",
          remote,
          `${base}:refs/heads/main`,
          "one",
          "two",
          "clash",
          "three",
        );

        const ran: Array<string> = [];

        const show = (rev: string, file: string) =>
          git("--git-dir", mirrorDir, "show", `${rev}:${file}`);

        const regenerate =
          (broken: boolean): Mirror.Regenerate =>
          (sha, r) =>
            Effect.gen(function* () {
              const markers = show(sha, "hash").startsWith("<<<<<<< ");
              ran.push(`${r.run} ${markers ? "on the conflict" : "on no conflict"}`);

              if (broken) return yield* Effect.fail("exited with 1");
              const lock = show(sha, "lock");

              return {
                hash: {
                  content: Buffer.from(`of ${lock.split("\n").join(" ")}\n`).toString("base64"),
                  executable: false,
                },
              };
            });

        const generation = (broken = false): Mirror.Generation => ({
          ...plain,
          regenerated: [{ files: ["hash"], run: "update-hash" }],
          regenerate: regenerate(broken),
        });

        const projects = Layer.succeed(Projects)({
          get: (name) => ({
            name,
            repo: "schnau/app",
            defaultBranch: "main",
            targets: null,
            secrets: {},
          }),
          all: () => [],
          byRepo: () => Effect.die("unused"),
          moved: () => Effect.die("unused"),
        });

        const processes = BunChildProcessSpawner.layer.pipe(
          Layer.provide([BunFileSystem.layer, BunPath.layer]),
        );

        const results = yield* Effect.gen(function* () {
          const mirror = yield* Mirror.Mirror;
          yield* mirror.fetch("app");

          const merge = (theirs: string, broken = false) =>
            mirror.merge("app", one, theirs, "update", generation(broken));

          return {
            settled: yield* merge(two),
            elsewhere: yield* merge(clash),
            clean: yield* merge(three),
            broken: yield* merge(two, true),
            // A commit the mirror hasn't fetched yet is no conflict (fleet #325).
            unfetched: yield* merge("1".repeat(40)).pipe(Effect.flip),
            asked: yield* mirror.conflicts("app", one, clash),
          };
        }).pipe(
          Effect.provide(
            Mirror.layer.pipe(Layer.provide([controller(state, forge), projects, processes])),
          ),
        );

        // The command ran on the merge with Git's conflict in hash, and its hash pins the merged lock.
        expect("sha" in results.settled && show(results.settled.sha, "hash")).toBe(
          "of one 2 3 4 two",
        );
        expect("sha" in results.settled && show(results.settled.sha, "lock")).toBe(
          "one\n2\n3\n4\ntwo",
        );
        expect(results.elsewhere).toEqual({ conflicts: ["a"] });
        expect("sha" in results.clean && show(results.clean.sha, "hash")).toBe("h1");
        expect(results.broken).toEqual({ refused: "regenerating hash failed: exited with 1" });
        expect(results.unfetched._tag).toBe("CommandFailed");
        expect(results.asked).toEqual(["a", "hash"]);
        expect(ran).toEqual(["update-hash on the conflict", "update-hash on the conflict"]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("unpacks a pipeline that .gitattributes leaves out of archives, as committed", () =>
    Effect.gen(function* () {
      const state = mkdtempSync(join(tmpdir(), "calder-state-"));
      const forge = mkdtempSync(join(tmpdir(), "calder-forge-"));
      const work = join(forge, "work");
      const remote = join(forge, "schnau", "app.git");

      const git = (...args: ReadonlyArray<string>) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
          encoding: "utf8",
          env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
        }).trim();

      git("init", "-q", "--bare", remote);
      git("init", "-q", "-b", "main", work);
      mkdirSync(join(work, ".calder"));
      writeFileSync(join(work, ".calder", "ci.ts"), 'export default "$Format:%H$"\n');
      writeFileSync(
        join(work, ".gitattributes"),
        "/* export-ignore\n/.calder/ci.ts export-subst\n",
      );
      git("-C", work, "add", "-A");
      git("-C", work, "commit", "-q", "-m", "pipeline");
      git("-C", work, "push", "-q", remote, "main");
      const sha = git("-C", work, "rev-parse", "HEAD");
      // What the extraction with `git archive` left.
      directories(state, [`revs/app/${sha}`]);

      const projects = Layer.succeed(Projects)({
        get: (name) => ({
          name,
          repo: "schnau/app",
          defaultBranch: "main",
          targets: null,
          secrets: {},
        }),
        all: () => [],
        byRepo: () => Effect.die("unused"),
        moved: () => Effect.die("unused"),
      });

      const processes = BunChildProcessSpawner.layer.pipe(
        Layer.provide([BunFileSystem.layer, BunPath.layer]),
      );

      const dir = yield* Effect.gen(function* () {
        const mirror = yield* Mirror.Mirror;
        yield* mirror.fetch("app");

        return yield* mirror.pipelineDir("app", sha);
      }).pipe(
        Effect.provide(
          Mirror.layer.pipe(Layer.provide([controller(state, forge), projects, processes])),
        ),
      );

      expect(readFileSync(join(dir, "ci.ts"), "utf8")).toBe('export default "$Format:%H$"\n');
      expect(readdirSync(join(state, "revs", "app"))).toEqual([sha]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.effect("removes revisions no run used for a day, unless a run of them is still going", () =>
    Effect.gen(function* () {
      const state = mkdtempSync(join(tmpdir(), "calder-state-"));
      const revisions = ["idle", "idle.scratch", "running", "fresh"];
      directories(
        state,
        revisions.map((sha) => `revs/kept/${sha}`),
      );
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);

      for (const sha of ["idle", "idle.scratch", "running"])
        utimesSync(join(state, "revs/kept", sha), twoDaysAgo, twoDaysAgo);
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun("kept-1", { at: 0 });
      yield* sql`update runs set sha = 'running', status = 'running', finished_at = null where id = 'kept-1'`;
      yield* sweptOnce(state);
      expect(readdirSync(join(state, "revs/kept")).toSorted()).toEqual(["fresh", "running"]);
    }).pipe(Effect.provide(sqlite)),
  );
});

describe("a job's git", () => {
  it("pushes to another project's repository itself, not to its mirror", () => {
    const dir = mkdtempSync(join(tmpdir(), "calder-push-"));
    const mirror = join(dir, "fleet-kit.git");
    const forge = join(dir, "forge.git");
    const work = join(dir, "work");

    for (const repo of [mirror, forge]) execFileSync("git", ["init", "-q", "--bare", repo]);
    execFileSync("git", ["init", "-q", work]);
    execFileSync("git", ["-C", work, "commit", "-q", "--allow-empty", "-m", "snapshot"], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "a",
        GIT_AUTHOR_EMAIL: "a@b",
        GIT_COMMITTER_NAME: "a",
        GIT_COMMITTER_EMAIL: "a@b",
      },
    });
    const url = `file://${forge}`;
    const env = { ...process.env, ...Repo.insteadOf({ [url]: mirror }) };

    execFileSync("git", ["-C", work, "push", "-q", url, "HEAD:refs/heads/main"], { env });

    expect(execFileSync("git", ["--git-dir", forge, "branch"], { encoding: "utf8" })).toContain(
      "main",
    );
    expect(execFileSync("git", ["--git-dir", mirror, "branch"], { encoding: "utf8" })).toBe("");
    // Fetches still come from the mirror.
    expect(
      execFileSync("git", ["ls-remote", "--get-url", url], { env, encoding: "utf8" }).trim(),
    ).toBe(`file://${mirror}`);
  });
});

describe("flake inputs", () => {
  it("come from the project's mirror under every URL a flake input names its repository with", () => {
    const mirror = join(mkdtempSync(join(tmpdir(), "calder-mirror-")), "studienbuch.git");
    execFileSync("git", ["init", "-q", "--bare", mirror]);

    const env = {
      ...process.env,
      ...Repo.insteadOf(
        Object.fromEntries(
          GiteaForge.urls("https://git.example.org/", "schnau/Studienbuch").map((url) => [
            url,
            mirror,
          ]),
        ),
      ),
      GIT_SSH_COMMAND: "false",
    };

    for (const url of [
      "ssh://git@git.example.org/schnau/Studienbuch.git",
      "https://git.example.org/schnau/Studienbuch.git",
    ]) {
      expect(
        execFileSync("git", ["ls-remote", "--get-url", url], { env, encoding: "utf8" }).trim(),
      ).toBe(`file://${mirror}`);
    }

    expect(
      execFileSync(
        "git",
        ["ls-remote", "--get-url", "ssh://git@git.example.org/schnau/Studienbuch-Legacy.git"],
        { env, encoding: "utf8" },
      ).trim(),
    ).toBe("ssh://git@git.example.org/schnau/Studienbuch-Legacy.git");
  });
});
