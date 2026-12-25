import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  lstatSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as Exec from "#/Exec.ts";
import { link } from "#/Gen.ts";
import type { Regenerated } from "#/Protocol.ts";
import * as Repo from "#/worker/Repo.ts";
import { Config } from "./Config.ts";
import { Hosting, isTangled, type Repo as ForgeRepo } from "./Forge.ts";
import { Projects } from "./Projects.ts";

export class NoPipeline extends Schema.TaggedError<NoPipeline>("calder/NoPipeline")("NoPipeline", {
  revision: Schema.String,
}) {}

export interface CommitInfo {
  readonly sha: string;
  readonly title: string;
  readonly author: string;
  readonly timestamp: number;
  readonly changeId: string | null;
  /** The commit's root tree. */
  readonly tree: string;
  /** In order: a merge of a pull request has the pull request's head second. */
  readonly parents: ReadonlyArray<string>;
}

/**
 * Bare mirrors of each project's repository, fetched with the bot's token. Workers read them (group
 * calder-workers) and never see the token.
 */
export class Mirror extends Context.Service<
  Mirror,
  {
    readonly path: (project: string) => string;
    readonly fetch: (project: string) => Effect.Effect<void, Exec.ExecError>;
    readonly hasPipeline: (project: string, sha: string) => Effect.Effect<boolean>;
    readonly commit: (project: string, sha: string) => Effect.Effect<CommitInfo, Exec.ExecError>;
    /** The branches the project has, which it asks the forge for, null when nobody can say within two minutes. */
    readonly branches: (project: string) => Effect.Effect<ReadonlySet<string> | null>;
    /** The commit that the ref `name`, such as `refs/heads/main`, had at the last fetch, null without it. */
    readonly ref: (project: string, name: string) => Effect.Effect<string | null>;
    /** The first-parent commits from `from` (excluded) to `to`, newest first, with when each was made. */
    readonly between: (
      project: string,
      from: string,
      to: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly sha: string; readonly at: number }>,
      Exec.ExecError
    >;
    /** Whether `revision` is `commit` or descends from it. False also when the mirror lacks either. */
    readonly contains: (
      project: string,
      revision: string,
      commit: string,
    ) => Effect.Effect<boolean>;
    /** The newest commit that a branch and `revision` both descend from, null when there is none. */
    readonly mergeBase: (
      project: string,
      branch: string,
      revision: string,
    ) => Effect.Effect<string | null>;
    /** The tree id of a revision's `.calder/`, null without one. */
    readonly pipelineTree: (project: string, sha: string) => Effect.Effect<string | null>;
    /** Extracts `.calder/` of a revision and links its `node_modules` to Calder's SDK. */
    readonly pipelineDir: (
      project: string,
      sha: string,
    ) => Effect.Effect<string, Exec.ExecError | NoPipeline>;
    readonly flake: (project: string, sha: string) => string;
    /** Every fetched project's mirror by the URLs a flake input may name its repository with. */
    readonly byUrl: () => Record<string, string>;
    /** A commit that merges `head` into `base`, which `head` contains, so that its files are `head`'s. */
    readonly join: (
      project: string,
      base: string,
      head: string,
      message: string,
    ) => Effect.Effect<string, Exec.ExecError>;
    /**
     * Merges `theirs` into `ours` as a commit with `message`, or says why not. With `generation`, the merge
     * makes the files the repository generates: first each `regenerated` command whose files conflict, then
     * each `generated` output in order, each for the merge with the files of those before it, and takes
     * their files, so a conflict in the content of those files alone is none. Every one has to succeed and
     * may only change its own files, or there is no merge.
     */
    readonly merge: (
      project: string,
      ours: string,
      theirs: string,
      message: string,
      generation: Generation,
    ) => Effect.Effect<{ readonly sha: string } | Refusal, Exec.ExecError>;
    /** The files `theirs` conflicts with `ours` in, as Git merges them alone; null when they merge. */
    readonly conflicts: (
      project: string,
      ours: string,
      theirs: string,
    ) => Effect.Effect<ReadonlyArray<string> | null, Exec.ExecError>;
    /**
     * A merge train: `base` with each pull request's head merged in, in order, as `merge` merges. A head that
     * doesn't merge into what is merged before it is left out, with why. `sha` is null when no head merged.
     * The files the repository generates are made for the whole train, so only `sha` has them right: the
     * merges before it keep those of the merge before them where Git's own merge conflicts in one. With
     * `start`, it goes on with the train that started there and landed as `base`, so `trainOf` reads both as
     * one.
     */
    readonly train: (
      project: string,
      base: string,
      heads: ReadonlyArray<TrainHead>,
      generation: Generation,
      start?: string,
    ) => Effect.Effect<
      {
        readonly sha: string | null;
        readonly conflicts: ReadonlyArray<{ readonly pr: number; readonly refusal: Refusal }>;
      },
      Exec.ExecError
    >;
    /** The base a train (`train`) started from and the heads it merged, each with the merge that added it. */
    readonly trainOf: (
      project: string,
      sha: string,
    ) => Effect.Effect<
      { readonly base: string; readonly heads: ReadonlyArray<TrainMember> },
      Exec.ExecError
    >;
    /**
     * Pushes `sha` to `ref` on the forge with the bot's token. Without `force`, a branch only moves forward;
     * with `lease`, only from that commit.
     */
    readonly push: (
      project: string,
      sha: string,
      ref: string,
      options?: { readonly force?: boolean; readonly lease?: string },
    ) => Effect.Effect<void, Exec.ExecError>;
  }
>()("calder/controller/Mirror") {}

/**
 * Builds the output `attr` of the flake of commit `sha` and leaves a symlink to it at `link`, which keeps it
 * from Nix's garbage collection while the merge reads it; or fails with why not.
 */
export type Build = (sha: string, attr: string, link: string) => Effect.Effect<void, string>;

/** Runs a `regenerated` command for the merge commit `sha` and returns the files it names (`Regenerated` job result). */
export type Regenerate = (
  sha: string,
  regenerated: Regenerated,
) => Effect.Effect<
  Readonly<Record<string, { readonly content: string; readonly executable: boolean }>>,
  string
>;

/** What makes the files a repository generates for a merge (`Calder.project`'s `generated` and `regenerated`). */
export interface Generation {
  /** The attribute paths of the flake outputs, which `build` builds. */
  readonly generated: ReadonlyArray<string>;
  readonly build: Build;
  readonly regenerated: ReadonlyArray<Regenerated>;
  readonly regenerate: Regenerate;
}

/**
 * Why a merge isn't made: the files it conflicts in that nothing the repository generates settles, none
 * when Git names none, or why making the generated files failed.
 */
export type Refusal = { readonly conflicts: ReadonlyArray<string> } | { readonly refused: string };

/** A refusal as people read it: `it conflicts in a, b`. */
export const said = (refusal: Refusal) =>
  "refused" in refusal
    ? refusal.refused
    : refusal.conflicts.length === 0
      ? "it conflicts"
      : `it conflicts in ${refusal.conflicts.join(", ")}`;

/** A pull request's head in a merge train. */
export interface TrainHead {
  readonly pr: number;
  readonly sha: string;
}

/** A head a train merged, with `tip`, its merge commit, which has its generated files right only as the last. */
export interface TrainMember extends TrainHead {
  readonly tip: string;
}

const trainSubject = (head: TrainHead, base: string) =>
  `Merge #${head.pr} (${head.sha}) in a train on ${base}`;

const trainMerge = /^Merge #(\d+) \(([0-9a-f]{40})\) in a train on ([0-9a-f]{40})$/;

const groupReadable = (dir: string) => {
  chmodSync(dir, 0o2750);

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);

    if (entry.isSymbolicLink()) continue;

    if (entry.isDirectory()) groupReadable(path);
    else chmodSync(path, 0o640);
  }
};

const extracted = (root: string) => existsSync(join(root, ".calder", "ci.ts"));

/**
 * Makes `root` hold a revision's `.calder/`: `fill` writes it into a scratch directory next to `root`,
 * which then takes its place in one rename, so a reader sees all of it or nothing. When two fill the
 * same root at once, the first to finish wins.
 */
export const extract = <E, R>(root: string, fill: (scratch: string) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    if (extracted(root)) return;
    mkdirSync(dirname(root), { recursive: true });
    const scratch = mkdtempSync(`${root}.`);
    yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* fill(scratch);

        if (extracted(root)) return;
        // Whatever is there without ci.ts is a leftover; rename can't replace a directory that isn't empty.
        rmSync(root, { recursive: true, force: true });
        renameSync(scratch, root);
      }),
      Effect.sync(() => rmSync(scratch, { recursive: true, force: true })),
    );
  });

export const layer = Layer.effect(Mirror)(
  Effect.gen(function* () {
    const config = yield* Config;
    const spawner = yield* Exec.SpawnerTag;
    const projects = yield* Projects;
    const hosting = yield* Hosting;
    const sql = yield* SqlClient.SqlClient;
    const locks = new Map<string, Semaphore.Semaphore>();

    const lock = (project: string) => {
      let s = locks.get(project);

      if (s === undefined) {
        s = Semaphore.makeUnsafe(1);
        locks.set(project, s);
      }

      return s;
    };

    const path = (project: string) => join(config.stateDir, "mirrors", `${project}.git`);

    const remoteOf = (project: string) => hosting.remote(projects.get(project)!.repo);

    // A train's merges read no global or system git config, whose merge drivers or merge.renormalize
    // (which aborts merge-tree in a bare repository) would make them depend on the host.
    const identity = {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Calder",
      GIT_AUTHOR_EMAIL: "calder@localhost",
      GIT_COMMITTER_NAME: "Calder",
      GIT_COMMITTER_EMAIL: "calder@localhost",
    };

    const git = (
      project: string,
      args: ReadonlyArray<string>,
      env: Record<string, string> = {},
      stdin?: string,
    ) =>
      Exec.run(["git", "--git-dir", path(project), ...args], {
        env,
        ...(stdin === undefined ? {} : { stdin }),
      }).pipe(Effect.provideService(Exec.SpawnerTag, spawner));

    const hasPipeline = (project: string, sha: string) =>
      git(project, ["cat-file", "-e", `${sha}:.calder/ci.ts`]).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

    /**
     * Repeats what git asks of a project's forge while a knot has no time for it, for up to a minute: it limits
     * its callers, and after a push it first reads the repository again.
     */
    const whileBusy =
      (project: string) =>
      <A>(effect: Effect.Effect<A, Exec.ExecError>) =>
        effect.pipe(
          Effect.retry({
            while: (e) =>
              e._tag === "CommandFailed" &&
              isTangled(projects.get(project)!.repo) &&
              /returned error: (429|503)/.test(e.stderr),
            schedule: Schedule.exponential("500 millis").pipe(
              Schedule.upTo({ duration: "1 minute" }),
            ),
          }),
        );

    const ensure = (project: string) =>
      Effect.gen(function* () {
        const dir = path(project);

        if (existsSync(join(dir, "HEAD"))) return;
        mkdirSync(dir, { recursive: true });
        yield* git(project, ["init", "-q", "--bare"]);
        // For an older controller, which fetches from it. This one names the URL, since a project's repository may change.
        yield* git(project, ["remote", "add", "origin", (yield* remoteOf(project)).url]);
        yield* git(project, ["config", "core.sharedRepository", "group"]);
        yield* git(project, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
        yield* git(project, ["config", "gc.auto", "0"]);
      });

    const fetch = (project: string) =>
      lock(project)
        .withPermits(1)(
          Effect.gen(function* () {
            yield* ensure(project);
            yield* remoteOf(project).pipe(
              Effect.flatMap(({ url, env, refs }) =>
                git(project, ["fetch", "-q", "--prune", "--no-tags", url, ...refs], env),
              ),
              whileBusy(project),
            );
            // Nix reads the flake's HEAD even for a pinned rev, and warns when it names no branch.
            yield* git(project, [
              "symbolic-ref",
              "HEAD",
              `refs/heads/${projects.get(project)!.defaultBranch}`,
            ]);
          }),
        )
        .pipe(Effect.withSpan("mirror.fetch", { attributes: { project } }));

    const commit = (project: string, sha: string) =>
      Effect.gen(function* () {
        const raw = yield* git(project, ["cat-file", "commit", sha]);
        const [header, ...body] = raw.split("\n\n");
        const lines = header!.split("\n");

        const field = (name: string) =>
          lines.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1);

        const author = field("author") ?? "";
        const m = /^(.*?) <[^>]*> (\d+)/.exec(author);

        return {
          sha,
          title: body.join("\n\n").split("\n")[0] ?? "",
          author: m?.[1] ?? author,
          timestamp: Number(m?.[2] ?? 0) * 1000,
          changeId: field("change-id") ?? null,
          tree: field("tree") ?? "",
          parents: lines.filter((l) => l.startsWith("parent ")).map((l) => l.slice(7)),
        };
      });

    const commitTree = (
      project: string,
      tree: string,
      parents: ReadonlyArray<string>,
      message: string,
    ) =>
      git(
        project,
        ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message],
        identity,
      ).pipe(Effect.map((out) => out.trim()));

    /**
     * The files of the output at `link`, by their path inside it, or why the merge takes none: the output
     * must be a directory of directories and regular files. Nothing here follows a symlink, so an output
     * can't hand the controller's files to the merge.
     */
    const outputFiles = (attr: string, link: string) => {
      const out = readlinkSync(link);

      if (!lstatSync(out).isDirectory()) return `the output of ${attr} is no directory`;
      const files: Array<{ readonly path: string; readonly executable: boolean }> = [];
      const odd: Array<string> = [];

      const walk = (rel: string) => {
        for (const entry of readdirSync(join(out, rel), { withFileTypes: true })) {
          const path = rel === "" ? entry.name : `${rel}/${entry.name}`;

          if (entry.isDirectory()) walk(path);
          // `hash-object --stdin-paths` reads a path per line and drops a carriage return before the newline.
          else if (entry.isFile() && !/[\n\r]/.test(path))
            files.push({ path, executable: (lstatSync(join(out, path)).mode & 0o111) !== 0 });
          else odd.push(path);
        }
      };

      walk("");

      return odd.length > 0
        ? `the output of ${attr} holds ${odd.join(", ")}, which are no files Calder takes`
        : { out, files };
    };

    /** Every file of `tree`, by path, as `<mode> <blob>`. */
    const treeFiles = (project: string, tree: string) =>
      git(project, ["ls-tree", "-r", "-z", tree]).pipe(
        Effect.map(
          (out) =>
            new Map(
              out
                .split("\0")
                .filter(Boolean)
                .map((line) => {
                  const tab = line.indexOf("\t");
                  const [mode, , blob] = line.slice(0, tab).split(" ");

                  return [line.slice(tab + 1), `${mode} ${blob}`] as const;
                }),
            ),
        ),
      );

    /** `tree` with each of `entries`, a `<mode> <blob>` by path, in its place. `dir` holds the index meanwhile. */
    const placed = (
      project: string,
      tree: string,
      entries: ReadonlyMap<string, string>,
      dir: string,
    ) =>
      Effect.gen(function* () {
        const index = { GIT_INDEX_FILE: join(dir, "index") };
        yield* git(project, ["read-tree", tree], index);
        yield* git(
          project,
          ["update-index", "-z", "--index-info"],
          index,
          [...entries].map(([file, entry]) => `${entry}\t${file}\0`).join(""),
        );

        return (yield* git(project, ["write-tree"], index)).trim();
      });

    /** `tree` with each of `files` from `out` in its place, and each one's `<mode> <blob>`. */
    const overlay = (
      project: string,
      tree: string,
      out: string,
      files: ReadonlyArray<{ readonly path: string; readonly executable: boolean }>,
      dir: string,
    ) =>
      Effect.gen(function* () {
        if (files.length === 0) return { tree, entries: [] };

        const blobs = (yield* git(
          project,
          ["hash-object", "-w", "--stdin-paths"],
          {},
          files.map((f) => join(out, f.path)).join("\n"),
        ))
          .trim()
          .split("\n");

        const entries = files.map((f, i) => `${f.executable ? "100755" : "100644"} ${blobs[i]}`);
        const at = new Map(files.map((f, i) => [f.path, entries[i]!]));

        return { tree: yield* placed(project, tree, at, dir), entries };
      });

    /**
     * Git's merge of `theirs` into `ours`, which reads no global or system config: its tree, which holds
     * conflict markers where it conflicts, its conflicted files, each one's `<mode> <blob>` in `ours` where
     * it has one, and whether generated files may settle it.
     */
    const mergeTree = (project: string, ours: string, theirs: string) =>
      Effect.gen(function* () {
        const merged = yield* lock(project).withPermits(1)(
          Exec.exec(
            ["git", "--git-dir", path(project), "merge-tree", "--write-tree", "-z", ours, theirs],
            { env: identity },
          ),
        );

        // merge-tree exits 1 on a conflict, which may name no file, such as some directory renames, and also
        // when it can't read a commit, which the mirror lacks until it fetches: then it prints no tree. With -z
        // it prints the tree, a `<mode> <object> <stage>\t<path>` per conflicted file and stage, an empty
        // field, then each message as its paths' count, its paths, its type and its text.
        const fields = merged.stdout.split("\0");
        const tree = fields[0]!;

        if ((merged.exitCode !== 0 && merged.exitCode !== 1) || !/^[0-9a-f]{40,64}$/.test(tree)) {
          return yield* Exec.CommandFailed.make({
            command: `git merge-tree ${ours} ${theirs}`,
            exitCode: merged.exitCode,
            stderr: merged.stderr,
          });
        }

        const end = fields.indexOf("", 1);

        const stages = fields.slice(1, end).map((field) => {
          const [mode, blob, stage] = field.slice(0, field.indexOf("\t")).split(" ");

          return {
            file: field.slice(field.indexOf("\t") + 1),
            entry: `${mode} ${blob}`,
            ours: stage === "2",
          };
        });

        const conflicted = [...new Set(stages.map((s) => s.file))];

        const types: Array<string> = [];

        for (let i = end + 1; i < fields.length - 1;) {
          const count = Number(fields[i]);

          if (!Number.isInteger(count)) {
            types.push("unread");
            break;
          }

          types.push(fields[i + 1 + count]!);
          i += count + 3;
        }

        // Only conflicts in files' content, Git's stable types "CONFLICT (contents)" and, for a binary file,
        // "CONFLICT (binary)" too, are ones generated files can settle, mode and all; Git reports others, such
        // as a directory rename beside one, in messages alone.
        const settles = new Set(["Auto-merging", "CONFLICT (contents)", "CONFLICT (binary)"]);
        const clean = merged.exitCode === 0;

        return {
          tree,
          clean,
          conflicted,
          kept: new Map(stages.filter((s) => s.ours).map((s) => [s.file, s.entry])),
          mendable: clean || (conflicted.length > 0 && types.every((t) => settles.has(t))),
        };
      }).pipe(Effect.provideService(Exec.SpawnerTag, spawner));

    /** A merge about to be committed: Git's tree of it and the files that conflict in it. */
    interface Merging {
      readonly tree: string;
      readonly conflicted: ReadonlyArray<string>;
      readonly parents: readonly [ours: string, theirs: string];
      readonly message: string;
    }

    /** A merge committed with its generated files, its tree, and which files were generated. */
    interface Made {
      readonly sha: string;
      readonly tree: string;
      readonly generated: ReadonlySet<string>;
    }

    /** What a merge regenerates or builds and takes the files of, in order: a directory and its files, or why not. */
    interface Maker {
      readonly name: string;
      readonly make: (
        commit: string,
        link: string,
      ) => Effect.Effect<
        | {
            readonly out: string;
            readonly files: ReadonlyArray<{ readonly path: string; readonly executable: boolean }>;
          }
        | string
      >;
    }

    /** A temporary directory in the state directory, where the daemon sees the outputs' roots, unlike in a private /tmp. */
    const scratch = <A, E>(project: string, use: (dir: string) => Effect.Effect<A, E>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const parent = join(config.stateDir, "generated");
          mkdirSync(parent, { recursive: true });

          return mkdtempSync(join(parent, `${project}-`));
        }),
        use,
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );

    /**
     * The files the last merge took from these `generated` outputs of the project. A train guesses by them which
     * conflicts its generation settles, and what it then takes proves the guess.
     */
    const generatedFiles = new Map<string, ReadonlySet<string>>();

    const outputsOf = (project: string, { generated }: Generation) =>
      [project, ...generated].join(" ");

    /**
     * Commits a merge with the files the repository generates (`merge`), where `conflicted` are the files
     * that hold conflict markers in `tree`.
     */
    const generate = (
      project: string,
      { tree, conflicted, parents, message }: Merging,
      generation: Generation,
    ) =>
      Effect.gen(function* () {
        const { generated, build, regenerated, regenerate } = generation;
        // Builds run outside the lock, which only Git's own work here takes, so fetches go on meanwhile.
        const locked = lock(project).withPermits(1);
        // Only a command whose files conflict runs; an output that might settle the rest still builds.
        const rerun = regenerated.filter((r) => r.files.some((f) => conflicted.includes(f)));
        const unsettled = conflicted.filter((p) => !rerun.some((r) => r.files.includes(p)));

        if (generated.length === 0 && unsettled.length > 0) return { conflicts: unsettled };

        let commit = yield* locked(commitTree(project, tree, parents, message));

        if (generated.length === 0 && rerun.length === 0)
          return { sha: commit, tree, generated: new Set<string>() };
        let current = tree;
        const taken = new Set<string>();

        const makers: ReadonlyArray<Maker> = [
          ...rerun.map((r): Maker => ({
            name: r.run,
            make: (sha, link) =>
              regenerate(sha, r).pipe(
                Effect.map((files) => {
                  // Written out as an output's directory is, so both take the same way into the tree.
                  for (const [file, { content, executable }] of Object.entries(files)) {
                    mkdirSync(dirname(join(link, file)), { recursive: true });
                    writeFileSync(join(link, file), Buffer.from(content, "base64"), {
                      mode: executable ? 0o755 : 0o644,
                    });
                  }

                  return {
                    out: link,
                    files: Object.entries(files).map(([path, f]) => ({
                      path,
                      executable: f.executable,
                    })),
                  };
                }),
                Effect.catch((why) =>
                  Effect.succeed(`regenerating ${r.files.join(", ")} failed: ${why}`),
                ),
              ),
          })),
          ...generated.map((attr): Maker => ({
            name: attr,
            make: (sha, link) =>
              build(sha, attr, link).pipe(
                Effect.map(() => outputFiles(attr, link)),
                Effect.catch((why) => Effect.succeed(`generating ${attr} failed: ${why}`)),
              ),
          })),
        ];

        const failed = yield* scratch(project, (dir) =>
          Effect.gen(function* () {
            for (const [i, maker] of makers.entries()) {
              const output = yield* maker.make(commit, join(dir, `result-${i}`));

              if (typeof output === "string") return output;

              const next = yield* locked(
                Effect.gen(function* () {
                  const overlaid = yield* overlay(project, current, output.out, output.files, dir);

                  const changed = (yield* git(project, [
                    "diff-tree",
                    "-r",
                    "--name-only",
                    "-z",
                    current,
                    overlaid.tree,
                  ]))
                    .split("\0")
                    .filter(Boolean);

                  // A file in the output where the tree has a directory would replace what that holds.
                  const own = new Set(output.files.map((f) => f.path));
                  const other = changed.filter((p) => !own.has(p));

                  if (other.length > 0)
                    return `${maker.name} would change ${other.join(", ")}, which it holds no file for`;
                  // Git leaves out a file it takes for no path, such as `.git`.
                  const held = yield* treeFiles(project, overlaid.tree);

                  const lost = output.files.filter(
                    (f, i) => held.get(f.path) !== overlaid.entries[i],
                  );

                  if (lost.length > 0)
                    return `${maker.name} holds ${lost.map((f) => f.path).join(", ")}, which a tree can't hold`;

                  return {
                    tree: overlaid.tree,
                    commit:
                      overlaid.tree === current
                        ? commit
                        : yield* commitTree(project, overlaid.tree, parents, message),
                  };
                }),
              );

              if (typeof next === "string") return next;

              for (const f of output.files) taken.add(f.path);
              current = next.tree;
              commit = next.commit;
            }

            return null;
          }),
        );

        if (failed !== null) return { refused: failed };
        const left = conflicted.filter((p) => !taken.has(p));

        if (left.length > 0) return { conflicts: left };

        if (generated.length > 0) generatedFiles.set(outputsOf(project, generation), taken);

        if (current !== tree) {
          const changed = yield* git(project, ["diff-tree", "-r", "--name-only", tree, current]);
          yield* Effect.logInfo(
            `merging ${parents[1]} into ${parents[0]} of ${project} regenerated ${changed.trim().split("\n").join(", ")}`,
          );
        }

        return { sha: commit, tree: current, generated: taken };
      }).pipe(Effect.map((made): Made | Refusal => made));

    const merge = (
      project: string,
      ours: string,
      theirs: string,
      message: string,
      generation: Generation,
    ) =>
      Effect.gen(function* () {
        const { tree, conflicted, mendable } = yield* mergeTree(project, ours, theirs);

        if (!mendable) return { conflicts: conflicted };

        const made = yield* generate(
          project,
          { tree, conflicted, parents: [ours, theirs], message },
          generation,
        );

        return "sha" in made ? { sha: made.sha } : made;
      });

    /**
     * `train`, which builds the `generated` outputs once for all heads that Git merges, or whose conflicts are
     * all in files the repository generates. A conflict in another file first has them built for the merges
     * before it, which says whether that file is one too. A `regenerated` command runs for each head that
     * conflicts in its files, since it may read what the heads before left there. Null when the outputs can't
     * be built for the heads together, so that merging one by one has to say which head is why.
     */
    const together = (
      project: string,
      base: string,
      heads: ReadonlyArray<TrainHead>,
      generation: Generation,
      start: string,
    ) =>
      Effect.gen(function* () {
        const commands = new Set(generation.regenerated.flatMap((r) => r.files));
        let known = generatedFiles.get(outputsOf(project, generation)) ?? new Set<string>();
        const isGenerated = (f: string) => commands.has(f) || known.has(f);
        const conflicts: Array<{ readonly pr: number; readonly refusal: Refusal }> = [];
        let tip = base;
        /** The last merge as long as no output was built for it. */
        let last: Merging | null = null;
        /** The outputs' files that conflicted since they were built, with their markers. */
        const marked = new Map<string, string>();

        /** Builds the outputs for the merges so far; false when that fails. */
        const settle = Effect.gen(function* () {
          if (last === null) return true;
          const { tree } = last;

          const made = yield* generate(
            project,
            {
              ...last,
              tree:
                marked.size === 0
                  ? tree
                  : yield* scratch(project, (dir) => placed(project, tree, marked, dir)),
              conflicted: [...marked.keys()],
            },
            generation,
          );

          if (!("sha" in made)) {
            yield* Effect.logWarning(
              `generating for a train on ${base} of ${project} failed, so its members merge one by one: ${said(made)}`,
            );

            return false;
          }

          tip = made.sha;
          known = made.generated;
          last = null;
          marked.clear();

          return true;
        });

        for (const head of heads) {
          const message = trainSubject(head, start);
          let merged = yield* mergeTree(project, tip, head.sha);

          if (
            merged.mendable &&
            generation.generated.length > 0 &&
            !merged.conflicted.every(isGenerated) &&
            last !== null
          ) {
            if (!(yield* settle)) return null;
            merged = yield* mergeTree(project, tip, head.sha);
          }

          const { tree, conflicted, kept, mendable } = merged;

          if (!mendable) {
            conflicts.push({ pr: head.pr, refusal: { conflicts: conflicted } });
            continue;
          }

          const own = conflicted.filter((f) => !isGenerated(f));

          if (own.length > 0 && (tip !== base || generation.generated.length === 0)) {
            conflicts.push({ pr: head.pr, refusal: { conflicts: own } });
            continue;
          }

          const merging: Merging = { tree, conflicted, parents: [tip, head.sha], message };

          // Nothing is generated for the base itself, so building this merge has to say what is.
          if (own.length > 0) {
            const made = yield* generate(project, merging, generation);

            if ("sha" in made) {
              tip = made.sha;
              known = made.generated;
            } else conflicts.push({ pr: head.pr, refusal: made });
            continue;
          }

          const built = conflicted.filter((f) => !commands.has(f));

          // This merge lands with the train, so it holds no markers: the outputs' files wait with theirs.
          const clean =
            built.length === 0
              ? tree
              : yield* scratch(project, (dir) =>
                  placed(project, tree, new Map(built.map((f) => [f, kept.get(f)!])), dir),
                );

          const made = yield* generate(
            project,
            { ...merging, tree: clean, conflicted: conflicted.filter((f) => commands.has(f)) },
            { ...generation, generated: [] },
          );

          if (!("sha" in made)) {
            // The command may have failed on an output's file that is stale here and wouldn't be one by one.
            if (generation.generated.length > 0 && (last !== null || built.length > 0)) return null;
            conflicts.push({ pr: head.pr, refusal: made });
            continue;
          }

          if (built.length > 0) {
            const files = yield* treeFiles(project, tree);

            for (const f of built) marked.set(f, files.get(f)!);
          }

          last = { ...merging, tree: made.tree };
          tip = made.sha;
        }

        if (generation.generated.length > 0 && !(yield* settle)) return null;

        return { sha: tip === base ? null : tip, conflicts };
      });

    const oneByOne = (
      project: string,
      base: string,
      heads: ReadonlyArray<TrainHead>,
      generation: Generation,
      start: string,
    ) =>
      Effect.gen(function* () {
        let tip = base;
        const conflicts: Array<{ readonly pr: number; readonly refusal: Refusal }> = [];

        for (const head of heads) {
          const merged = yield* merge(
            project,
            tip,
            head.sha,
            trainSubject(head, start),
            generation,
          );

          if ("sha" in merged) tip = merged.sha;
          else conflicts.push({ pr: head.pr, refusal: merged });
        }

        return { sha: tip === base ? null : tip, conflicts };
      });

    const entries = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
    const remove = (dir: string) => Effect.promise(() => rm(dir, { recursive: true, force: true }));

    /**
     * Removes the mirror and revisions of a repository that is no longer a project, and revisions no
     * run used for a day; extracting one again is cheap.
     */
    const sweep = Effect.gen(function* () {
      const mirrors = join(config.stateDir, "mirrors");
      const revs = join(config.stateDir, "revs");

      const names = new Set([
        ...entries(mirrors).map((entry) => entry.replace(/\.git$/, "")),
        ...entries(revs),
      ]);

      yield* Effect.forEach(
        [...names].filter((name) => projects.get(name) === undefined),
        (name) =>
          lock(name).withPermits(1)(
            Effect.gen(function* () {
              yield* remove(join(mirrors, `${name}.git`));
              yield* remove(join(revs, name));
              yield* Effect.logInfo(`removed the mirror of ${name}, which is no longer a project`);
            }),
          ),
        { discard: true },
      );

      const active = new Set(
        (yield* sql<{ project: string; sha: string }>`select project, sha from runs
      where status in ('queued', 'planning', 'running')`).map((run) => `${run.project}/${run.sha}`),
      );

      // Synchronous from here: a run that started meanwhile has touched its revision when it took it.
      const now = Date.now();

      for (const project of entries(revs)) {
        for (const entry of entries(join(revs, project))) {
          const dir = join(revs, project, entry);

          // Scratch directories start with their revision too.
          if (
            active.has(`${project}/${entry.split(".")[0]}`) ||
            now - statSync(dir).mtimeMs < 86_400_000
          )
            continue;
          rmSync(dir, { recursive: true, force: true });
        }
      }
    });

    const swept = sweep.pipe(
      Effect.catchCause((cause) => Effect.logWarning("sweeping mirrors failed", cause)),
    );

    yield* swept;
    yield* Effect.sleep("10 minutes").pipe(
      Effect.andThen(swept),
      Effect.forever,
      Effect.forkScoped,
    );

    return {
      path,
      fetch,
      hasPipeline,
      pipelineTree: (project, sha) =>
        git(project, ["rev-parse", "--verify", "--quiet", `${sha}:.calder`]).pipe(
          Effect.map((out) => out.trim()),
          Effect.orElseSucceed(() => null),
        ),
      commit,
      between: (project, from, to) =>
        git(project, ["log", "--first-parent", "--format=%H %ct", `${from}..${to}`]).pipe(
          Effect.map((out) =>
            out
              .split("\n")
              .filter(Boolean)
              .map((line) => {
                const [sha, at] = line.split(" ");

                return { sha: sha!, at: Number(at) * 1000 };
              }),
          ),
        ),
      branches: (project) =>
        // A fetch would leave half a mirror of a project that is gone.
        projects.get(project) === undefined
          ? Effect.succeed(null)
          : fetch(project).pipe(
              // Git itself waits for good for a forge that takes the connection and never answers.
              Effect.timeout("2 minutes"),
              Effect.andThen(
                git(project, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]),
              ),
              Effect.map((out) => new Set(out.split("\n").filter((name) => name !== ""))),
              Effect.catchCause((cause) =>
                Effect.logWarning(`could not ask for the branches of ${project}`, cause).pipe(
                  Effect.as(null),
                ),
              ),
            ),
      ref: (project, name) =>
        // Takes full names only, where rev-parse would also read `<name>~1`.
        git(project, ["show-ref", "--verify", "--hash", "--", name]).pipe(
          Effect.map((out) => out.trim()),
          Effect.orElseSucceed(() => null),
        ),
      contains: (project, revision, commit) =>
        git(project, ["merge-base", "--is-ancestor", commit, revision]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      mergeBase: (project, branch, revision) =>
        git(project, ["merge-base", `refs/heads/${branch}`, revision]).pipe(
          Effect.map((out) => out.trim()),
          Effect.orElseSucceed(() => null),
        ),
      pipelineDir: (project, sha) =>
        Effect.gen(function* () {
          const root = join(config.stateDir, "revs", project, sha);

          if (!extracted(root)) {
            if (!(yield* hasPipeline(project, sha)))
              return yield* NoPipeline.make({ revision: sha });
            yield* extract(root, (scratch) =>
              Repo.unpack(path(project), sha, ".calder", scratch).pipe(
                Effect.provideService(Exec.SpawnerTag, spawner),
                Effect.andThen(Effect.sync(() => groupReadable(scratch))),
              ),
            );
          }

          const now = new Date();
          utimesSync(root, now, now);
          const dir = join(root, ".calder");
          // A revision extracted before a deploy still links the SDK of the Calder that planned it then.
          link(join(dir, "node_modules"), config.sdk);

          return dir;
        }),
      join: (project, base, head, message) =>
        commitTree(project, `${head}^{tree}`, [base, head], message),
      merge,
      conflicts: (project, ours, theirs) =>
        Effect.map(mergeTree(project, ours, theirs), (m) => (m.clean ? null : m.conflicted)),
      train: (project, base, heads, generation, start = base) =>
        Effect.gen(function* () {
          const built =
            heads.length < 2 ? null : yield* together(project, base, heads, generation, start);

          return built ?? (yield* oneByOne(project, base, heads, generation, start));
        }),
      trainOf: (project, sha) =>
        Effect.gen(function* () {
          // A train's merges each name the base it started from, which may itself be a landed train's merge.
          const log = yield* git(project, ["log", "--first-parent", "--format=%H %P%x09%s", sha]);
          const heads: Array<TrainMember> = [];
          let base: string | null = null;

          for (const line of log.split("\n")) {
            const [commits = "", subject = ""] = line.split("\t");
            const [commit = "", , second] = commits.split(" ");

            if (commit === base) break;
            const m = trainMerge.exec(subject);

            if (m === null || second !== m[2] || (base !== null && m[3] !== base)) break;
            base = m[3]!;
            heads.push({ pr: Number(m[1]), sha: m[2]!, tip: commit });
          }

          return { base: base ?? sha, heads: heads.toReversed() };
        }),
      push: (project, sha, ref, options) =>
        Effect.flatMap(hosting.push(projects.get(project)!.repo), ({ url, env }) =>
          git(
            project,
            [
              "push",
              "-q",
              ...(options?.force === true ? ["--force"] : []),
              ...(options?.lease === undefined
                ? []
                : [`--force-with-lease=${ref}:${options.lease}`]),
              url,
              `${sha}:${ref}`,
            ],
            env,
          ),
        ).pipe(whileBusy(project), Effect.asVoid),
      flake: (project, sha) => `git+file://${path(project)}?rev=${sha}`,
      byUrl: () => {
        const mirrored = projects
          .all()
          .filter((project) => existsSync(join(path(project.name), "HEAD")));

        const named = (project: string, repo: ForgeRepo) =>
          hosting.urls(repo).map((url) => [url, path(project)] as const);

        // A repository's own project comes last and wins over one that had the repository before.
        return Object.fromEntries([
          ...mirrored.flatMap((p) => (p.earlier ?? []).flatMap((repo) => named(p.name, repo))),
          ...mirrored.flatMap((p) => named(p.name, p.repo)),
        ]);
      },
    };
  }),
);
