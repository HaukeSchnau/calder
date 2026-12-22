import * as Effect from "effect/Effect";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as Exec from "#/Exec.ts";

/** Git environment that reads the controller's mirror, which another user owns. */
export const gitEnv = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "*",
  GIT_TERMINAL_PROMPT: "0",
};

/**
 * Git environment that fetches each URL from its mirror instead, for every process of a job: a path on
 * this host, or a URL of the controller's git endpoint for an agent's worker. A push to the URL itself, or
 * to a remote with that URL and no `pushurl`, still goes there, such as fleet's snapshot of its public
 * directory to fleet-kit, which would land in the mirror otherwise. `extra` goes first.
 */
export const insteadOf = (
  mirrors: Readonly<Record<string, string>>,
  extra: ReadonlyArray<readonly [string, string]> = [],
): Record<string, string> => {
  const entries: ReadonlyArray<readonly [string, string]> = [
    ...extra,
    ...Object.entries(mirrors).flatMap(([url, mirror]) => [
      [`url.${/^https?:\/\//.test(mirror) ? mirror : `file://${mirror}`}.insteadOf`, url] as const,
      [`url.${url}.pushInsteadOf`, url] as const,
    ]),
  ];

  return Object.fromEntries([
    ["GIT_CONFIG_COUNT", String(entries.length)],
    ...entries.flatMap(([key, value], i) => [
      [`GIT_CONFIG_KEY_${i}`, key],
      [`GIT_CONFIG_VALUE_${i}`, value],
    ]),
  ]);
};

/**
 * Removes the lock files in a repository's git directory, and returns them. Git removes its locks when it
 * fails or is stopped, but not when it is killed, as the OOM killer does, and then every later git command
 * that takes the lock fails: a fetch killed on 10.12. left `shallow.lock` in a slot, and each job on that
 * slot failed until someone deleted it. Only for a repository no git process can be using.
 */
export const unlock = (gitDir: string) =>
  Effect.sync(() => {
    // A job may have left symlinks in the slot: none is followed, so only this repository's locks go.
    const locks = (dir: string, deep: boolean): ReadonlyArray<string> =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? deep || entry.name === "refs"
            ? locks(join(dir, entry.name), true)
            : []
          : entry.isFile() && entry.name.endsWith(".lock")
            ? [join(dir, entry.name)]
            : [],
      );

    if (!existsSync(gitDir) || !lstatSync(gitDir).isDirectory()) return [];
    const found = locks(gitDir, false);

    for (const path of found) rmSync(path, { force: true });

    return found;
  });

/**
 * Writes `path` of a revision into the existing directory `dir`, as a checkout has it. Not `git archive`,
 * which leaves out what .gitattributes marks `export-ignore` and rewrites `export-subst` files, and which
 * takes no option against either. The index goes beside `dir`, since a mirror belongs to another user.
 */
export const unpack = (gitDir: string, revision: string, path: string, dir: string) => {
  const index = `${dir}.index`;

  return Exec.run(
    ["git", "--git-dir", gitDir, "--work-tree", dir, "checkout", "-q", revision, "--", path],
    { env: { ...gitEnv, GIT_INDEX_FILE: index } },
  ).pipe(Effect.ensuring(Effect.sync(() => rmSync(index, { force: true }))), Effect.asVoid);
};

export const make = (mirror: string, revision: string) =>
  Effect.gen(function* () {
    const git = (args: ReadonlyArray<string>) =>
      Exec.run(["git", "--git-dir", mirror, ...args], { env: gitEnv });

    const files = yield* Effect.cached(
      git(["ls-tree", "-r", "-z", "--name-only", revision]).pipe(
        Effect.map((out) => out.split("\0").filter(Boolean)),
      ),
    );

    /** Every file of the revision with its blob id and mode (`100644`, `100755`, `120000` for a symlink). */
    const entries = yield* Effect.cached(
      git(["ls-tree", "-r", "-z", revision]).pipe(
        Effect.map((out) =>
          out
            .split("\0")
            .filter(Boolean)
            .map((entry) => {
              const [meta, path] = entry.split("\t");
              const [mode, , oid] = meta!.split(" ");

              return { path: path!, oid: oid!, mode: mode! };
            }),
        ),
      ),
    );

    const show = (path: string) =>
      git(["show", `${revision}:${path}`]).pipe(Effect.orElseSucceed(() => undefined));

    /** Object ids of paths at the revision: trees for directories, blobs for files. Missing paths are left out. */
    const objectIds = (paths: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const ids = new Map<string, string>();

        if (paths.includes("."))
          ids.set(".", (yield* git(["rev-parse", `${revision}^{tree}`])).trim());
        const rest = [...new Set(paths.filter((p) => p !== "."))];

        for (let i = 0; i < rest.length; i += 500) {
          const out = yield* git(["ls-tree", "-z", revision, "--", ...rest.slice(i, i + 500)]);

          for (const entry of out.split("\0").filter(Boolean)) {
            const [meta, path] = entry.split("\t");
            ids.set(path!, meta!.split(" ")[2]!);
          }
        }

        return ids as ReadonlyMap<string, string>;
      });

    /** Contents of many files at the revision in one `git cat-file --batch`. Missing ones are left out. */
    const read = (paths: ReadonlyArray<string>) =>
      Effect.callback<ReadonlyMap<string, string>, Error>((resume) => {
        const out = new Map<string, string>();

        if (paths.length === 0) return resume(Effect.succeed(out));

        const child = spawn("git", ["--git-dir", mirror, "cat-file", "--batch"], {
          env: { ...process.env, ...gitEnv },
          stdio: ["pipe", "pipe", "ignore"],
        });

        const chunks: Array<Buffer> = [];
        child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
        child.on("error", (error) => resume(Effect.fail(error)));
        child.on("close", () => {
          const bytes = Buffer.concat(chunks);
          let at = 0;

          for (const path of paths) {
            const end = bytes.indexOf(10, at);

            if (end < 0) break;
            const header = bytes.toString("utf8", at, end);
            at = end + 1;

            if (header.endsWith(" missing") || header.endsWith(" ambiguous")) continue;
            const size = Number(header.split(" ")[2]);
            out.set(path, bytes.toString("utf8", at, at + size));
            at += size + 1;
          }

          resume(Effect.succeed(out));
        });
        child.stdin.end(paths.map((p) => `${revision}:${p}\n`).join(""));
      }).pipe(Effect.orDie);

    /** When the revision was committed, in seconds since the epoch: a flake's `self.lastModified`. */
    const committed = Effect.cached(
      git(["show", "-s", "--format=%ct", revision]).pipe(Effect.map((out) => Number(out.trim()))),
    );

    return { files, entries, show, objectIds, read, committed: yield* committed };
  });

export type Repo = Effect.Success<ReturnType<typeof make>>;

/** Compare the head to its fork point, counting both sides of a rename. */
export const changes = (mirror: string, branch: string, head: string) =>
  Effect.gen(function* () {
    const git = (args: ReadonlyArray<string>) =>
      Exec.run(["git", "--git-dir", mirror, ...args], { env: gitEnv });

    const base = (yield* git(["merge-base", "--all", `refs/heads/${branch}`, head])).trim();

    if (base.includes("\n")) return undefined;

    const diff = yield* git(["diff", "--name-only", "-z", "--no-renames", base, head, "--"]);

    return { before: yield* make(mirror, base), paths: diff.split("\0").filter(Boolean) };
  }).pipe(Effect.orElseSucceed(() => undefined));
