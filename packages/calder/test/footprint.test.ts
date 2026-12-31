import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Calder, cmd, Event, Files, Flake, Nix, On, Setup, type Step, Task } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";
import * as Rows from "#/controller/Rows.ts";
import * as Trust from "#/controller/Trust.ts";
import { appAttr, type Records, type RunInfo } from "#/Protocol.ts";
import * as Footprint from "#/worker/Footprint.ts";
import {
  audit,
  byDependencies,
  evaluationContext,
  fromRecords,
  heldRecords,
  ownReads,
  recorder,
  resolve,
  vetted,
} from "#/worker/Resolve.ts";
import { drive, step } from "./drive.ts";
import { memoryRepo } from "./memory-repo.ts";
import { layer as sqlite } from "./sqlite.ts";
import { askedAttrs, reportTag } from "./expression.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const src = "/nix/store/00000000000000000000000000000000-source";

/** strace's lines for a call: `openat` of a file, a directory, a lookup, or a failed one. */
const open = (path: string, fd = 7) =>
  `1 openat(AT_FDCWD, "${path}", O_RDONLY|O_NOFOLLOW|O_CLOEXEC) = ${fd}`;

const list = (path: string) =>
  `1 openat(AT_FDCWD, "${path}", O_RDONLY|O_NONBLOCK|O_CLOEXEC|O_DIRECTORY) = 8`;

const look = (path: string) =>
  `1 newfstatat(AT_FDCWD, "${path}", {st_mode=S_IFREG|0444, st_size=1, ...}, AT_SYMLINK_NOFOLLOW) = 0`;

const missing = (path: string) =>
  `1 newfstatat(AT_FDCWD, "${path}", 0x7ffc, AT_SYMLINK_NOFOLLOW) = -1 ENOENT (No such file or directory)`;

const nonce = "5eed";
const mark = (i: number) => missing(`${src}/.calder-derivation-${nonce}-${i}`);

const files = (tree: Record<string, string>, modes: Record<string, string> = {}) =>
  Footprint.tree(
    Object.entries(tree).map(([path, oid]) => ({ path, oid, mode: modes[path] ?? "100644" })),
  );

describe("footprints", () => {
  it("splits an evaluator's touches of the source between its attributes, each a prefix", () => {
    const trace = Footprint.parseTrace(
      [
        '1 execve("/run/current-system/sw/bin/nix", ["nix"], 0x0 /* 3 vars */) = 0',
        open("/etc/nix/nix.conf"),
        open(`${src}/flake.nix`),
        open(`${src}/flake.lock`),
        // nixpkgs and other store paths come from what was read and the pinned inputs.
        open("/nix/store/11111111111111111111111111111111-source/lib/default.nix"),
        mark(0),
        list(`${src}/hosts`),
        `2 newfstatat(AT_FDCWD, "${src}/hosts/a.nix",  <unfinished ...>`,
        look(`${src}/README.md`),
        "2 <... newfstatat resumed>{st_mode=S_IFREG|0444, st_size=1, ...}, AT_SYMLINK_NOFOLLOW) = 0",
        missing(`${src}/hosts/b.nix`),
        mark(1),
      ].join("\n"),
      src,
      nonce,
    );

    expect(trace.broken).toBeNull();
    expect(trace.marks).toEqual([2, 6]);
    const at = files({ "flake.nix": "1", "flake.lock": "2", "hosts/a.nix": "3", "README.md": "4" });
    const pass = Footprint.footprints(trace, at);
    expect(pass.entries).toEqual([
      ["flake.nix", "read"],
      ["flake.lock", "read"],
      ["hosts", "list"],
      ["README.md", "lookup"],
      ["hosts/a.nix", "lookup"],
      ["hosts/b.nix", "lookup"],
    ]);
    expect(pass.counts).toEqual([2, 6]);

    const digests = (tree: Footprint.Tree) =>
      pass.counts.map((count) => Footprint.digest(tree, pass.entries, count!, "nix"));

    const before = digests(at);
    // Changing a file only looked up, or one nobody touched, keeps both footprints.
    expect(
      digests(
        files({
          "flake.nix": "1",
          "flake.lock": "2",
          "hosts/a.nix": "9",
          "README.md": "8",
          "docs/x.md": "7",
        }),
      ),
    ).toEqual(before);
    // A file appearing in a listed directory, or one that was missing, changes the second only.
    expect(
      digests(
        files({
          "flake.nix": "1",
          "flake.lock": "2",
          "hosts/a.nix": "3",
          "hosts/b.nix": "5",
          "README.md": "4",
        }),
      ),
    ).toEqual([before[0], expect.not.stringMatching(before[1]!)]);

    // A read file's content or mode changes the first, and so the second.
    const changed = digests(
      files({ "flake.nix": "1", "flake.lock": "6", "hosts/a.nix": "3", "README.md": "4" }),
    );

    expect(changed[0]).not.toEqual(before[0]);
    expect(changed[1]).not.toEqual(before[1]);
    expect(
      digests(
        files(
          { "flake.nix": "1", "flake.lock": "2", "hosts/a.nix": "3", "README.md": "4" },
          { "flake.nix": "100755" },
        ),
      )[0],
    ).not.toEqual(before[0]);
  });

  it("gives no footprint from the first touch it can't attribute on", () => {
    const at = files(
      { "flake.nix": "1", "sub/flake.nix": "2", vendor: "c0ffee" },
      { vendor: "160000" },
    );

    const trace = (line: string) =>
      Footprint.parseTrace(
        [open(`${src}/flake.nix`), mark(0), line, mark(1), open(`${src}/flake.nix`), mark(2)].join(
          "\n",
        ),
        src,
        nonce,
      );

    const counts = (line: string) => Footprint.footprints(trace(line), at).counts;
    // A flake input relative to the source (`path:./sub`) is read from the source: an ordinary entry.
    expect(counts(open(`${src}/sub/flake.nix`))).toEqual([1, 2, 2]);
    // A file inside a submodule, which git lists only as a commit: the source and git disagree.
    expect(counts(open(`${src}/vendor/lib.nix`))).toEqual([1, null, null]);
    // A path strace had to escape, a path relative to a descriptor, an error other than a missing path.
    expect(counts(open(`${src}/caf\\303\\251.nix`))).toEqual([1, null, null]);
    expect(counts('1 openat(9, "flake.nix", O_RDONLY) = 10')).toEqual([1, null, null]);
    // A line about the source that comes out as neither a touch nor a marker, such as a call strace
    // printed in a form the recorder doesn't read, or a marker flake code made without the nonce.
    expect(
      counts(
        `1 getdents64(8</nix/store/00000000000000000000000000000000-source/sub>, 0x5555 /* 3 entries */, 32768) = 72`,
      ),
    ).toEqual([1, null, null]);
    expect(counts(missing(`${src}/.calder-derivation-0`))).toEqual([1, 2, 2]);
    expect(counts(missing(`${src}/.calder-derivation-forged-1`))).toEqual([1, 2, 2]);
    // A directory opened without O_DIRECTORY is listed all the same.
    expect(Footprint.footprints(trace(open(`${src}/sub`)), at).entries).toContainEqual([
      "sub",
      "list",
    ]);
    expect(
      counts(`1 openat(AT_FDCWD, "${src}/secret", O_RDONLY) = -1 EACCES (Permission denied)`),
    ).toEqual([1, null, null]);
  });

  it("follows Nix 2.35, which reaches the source's files relative to descriptors strace -y names", () => {
    const at = files({ "flake.nix": "1", "sub/a.nix": "2", "sub/l.nix": "3", O_PATH: "4" });
    const fd = (path: string) => `6<${path}>`;

    // Lines as strace -y printed them for Nix 2.35.6, which opens the source once (posix-source-accessor.cc).
    const trace = Footprint.parseTrace(
      [
        `1 openat(AT_FDCWD</tmp>, "${src}", O_RDONLY|O_NOFOLLOW|O_CLOEXEC) = 6<${src}>`,
        `1 newfstatat(${fd(src)}, "", {st_mode=S_IFDIR|0555, st_size=4, ...}, AT_EMPTY_PATH) = 0`,
        `1 openat2(${fd(src)}, "flake.nix", {flags=O_RDONLY|O_CLOEXEC, resolve=RESOLVE_NO_SYMLINKS|RESOLVE_BENEATH}, 24) = 4<${src}/flake.nix>`,
        `1 newfstatat(${fd(src)}, "flake.lock", 0x7ffc, AT_SYMLINK_NOFOLLOW) = -1 ENOENT (No such file or directory)`,
        `1 newfstatat(${fd(src)}, ".calder-derivation-${nonce}-0", 0x7ffc, AT_SYMLINK_NOFOLLOW) = -1 ENOENT (No such file or directory)`,
        `1 openat2(${fd(src)}, "sub", {flags=O_RDONLY|O_CLOEXEC|O_PATH|O_DIRECTORY, resolve=RESOLVE_NO_SYMLINKS|RESOLVE_BENEATH}, 24) = 4<${src}/sub>`,
        `1 openat2(4<${src}/sub>, "a.nix", {flags=O_RDONLY|O_CLOEXEC, resolve=RESOLVE_NO_SYMLINKS|RESOLVE_BENEATH}, 24) = 10<${src}/sub/a.nix>`,
        `1 readlinkat(4<${src}/sub>, "l.nix", "a.nix", 1024) = 5`,
        `1 openat(${fd(src)}, ".", O_RDONLY|O_CLOEXEC|O_DIRECTORY) = 4<${src}>`,
        // A file whose name spells a flag is read all the same.
        `1 openat2(${fd(src)}, "O_PATH", {flags=O_RDONLY|O_CLOEXEC, resolve=RESOLVE_BENEATH}, 24) = 4<${src}/O_PATH>`,
        mark(1),
      ].join("\n"),
      src,
      nonce,
    );

    expect(trace.broken).toBeNull();
    expect(Footprint.footprints(trace, at).entries).toEqual([
      ["", "list"],
      ["flake.nix", "read"],
      ["flake.lock", "lookup"],
      ["sub", "lookup"],
      ["sub/a.nix", "read"],
      ["sub/l.nix", "read"],
      ["O_PATH", "read"],
    ]);

    const counts = (line: string) =>
      Footprint.footprints(
        Footprint.parseTrace(
          [open(`${src}/flake.nix`), mark(0), line, mark(1)].join("\n"),
          src,
          nonce,
        ),
        at,
      ).counts;

    // A descriptor strace couldn't name, or a path that climbs out of it, could be anywhere.
    expect(counts(`1 openat(6, "flake.nix", O_RDONLY) = 10`)).toEqual([1, null]);
    expect(
      counts(
        `1 openat(6</nix/store/11111111111111111111111111111111-x/a>, "../../${src.slice(11)}/flake.nix", O_RDONLY) = 10`,
      ),
    ).toEqual([1, null]);
    // A descriptor outside the source is Nix's own.
    expect(counts(`1 openat(6</etc>, "nix/nix.conf", O_RDONLY) = 10</etc/nix/nix.conf>`)).toEqual([
      1, 1,
    ]);
  });
});

describe("records", () => {
  const at = files({ "flake.nix": "1", "flake.lock": "2", "src/app.ts": "3" });

  const entries = [
    ["flake.nix", "read"],
    ["flake.lock", "read"],
  ] as const;

  const drv = {
    drv: "/nix/store/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-shell.drv",
    out: "/nix/store/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-shell",
    system: "aarch64-linux",
  };

  const records = {
    footprints: [{ id: "1", revision: "a".repeat(40), entries: [...entries] }],
    evaluations: [
      {
        id: 7,
        attr: "devShells.aarch64-linux.ci",
        footprint: "1",
        count: 2,
        digest: Footprint.digest(at, entries, 2, "nix 2.34"),
        derivation: drv,
      },
    ],
  };

  it("takes an attribute's derivation where its footprint holds, and evaluates it where it doesn't", () => {
    expect(
      fromRecords(
        records,
        ["devShells.aarch64-linux.ci"],
        files({ "flake.nix": "1", "flake.lock": "2", "src/app.ts": "4" }),
        "nix 2.34",
      ),
    ).toEqual(new Map([["devShells.aarch64-linux.ci", { derivation: drv, id: 7 }]]));
    expect(
      fromRecords(
        records,
        ["devShells.aarch64-linux.ci"],
        files({ "flake.nix": "1", "flake.lock": "5", "src/app.ts": "3" }),
        "nix 2.34",
      ),
    ).toEqual(new Map());
    // Another Nix, system or setting that changes results: the record counts nowhere.
    expect(fromRecords(records, ["devShells.aarch64-linux.ci"], at, "nix 2.35")).toEqual(new Map());
  });

  it.effect(
    "records nothing without strace or a flake Nix describes, so the plan evaluates as before",
    () =>
      Effect.gen(function* () {
        const answering = (answers: Record<string, { code: number; stdout?: string }>) =>
          ChildProcessSpawner.make((command) =>
            Effect.succeed(
              (() => {
                const argv = ChildProcess.isStandardCommand(command)
                  ? [command.command, ...command.args]
                  : [];

                const answer = answers[argv.slice(0, 2).join(" ")] ?? { code: 1 };

                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(answer.code)),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  stdout: Stream.make(new TextEncoder().encode(answer.stdout ?? "")),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                });
              })(),
            ),
          );

        const run = { flake: `git+file:///mirror?rev=${"a".repeat(40)}` } as RunInfo;
        const repo = memoryRepo({ "flake.nix": "{}" });

        const with_ = (answers: Record<string, { code: number; stdout?: string }>) =>
          recorder(run, repo).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, answering(answers)),
          );

        // What `nix flake prefetch --json` says.
        const metadata = JSON.stringify({
          storePath: src,
          hash: "sha256-x=",
          locked: { rev: "a".repeat(40), revCount: 3, lastModified: 1 },
        });

        const nix = {
          "nix --version": { code: 0, stdout: "nix (Nix) 2.34.9" },
          "nix config": { code: 0, stdout: "true" },
          "sh -c": { code: 0, stdout: "" },
        };

        if (process.platform === "linux") {
          expect(
            (yield* with_({
              ...nix,
              "strace -V": { code: 0 },
              "nix flake": { code: 0, stdout: metadata },
            }))?.url,
          ).toBe(`path:${src}?rev=${"a".repeat(40)}&revCount=3&lastModified=1&narHash=sha256-x%3D`);
        }

        expect(yield* with_({ "nix flake": { code: 0, stdout: metadata } })).toBeUndefined();
        expect(
          yield* with_({ "strace -V": { code: 0 }, "nix flake": { code: 1 } }),
        ).toBeUndefined();
        expect(
          yield* with_({ "strace -V": { code: 0 }, "nix flake": { code: 0, stdout: "{}" } }),
        ).toBeUndefined();
      }),
  );

  it.effect(
    "are read by trusted runs and forks only from trusted runs, and written by no fork",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const push = (branch: string) => JSON.stringify({ _tag: "Push", branch });

        const keep = (
          id: string,
          trust: "pr" | "trusted",
          fork: 0 | 1,
          derivation: typeof drv,
          event = push("main"),
        ) =>
          Rows.keepRecords(
            { project: "app", id, trust },
            Rows.provenanceOf({ trust, fork, event }, "main"),
            {
              ...records,
              evaluations: [{ ...records.evaluations[0]!, derivation }],
            },
          );

        yield* keep("app-1", "trusted", 0, drv);
        yield* keep(
          "app-2",
          "pr",
          0,
          { ...drv, drv: "/nix/store/yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy-shell.drv" },
          JSON.stringify({ _tag: "PullRequest", number: 1 }),
        );
        yield* keep(
          "app-3",
          "pr",
          1,
          { ...drv, drv: "/nix/store/zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz-fork.drv" },
          JSON.stringify({ _tag: "PullRequest", number: 2 }),
        );
        // A push or manual run of another branch runs that branch's ci.ts in the trusted worker: it keeps nothing.
        yield* keep(
          "app-4",
          "trusted",
          0,
          { ...drv, drv: "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-branch.drv" },
          push("feature"),
        );
        yield* keep(
          "app-5",
          "trusted",
          0,
          { ...drv, drv: "/nix/store/mmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmm-branch.drv" },
          JSON.stringify({ _tag: "Manual", inputs: {}, branch: "feature" }),
        );
        expect(
          (yield* sql<{ run_id: string }>`select run_id from evaluations order by id`).map(
            (r) => r.run_id,
          ),
        ).toEqual(["app-1", "app-2"]);

        const keeps = (event: unknown) =>
          Trust.records(
            Rows.provenanceOf({ fork: 0, trust: "trusted", event: JSON.stringify(event) }, "main"),
          );

        expect(keeps({ _tag: "Schedule", cron: "0 * * * *" })).toBe(true);
        // A manual run without a branch is from before runs recorded it, and counts as the default branch's.
        // From before manual runs named their branch, when one of another branch looked the same.
        expect(keeps({ _tag: "Manual", inputs: {} })).toBe(false);
        expect(keeps({ _tag: "Manual", inputs: {}, branch: "main" })).toBe(true);

        const newest = (trust: "pr" | "trusted", fork: 0 | 1) =>
          Effect.map(
            Rows.records(
              { project: "app" },
              Rows.provenanceOf({ trust, fork, event: '{"_tag":"Schedule"}' }, "main"),
            ),
            (r) => r?.evaluations.map((e) => e.derivation?.drv),
          );

        // A pull request's ci.ts runs in the worker that records, so what it recorded never reaches a trusted run.
        expect(yield* newest("trusted", 0)).toEqual([
          "/nix/store/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-shell.drv",
        ]);
        expect(yield* newest("pr", 1)).toEqual([
          "/nix/store/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-shell.drv",
        ]);
        // A same-repo pull request takes both, newest first.
        expect(yield* newest("pr", 0)).toEqual([
          "/nix/store/yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy-shell.drv",
          "/nix/store/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-shell.drv",
        ]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.effect("of what read little stay for 20 versions, of what read much for three", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const files = Array.from({ length: 100 }, (_, i) => [`src/file-${i}.ts`, "read"] as const);

      for (let version = 1; version <= 22; version++) {
        yield* Rows.keepRecords({ project: "app", id: `app-${version}`, trust: "pr" }, "pr", {
          footprints: [
            { id: "shell", revision: "a", entries: [["flake.nix", "read"]] },
            { id: "build", revision: "a", entries: files },
          ],
          evaluations: ["shell", "build"].map((attr) => ({
            attr,
            footprint: attr,
            count: 1,
            digest: `${attr} ${version}`,
            derivation: null,
          })),
        });
      }

      const kept = (attr: string) =>
        Effect.map(
          sql<{ run_id: string }>`select run_id from evaluations where attr = ${attr} order by id`,
          (rows) => rows.map((r) => r.run_id),
        );

      expect(yield* kept("shell")).toEqual(Array.from({ length: 20 }, (_, i) => `app-${i + 3}`));
      expect(yield* kept("build")).toEqual(["app-20", "app-21", "app-22"]);
      expect(yield* sql`select id from footprints`).toHaveLength(23);
    }).pipe(Effect.provide(sqlite)),
  );
});

describe("evaluation order", () => {
  it("evaluates an attribute after those its last derivation depended on, those without one last", () => {
    const closures = new Map([
      ["release", { drv: "r.drv", closure: new Set(["r.drv", "deps.drv", "x.drv"]) }],
      ["shell", { drv: "s.drv", closure: new Set(["s.drv"]) }],
      ["gate", { drv: "g.drv", closure: new Set(["g.drv", "r.drv", "deps.drv"]) }],
      ["deps", { drv: "deps.drv", closure: new Set(["deps.drv"]) }],
    ]);

    expect(byDependencies(["shell", "gate", "release", "new", "deps"], closures)).toEqual([
      "shell",
      "deps",
      "release",
      "gate",
      "new",
    ]);
    expect(byDependencies(["shell", "release"], new Map())).toEqual(["shell", "release"]);
  });

  it("puts what read least first among attributes that don't depend on each other", () => {
    const entry = (attr: string, count: number) => ({
      attr,
      footprint: "1",
      count,
      digest: "",
      derivation: null,
    });

    // Last time two hosts went first and read 900 files each; the check after them read 10 more.
    const records = {
      footprints: [{ id: "1", revision: "a", entries: [] }],
      evaluations: [entry("srv-1", 900), entry("srv-2", 1800), entry("lint", 1810)],
    };

    const own = ownReads(records);
    expect(own).toEqual(
      new Map([
        ["srv-1", 900],
        ["srv-2", 900],
        ["lint", 10],
      ]),
    );
    const alone = (attr: string) => ({ drv: `${attr}.drv`, closure: new Set([`${attr}.drv`]) });
    const closures = new Map(["srv-1", "srv-2", "lint"].map((attr) => [attr, alone(attr)]));
    expect(byDependencies(["srv-1", "srv-2", "lint"], closures, own)).toEqual([
      "lint",
      "srv-1",
      "srv-2",
    ]);
  });
});

/** How loading the flake goes in an evaluation. */
type Loading = "works" | "fails" | "is too large";

/**
 * Answers commands by their first two words; `nix eval` of the plan's expression reports `evaluate`'s derivations,
 * up to the first that is an Error, whose message Nix then fails with, or none where the flake doesn't load (`loading`).
 */
const answering = (
  answers: Record<
    string,
    {
      readonly code?: number;
      readonly stdout?: string | ((argv: ReadonlyArray<string>) => string);
      readonly stderr?: string;
    }
  >,
  evaluate?: (attr: string) => unknown,
  loading: Loading = "works",
) => {
  const evaluated: Array<string> = [];
  const line = (text: string) => new TextEncoder().encode(`${text}\n`);

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const argv = ChildProcess.isStandardCommand(command)
        ? [command.command, ...command.args]
        : [];

      const reports = askedAttrs(argv.at(-1) ?? "").map(
        (attr, i) => [attr, String(i), attr] as const,
      );

      let stderr: Stream.Stream<Uint8Array> = Stream.empty;
      let code = 1;
      let stdout = "";

      if (argv[1] === "eval" && reports.length > 0 && loading !== "works") {
        stderr = Stream.make(line("error: cannot update unlocked flake input 'x' in pure mode"));
      } else if (argv[1] === "eval" && reports.length > 0 && evaluate !== undefined) {
        evaluated.push(...reports.map((m) => m[2]!));
        const tag = reportTag(argv.at(-1) ?? "");
        const values = reports.map((m) => evaluate(m[2]!));
        const failed = values.findIndex((value) => value instanceof Error);
        stderr = Stream.make(
          line(`trace: calder-flake-${tag}`),
          ...values
            .slice(0, failed < 0 ? undefined : failed)
            .map((value, i) =>
              line(`trace: calder-derivation-${tag} ${JSON.stringify([i, value])}`),
            ),
          ...(failed < 0 ? [] : [line(`error: ${(values[failed] as Error).message}`)]),
        );
        code = failed < 0 ? 0 : 1;
      } else {
        const answer = answers[argv.slice(0, 2).join(" ")];
        code = answer?.code ?? (answer === undefined ? 1 : 0);

        if (answer?.stderr !== undefined) stderr = Stream.make(line(answer.stderr));
        stdout =
          typeof answer?.stdout === "function" ? answer.stdout(argv) : (answer?.stdout ?? "");
      }

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode:
          reports.length > 0 && loading === "is too large"
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "ChildProcess",
                  method: "exitCode",
                  // The kernel's OOM killer.
                  cause: new Error("Process interrupted due to receipt of signal: 'SIGKILL'"),
                }),
              )
            : Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  return { spawner, evaluated };
};

describe("a plan of tasks that may run on another Linux system", () => {
  /** How the aarch64-linux shell evaluates: to its own system's derivation, to none, or to the run's system's. */
  const plan = (aarch64: "own" | "none" | "x86_64-linux") =>
    Effect.gen(function* () {
      const shellDrv = {
        drv: "/nix/store/ssssssssssssssssssssssssssssssss-shell.drv",
        out: "/nix/store/ssssssssssssssssssssssssssssssss-shell",
        system: "x86_64-linux",
      };

      const { spawner } = answering(
        {
          "nix --version": { stdout: "nix (Nix) 2.34.9" },
          "nix config": { stdout: "true" },
          "nix-store --check-validity": {},
          "nix-store --query": {},
        },
        (attr) =>
          !attr.includes("aarch64") || aarch64 === "own"
            ? { ...shellDrv, system: attr.split(".")[1]! }
            : aarch64 === "none"
              ? null
              : { ...shellDrv, system: aarch64 },
      );

      const flake = Flake.make({ devShells: ["ci"] });

      const install = Setup.make("install", {
        shell: flake.devShells.ci,
        inputs: Files.of("flake.nix"),
        run: cmd`pnpm install`,
      });

      const qa = Task.make("qa", {
        shell: flake.devShells.ci,
        setup: install,
        run: cmd`just qa`,
      });

      // Its only task stays here, and so does it.
      const local = Setup.make("local", {
        shell: flake.devShells.ci,
        inputs: Files.of("flake.nix"),
        run: cmd`pnpm install --dir local`,
      });

      const bundle = Task.make("bundle", {
        shell: flake.devShells.ci,
        run: cmd`just bundle`,
        outputs: { dist: "dist" },
      });

      const here = Task.make("here", {
        shell: flake.devShells.ci,
        setup: local,
        run: cmd`just here`,
        offload: false,
      });

      // A build's store path holds the run's system's binaries.
      const app = Nix.build(Flake.attr("packages.x86_64-linux.app"), { name: "app" });
      const e2e = Task.make("e2e", { shell: flake.devShells.ci, run: cmd`${app}/bin/e2e` });

      // One attribute names one system's shell.
      const pinned = Task.make("pinned", {
        shell: Flake.attr("devShells.x86_64-linux.ci") as never,
        run: cmd`just pinned`,
      });

      const project = Calder.project({ rules: [On.push("main", [qa, bundle, here, e2e, pinned])] });

      const run = {
        id: "app-1",
        project: "app",
        number: 1,
        revision: "b",
        branch: "main",
        trust: "trusted",
        event: Event.push("main"),
        flake: "git+file:///mirror",
        mirror: "/mirror",
        mirrors: {},
        pipelineDir: "",
        system: "x86_64-linux",
      } satisfies RunInfo;

      const spec = yield* resolve(
        yield* Calder.plan(project, run.event),
        project,
        run,
        memoryRepo({ "flake.nix": "{ }" }),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      return Object.fromEntries(
        spec.steps.flatMap((s) =>
          s.task !== null
            ? [[s.name, s.task.systems]]
            : s.setup !== null
              ? [[s.name, s.setup.systems]]
              : [],
        ),
      );
    });

  it.effect(
    "names the systems whose dev shell evaluated for those that make nothing system-bound and may offload",
    () =>
      Effect.gen(function* () {
        expect(yield* plan("own")).toEqual({
          // A setup goes where its tasks may go.
          install: ["aarch64-linux"],
          local: undefined,
          qa: ["aarch64-linux"],
          bundle: undefined,
          here: undefined,
          e2e: undefined,
          pinned: undefined,
        });
      }),
  );

  it.effect(
    "keeps a task on its own system when its dev shell doesn't evaluate for the other, without failing the plan",
    () =>
      Effect.gen(function* () {
        expect(yield* plan("none")).toEqual({
          install: undefined,
          local: undefined,
          qa: [],
          bundle: undefined,
          here: undefined,
          e2e: undefined,
          pinned: undefined,
        });
        // Such as a flake whose aarch64-linux shell takes the x86_64-linux packages.
        expect(yield* plan("x86_64-linux")).toEqual({
          install: undefined,
          local: undefined,
          qa: [],
          bundle: undefined,
          here: undefined,
          e2e: undefined,
          pinned: undefined,
        });
      }),
  );
});

describe("a pull request's plan", () => {
  const flake = Flake.make({ devShells: ["ci"] });
  const linux = Task.make("linux", { shell: flake.devShells.ci, offload: false, run: cmd`test` });
  const portable = Task.make("portable", { shell: flake.devShells.ci, run: cmd`test` });

  const on = (name: string, platform: Step.Platform) =>
    Task.make(name, { platform, shell: flake.devShells.ci, run: cmd`upload` });

  const project = Calder.project({
    rules: [
      On.pullRequest([linux, portable]),
      On.push("main", [linux, on("mac", "aarch64-darwin"), on("arm", "aarch64-linux")]),
    ],
  });

  /** The attributes a plan of `event` evaluates and its steps, where `broken` shells throw. */
  const planned = (
    event: Event.Event,
    broken: ReadonlyArray<string> = [],
    errors: Readonly<Record<string, string>> = {},
    { project: planning, loading }: { project: Calder.Project; loading: Loading } = {
      project,
      loading: "works",
    },
  ) =>
    Effect.gen(function* () {
      const { spawner, evaluated } = answering(
        {
          "nix --version": { stdout: "nix (Nix) 2.34.9" },
          "nix config": { stdout: "true" },
          "nix-store --check-validity": {},
          "nix eval": {
            code: 1,
            stderr:
              "error:\n       … while evaluating\n\n       error: Package ‘strace’ is not available",
          },
        },
        (attr) => {
          const system = attr.split(".")[1]!;
          const path = `/nix/store/${"s".repeat(32)}-shell-${system}`;

          if (errors[attr] !== undefined) return new Error(errors[attr]);

          return broken.includes(attr) ? null : { drv: `${path}.drv`, out: path, system };
        },
        loading,
      );

      const run = {
        id: "app-1",
        project: "app",
        number: 1,
        revision: "b",
        branch: "topic",
        trust: event._tag === "Push" ? "trusted" : "pr",
        event,
        flake: "git+file:///mirror",
        mirror: "/mirror",
        mirrors: {},
        pipelineDir: "",
        system: "x86_64-linux",
      } satisfies RunInfo;

      const spec = yield* resolve(
        yield* Calder.plan(planning, event),
        planning,
        run,
        memoryRepo({ "flake.nix": "{ }" }),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      return {
        shells: [...new Set(evaluated.flat())].toSorted(),
        steps: spec.steps.map((s) => s.name).toSorted(),
      };
    });

  const into = (base: string) =>
    ({ _tag: "PullRequest", number: 7, base, head: "topic", fork: false }) as const;

  const check = { _tag: "Check", ref: "calder/check/x", base: "main" } as const;
  const shell = (system: string) => `devShells.${system}.ci`;
  const all = ["aarch64-darwin", "aarch64-linux", "x86_64-linux"].map(shell);

  it.effect("evaluates the dev shells a push to its base needs too, and gets no step from it", () =>
    Effect.gen(function* () {
      expect(yield* planned(into("main"))).toEqual({ shells: all, steps: ["linux", "portable"] });
      expect((yield* planned(check)).shells).toEqual(all);
      // No rule for a push there.
      expect((yield* planned(into("next"))).shells).toEqual(all.slice(1));
    }),
  );

  it.effect("fails on one that doesn't evaluate, and says who needs it and why it threw", () =>
    Effect.gen(function* () {
      // 26 Dec: a tool without a macOS build passed its pull request and stopped main's run at its plan.
      const mac = yield* Effect.flip(planned(into("main"), [shell("aarch64-darwin")]));
      expect(mac.message).toContain("a push to main needs it");
      expect(mac.message).toContain("devShells.aarch64-darwin.ci");
      expect(mac.message).toContain("Package ‘strace’ is not available");

      // The pull request only spares its task another system without this one, but main can't do without it.
      const arm = yield* Effect.flip(planned(into("main"), [shell("aarch64-linux")]));
      expect(arm.message).toContain("devShells.aarch64-linux.ci");
      expect((yield* planned(into("next"), [shell("aarch64-linux")])).steps).toHaveLength(2);
    }),
  );

  it.live(
    "fails on a fault that Nix stops at, not on a download only the push's job may be able to make",
    () =>
      Effect.gen(function* () {
        const mac = shell("aarch64-darwin");
        const gone = { [mac]: "attribute 'strace2' missing" };
        const fault = yield* Effect.flip(planned(into("main"), [], gone));
        expect(fault.message).toContain("a push to main needs it");
        expect(fault.message).toContain("attribute 'strace2' missing");

        const unreachable = {
          [mac]: "unable to download 'https://private.test/x': Could not connect to server (7)",
        };

        expect((yield* planned(into("main"), [], unreachable)).steps).toEqual([
          "linux",
          "portable",
        ]);
      }),
  );

  it.live(
    "goes on when a shell of the push imports what couldn't be built, such as a download",
    () =>
      Effect.gen(function* () {
        const unbuilt = { [shell("aarch64-darwin")]: "Cannot build '/nix/store/x-src.nix.drv'." };
        expect((yield* planned(into("main"), [], unbuilt)).steps).toEqual(["linux", "portable"]);
      }),
  );

  it.live.each(["fails", "is too large"] as const)(
    "goes on without the push's shells where it needs none itself and loading the flake %s",
    (loading) =>
      Effect.gen(function* () {
        const bare = Calder.project({
          rules: [
            On.pullRequest([Task.make("bare", { offload: false, run: cmd`test` })]),
            On.push("main", [on("mac", "aarch64-darwin")]),
          ],
        });

        const without = { project: bare, loading };
        expect((yield* planned(into("main"), [], {}, without)).steps).toEqual(["bare"]);
      }),
  );

  it.effect("fails on its own as before", () =>
    Effect.gen(function* () {
      const own = yield* Effect.flip(planned(into("main"), [shell("x86_64-linux")]));
      expect(own.message).toContain("task keys include it");
      expect(own.message).not.toContain("a push to main");
    }),
  );
});

describe("a plan's keys", () => {
  const flake = Flake.make({ devShells: ["ci"] });

  /** A task and its setup of each platform, planned where each system's shell is of `version`. */
  const keys = (version: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const { spawner, evaluated } = answering(
        {
          "nix --version": { stdout: "nix (Nix) 2.34.9" },
          "nix config": { stdout: "true" },
          "nix-store --check-validity": {},
        },
        (attr) => {
          const system = attr.split(".")[1]!;
          const path = `/nix/store/${"s".repeat(32)}-shell-${system}-${version[system] ?? "1"}`;

          return { drv: `${path}.drv`, out: path, system };
        },
      );

      const on = (name: string, platform?: Step.Platform) => {
        const where = platform === undefined ? {} : { platform };

        return Task.make(name, {
          ...where,
          shell: flake.devShells.ci,
          setup: Setup.make(`install-${name}`, {
            ...where,
            shell: flake.devShells.ci,
            inputs: Files.of("flake.nix"),
            run: cmd`install`,
          }),
          run: cmd`build`,
        });
      };

      const project = Calder.project({
        rules: [
          On.push("main", [
            on("portable"),
            on("mac", "aarch64-darwin"),
            on("arm", "aarch64-linux"),
            Task.make("alone", {
              platform: "aarch64-darwin",
              shell: flake.devShells.ci,
              run: cmd`upload`,
            }),
          ]),
        ],
      });

      const run = {
        id: "app-1",
        project: "app",
        number: 1,
        revision: "b",
        branch: "main",
        trust: "trusted",
        event: Event.push("main"),
        flake: "git+file:///mirror",
        mirror: "/mirror",
        mirrors: {},
        pipelineDir: "",
        system: "x86_64-linux",
      } satisfies RunInfo;

      const spec = yield* resolve(
        yield* Calder.plan(project, run.event),
        project,
        run,
        memoryRepo({ "flake.nix": "{ }" }),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      return {
        evaluated: new Set(evaluated.flat()),
        // What a result is reused by, and what a prepared workspace is.
        of: Object.fromEntries(
          spec.steps.map((s) => [
            s.name,
            s.task === null ? s.setup!.deps : `${s.task.keyBase} ${s.task.deps}`,
          ]),
        ),
      };
    });

  /** The steps whose keys differ when `system`'s shell alone changes. */
  const changedWith = (system: string) =>
    Effect.gen(function* () {
      const before = (yield* keys({})).of;
      const after = (yield* keys({ [system]: "2" })).of;

      return Object.keys(before).filter((name) => before[name] !== after[name]);
    });

  it.effect("name the dev shell of the platform a step runs on, and of no other", () =>
    Effect.gen(function* () {
      expect(yield* changedWith("aarch64-darwin")).toEqual(["install-mac", "mac", "alone"]);
      expect(yield* changedWith("aarch64-linux")).toEqual(["install-arm", "arm"]);
      // The run's system, whose shell also keys what may run on another Linux system.
      expect(yield* changedWith("x86_64-linux")).toEqual(["install-portable", "portable"]);
    }),
  );
});

describe("a plan with builds whose footprints changed", () => {
  it.effect(
    "evaluates only dev shells and leaves the builds for the build slots of the systems they last built for",
    () =>
      Effect.gen(function* () {
        const shellDrv = {
          drv: "/nix/store/ssssssssssssssssssssssssssssssss-shell.drv",
          out: "/nix/store/ssssssssssssssssssssssssssssssss-shell",
          system: "x86_64-linux",
        };

        const { spawner, evaluated } = answering(
          {
            "nix --version": { stdout: "nix (Nix) 2.34.9" },
            "nix config": { stdout: "true" },
            "nix-store --check-validity": {},
            "nix-store --query": {},
          },
          () => shellDrv,
        );

        const flake = Flake.make({ devShells: ["ci"] });
        const qa = Task.make("qa", { shell: flake.devShells.ci, run: cmd`just qa` });
        const host = Nix.build(Flake.attr("checks.x86_64-linux.host"), { name: "host" });
        const project = Calder.project({ rules: [On.push("main", [qa, host])] });

        const run = {
          id: "app-1",
          project: "app",
          number: 1,
          revision: "b",
          branch: "main",
          trust: "trusted",
          event: Event.push("main"),
          flake: "git+file:///mirror",
          mirror: "/mirror",
          mirrors: {},
          pipelineDir: "",
          system: "x86_64-linux",
        } satisfies RunInfo;

        const records: Records = {
          footprints: [{ id: "f", revision: "a", entries: [["flake.nix", "read"]] }],
          evaluations: [
            {
              attr: "checks.x86_64-linux.host",
              footprint: "f",
              count: 1,
              digest: "of another flake.nix",
              derivation: {
                drv: "/nix/store/hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh-host.drv",
                out: "/nix/store/hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh-host",
                system: "aarch64-darwin",
              },
            },
          ],
        };

        const spec = yield* Effect.gen(function* () {
          return yield* resolve(
            yield* Calder.plan(project, run.event),
            project,
            run,
            memoryRepo({ "flake.nix": "{ }" }),
            undefined,
            { records },
          );
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        // The task may also run on aarch64-linux agents, whose dev shell evaluates with it.
        expect([...new Set(evaluated)]).toEqual([
          "devShells.x86_64-linux.ci",
          "devShells.aarch64-linux.ci",
        ]);
        expect(spec.steps.find((s) => s.name === "host")?.build).toEqual({
          attr: "checks.x86_64-linux.host",
          drv: null,
          out: null,
          system: "aarch64-darwin",
        });
        expect(spec.deferred).toEqual(["checks.x86_64-linux.host"]);
        expect(spec.steps.find((s) => s.name === "qa")?.task?.shell).toBe(
          "devShells.x86_64-linux.ci",
        );
      }),
  );
});

describe("a plan of a tree another plan evaluated", () => {
  it.effect(
    "takes the derivations that plan has and evaluates only the rest, such as a merge the dev shells of its deploys",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "calder-earlier-"));

        const hostDrv = {
          drv: join(dir, "h-host.drv"),
          out: "/nix/store/h-host",
          system: "x86_64-linux",
        };

        writeFileSync(
          hostDrv.drv,
          `Derive([("out","/nix/store/h-host","","")],[],[],"x86_64-linux","/bin/sh",[],[])`,
        );

        const shellDrv = {
          drv: "/nix/store/ssssssssssssssssssssssssssssssss-shell.drv",
          out: "/nix/store/ssssssssssssssssssssssssssssssss-shell",
          system: "x86_64-linux",
        };

        const { spawner, evaluated } = answering(
          {
            "git --git-dir": { stdout: "1761609600" },
            "nix-store --check-validity": {},
            "nix-store --query": { stdout: (argv) => argv.at(-1)! },
          },
          () => shellDrv,
        );

        const flake = Flake.make({ devShells: ["ci"] });
        const deploy = Task.make("deploy", { shell: flake.devShells.ci, run: cmd`deploy` });
        const host = Nix.build(Flake.attr("checks.x86_64-linux.host"), { name: "host" });
        const project = Calder.project({ rules: [On.push("main", [host, deploy])] });

        const run = {
          id: "app-2",
          project: "app",
          number: 2,
          revision: "b",
          branch: "main",
          trust: "trusted",
          event: Event.push("main"),
          flake: "git+file:///mirror",
          mirror: "/mirror",
          mirrors: {},
          pipelineDir: "",
          system: "x86_64-linux",
        } satisfies RunInfo;

        // The pull request's rules built the host and ran no task, so its plan has no dev shell.
        const pullRequest = {
          revision: "1".repeat(40),
          derivations: { "checks.x86_64-linux.host": hostDrv },
          app: "app",
        };

        const spec = yield* Effect.gen(function* () {
          return yield* resolve(
            yield* Calder.plan(project, run.event),
            project,
            run,
            memoryRepo({ "flake.nix": "{ }" }),
            pullRequest,
          );
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        // The task may also run on aarch64-linux agents, whose dev shell evaluates with it.
        expect([...new Set(evaluated)]).toEqual([
          "devShells.x86_64-linux.ci",
          "devShells.aarch64-linux.ci",
        ]);
        expect(spec.steps.find((s) => s.name === "host")?.build).toEqual({
          attr: "checks.x86_64-linux.host",
          ...hostDrv,
        });
        expect(spec.derivations).toEqual({
          "checks.x86_64-linux.host": hostDrv,
          "devShells.x86_64-linux.ci": shellDrv,
          "devShells.aarch64-linux.ci": shellDrv,
        });
        expect(spec.reused).toEqual({
          revision: pullRequest.revision,
          attrs: ["checks.x86_64-linux.host", appAttr],
        });
        expect(spec.app).toBe("app");
      }),
  );

  it.live(
    "of a merge takes what its pull request's last push evaluated, and evaluates the dev shell that push took from its first push's record",
    () =>
      Effect.gen(function* () {
        const hostAttr = "checks.x86_64-linux.host";
        const shellAttr = "devShells.x86_64-linux.ci";

        const hostDrv = {
          drv: "/nix/store/hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh-host.drv",
          out: "/nix/store/hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh-host",
          system: "x86_64-linux",
        };

        const recordedShell = {
          drv: "/nix/store/rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr-shell.drv",
          out: "/nix/store/rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr-shell",
          system: "x86_64-linux",
        };

        const freshShell = {
          drv: "/nix/store/ssssssssssssssssssssssssssssssss-shell.drv",
          out: "/nix/store/ssssssssssssssssssssssssssssssss-shell",
          system: "x86_64-linux",
        };

        const check = {
          ...step,
          name: "check",
          kind: "action",
          needs: [],
          detail: "check",
          action: { deploy: false, secrets: [], preview: false },
        } as const;

        const pullRequest = {
          _tag: "PullRequest",
          number: 5,
          base: "main",
          head: "feature",
          fork: false,
        } as const;

        const sql = <A>(f: (sql: SqlClient.SqlClient) => Effect.Effect<A, unknown>) =>
          Effect.flatMap(SqlClient.SqlClient, f);

        // The first push evaluated the dev shell in the pull requests' pool, which recorded it as the pull request's.
        // The second push, of the tree the merge has, took that record and evaluated the host.
        const second = yield* drive({
          steps: [check],
          event: pullRequest,
          unplanned: true,
          seed: sql(
            (
              sql,
            ) => sql`insert into evaluations (id, project, attr, footprint, count, digest, derivation, trust, run_id, created_at, provenance)
          values (1, 'app', ${shellAttr}, 1, 1, 'd', ${JSON.stringify(recordedShell)}, 'pr', 'app-0', 1, 'pr')`,
          ),
          plan: {
            app: "app",
            derivations: { [hostAttr]: hostDrv, [shellAttr]: recordedShell },
            fromRecords: { [shellAttr]: 1 },
          },
        });

        expect(second.plan.trusted).toEqual([hostAttr, appAttr]);

        const merge = yield* drive({
          steps: [check],
          unplanned: true,
          seed: sql((sql) =>
            sql`insert into runs (id, project, number, event, sha, branch, commit_title, author, commit_time, trust, status,
            created_at, trace_id, span_id, fork, tree)
          values ('app-0', 'app', 0, ${JSON.stringify(pullRequest)}, ${"1".repeat(40)}, 'feature', 't', 'h', 0, 'pr', 'passed', 0, 't', 's', 0, 'tree-1')`.pipe(
              Effect.andThen(
                sql`insert into run_plans (run_id, plan, provenance) values ('app-0', ${JSON.stringify(second.plan)}, 'pr')`,
              ),
            ),
          ),
          resume: sql((sql) => sql`update runs set tree = 'tree-1' where id = 'app-2'`),
        });

        const earlier = merge.planJob!.earlier!;
        expect(earlier).toEqual({
          revision: "1".repeat(40),
          derivations: { [hostAttr]: hostDrv },
          app: "app",
        });

        const dir = mkdtempSync(join(tmpdir(), "calder-earlier-"));
        writeFileSync(
          join(dir, "h-host.drv"),
          `Derive([("out","/nix/store/h-host","","")],[],[],"x86_64-linux","/bin/sh",[],[])`,
        );

        const { spawner, evaluated } = answering(
          {
            "git --git-dir": { stdout: "1761609600" },
            "nix-store --check-validity": {},
            "nix-store --query": { stdout: join(dir, "h-host.drv") },
          },
          () => freshShell,
        );

        const flake = Flake.make({ devShells: ["ci"] });
        const deploy = Task.make("deploy", { shell: flake.devShells.ci, run: cmd`deploy` });
        const host = Nix.build(Flake.attr(hostAttr), { name: "host" });
        const project = Calder.project({ rules: [On.push("main", [host, deploy])] });

        const run = {
          id: "app-2",
          project: "app",
          number: 2,
          revision: "b",
          branch: "main",
          trust: "trusted",
          event: Event.push("main"),
          flake: "git+file:///mirror",
          mirror: "/mirror",
          mirrors: {},
          pipelineDir: "",
          system: "x86_64-linux",
        } satisfies RunInfo;

        const spec = yield* Effect.gen(function* () {
          return yield* resolve(
            yield* Calder.plan(project, run.event),
            project,
            run,
            memoryRepo({ "flake.nix": "{ }" }),
            earlier,
          );
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        // The deploy may also run on aarch64-linux agents, whose dev shell evaluates with it.
        const spareAttr = "devShells.aarch64-linux.ci";
        expect([...new Set(evaluated)]).toEqual([shellAttr, spareAttr]);
        expect(spec.derivations).toEqual({
          [hostAttr]: hostDrv,
          [shellAttr]: freshShell,
          [spareAttr]: freshShell,
        });
        expect(spec.reused).toEqual({ revision: "1".repeat(40), attrs: [hostAttr, appAttr] });
      }),
  );

  it.effect(
    "evaluates the app's name when the controller handed it none, as to a merge whose pull request took it from another's record",
    () =>
      Effect.gen(function* () {
        const hostDrv = {
          drv: "/nix/store/hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh-host.drv",
          out: "/nix/store/hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh-host",
          system: "x86_64-linux",
        };

        const { spawner, evaluated } = answering(
          {
            "git --git-dir": { stdout: "1761609600" },
            "nix-store --check-validity": {},
            "nix-store --query": {},
            "nix eval": { stdout: "evaluated" },
          },
          () => hostDrv,
        );

        const host = Nix.build(Flake.attr("checks.x86_64-linux.host"), { name: "host" });
        const project = Calder.project({ rules: [On.push("main", [host])] });

        const run = {
          id: "app-2",
          project: "app",
          number: 2,
          revision: "b",
          branch: "main",
          trust: "trusted",
          event: Event.push("main"),
          flake: "git+file:///mirror",
          mirror: "/mirror",
          mirrors: {},
          pipelineDir: "",
          system: "x86_64-linux",
        } satisfies RunInfo;

        const pullRequest = {
          revision: "1".repeat(40),
          derivations: { "checks.x86_64-linux.host": hostDrv },
        };

        const spec = yield* Effect.gen(function* () {
          return yield* resolve(
            yield* Calder.plan(project, run.event),
            project,
            run,
            memoryRepo({ "flake.nix": "{ }" }),
            pullRequest,
          );
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        expect(evaluated).toEqual([]);
        expect(spec.app).toBe("evaluated");
        expect(spec.reused).toEqual({
          revision: pullRequest.revision,
          attrs: ["checks.x86_64-linux.host"],
        });
      }),
  );
});

describe("what a record may be trusted with", () => {
  it.effect(
    "trusts no attribute that read a store path built from the source, or whose deriver Nix doesn't know",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "calder-ifd-"));
        // `gen = derivation { src = self; … }` and `import gen`: its output's deriver names the source.
        const gen = join(dir, "gen.drv");
        writeFileSync(
          gen,
          `Derive([("out","/nix/store/gggggggggggggggggggggggggggggggg-gen","","")],[],["${src}"],"x86_64-linux","/bin/sh",[],[])`,
        );
        const plain = join(dir, "plain.drv");
        writeFileSync(
          plain,
          `Derive([("out","/nix/store/pppppppppppppppppppppppppppppppp-plain","","")],[],[],"x86_64-linux","/bin/sh",[],[])`,
        );

        const derivers: Record<string, string> = {
          "/nix/store/gggggggggggggggggggggggggggggggg-gen": gen,
          "/nix/store/pppppppppppppppppppppppppppppppp-plain": plain,
        };

        // A JSON file the evaluation wrote with builtins.toFile has no deriver but is addressed by its text.
        const json = join(dir, "inventory.json");
        writeFileSync(json, "{}");
        // A copy of the whole source under another name has the source's NAR hash.
        const copy = "/nix/store/cccccccccccccccccccccccccccccccc-src";
        // A derivation whose input is `builtins.toFile "rev" self.rev`: a text file in its closure names the commit.
        const rev = join(dir, "rev");
        writeFileSync(rev, src);
        const reads = join(dir, "reads-rev.drv");
        writeFileSync(
          reads,
          `Derive([("out","/nix/store/rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr-reads","","")],[],["${rev}"],"x86_64-linux","/bin/sh",[],[])`,
        );
        const requisites: Record<string, ReadonlyArray<string>> = { [reads]: [reads, rev] };

        const { spawner } = answering({
          "nix-store --query": {
            stdout: (argv) =>
              argv[2] === "--deriver"
                ? argv
                    .slice(3)
                    .map((p) => derivers[p] ?? "unknown-deriver")
                    .join("\n")
                : (requisites[argv.at(-1)!] ?? [argv.at(-1)!]).join("\n"),
          },
          "nix path-info": {
            stdout: JSON.stringify({
              [json]: { ca: "text:sha256:x", references: [], narHash: "sha256-json=" },
              "/nix/store/uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu-unknown": { ca: null },
              [copy]: { ca: "fixed:r:sha256:y", references: [], narHash: "sha256-source=" },
              [rev]: { ca: "text:sha256:z", references: [], narHash: "sha256-rev=" },
            }),
          },
        });

        const recorder = {
          source: src,
          url: "",
          revision: "a",
          at: files({}),
          marks: [src],
          pinned: new Set(["/nix/store/nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn-nixpkgs"]),
          context: "nix",
          nonce,
          narHash: "sha256-source=",
          read: () => Effect.succeed(new Map<string, string>()),
        };

        const candidate = (attr: string, outside: ReadonlyArray<string>) => ({
          attr,
          index: 0,
          count: 0,
          entries: [],
          derivation: null,
          outside,
        });

        const kept = yield* vetted(recorder, [
          candidate("imports-gen", ["/nix/store/gggggggggggggggggggggggggggggggg-gen"]),
          candidate("reads-unknown", ["/nix/store/uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu-unknown"]),
          candidate("reads-nixpkgs", ["/nix/store/nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn-nixpkgs"]),
          candidate("reads-plain", ["/nix/store/pppppppppppppppppppppppppppppppp-plain"]),
          candidate("reads-a-written-file", [json]),
          candidate("reads-a-copy-of-the-source", [copy]),
          {
            ...candidate("builds-from-the-commit's-rev", []),
            derivation: {
              drv: reads,
              out: "/nix/store/rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr-reads",
              system: "x86_64-linux",
            },
          },
        ]).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        expect(kept.map((c) => c.attr)).toEqual([
          "reads-nixpkgs",
          "reads-plain",
          "reads-a-written-file",
        ]);
      }),
  );

  it.effect(
    "is checked by an audit that picks what a plan would take and evaluates it through the mirror, as plans did before records",
    () =>
      Effect.gen(function* () {
        // As with `self ? submodules`, the record's evaluation (through path:) and the mirror's disagree.
        const attr = "packages.x86_64-linux.app";

        const recordedDrv = {
          drv: "/nix/store/rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr-app.drv",
          out: "/nix/store/rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr-app",
          system: "x86_64-linux",
        };

        const freshDrv = {
          drv: "/nix/store/ffffffffffffffffffffffffffffffff-app.drv",
          out: "/nix/store/ffffffffffffffffffffffffffffffff-app",
          system: "x86_64-linux",
        };

        const { spawner, evaluated } = answering(
          {
            "nix --version": { stdout: "nix (Nix) 2.34.9" },
            "nix config": { stdout: "true" },
            "nix-store --check-validity": {},
            "nix-store --query": {},
            // The app's name, which the record says is another.
            "nix eval": { stdout: '"app"' },
          },
          () => freshDrv,
        );

        const tree = { "flake.nix": "{ outputs = _: { }; }" };

        const context = yield* evaluationContext("x86_64-linux").pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const entries = [["flake.nix", "read"]] as const;

        const digest = Footprint.digest(
          files({ "flake.nix": createHash("sha256").update(tree["flake.nix"]).digest("hex") }),
          entries,
          1,
          context!,
        );

        const records = {
          footprints: [{ id: "1", revision: "a", entries: [...entries] }],
          evaluations: [
            { id: 7, attr, footprint: "1", count: 1, digest, derivation: recordedDrv },
            {
              id: 8,
              attr: appAttr,
              footprint: "1",
              count: 1,
              digest,
              derivation: null,
              app: "forged",
            },
            // It holds too, but no plan of the revision evaluates its attribute.
            {
              id: 9,
              attr: "packages.x86_64-linux.gone",
              footprint: "1",
              count: 1,
              digest,
              derivation: null,
            },
          ],
        };

        const run = {
          id: "app-1",
          project: "app",
          number: 1,
          revision: "b",
          branch: "main",
          trust: "trusted",
          event: Event.push("main"),
          flake: "git+file:///mirror",
          mirror: "/mirror",
          mirrors: {},
          pipelineDir: "",
          system: "x86_64-linux",
        } satisfies RunInfo;

        const project = Calder.project({
          rules: [On.push("main", [Nix.build(Flake.attr(attr), { name: "app", prefer: "tower" })])],
        });

        const spawning = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner);
        const planned = yield* Calder.plan(project, run.event);

        // A plan takes the records, and says which.
        const taken = yield* resolve(planned, project, run, memoryRepo(tree), undefined, {
          records,
        }).pipe(spawning);

        expect(taken.derivations?.[attr]).toEqual(recordedDrv);
        expect(taken.steps.find((s) => s.name === "app")?.build?.prefer).toBe("tower");
        expect(taken.fromRecords).toEqual({ [attr]: 7, [appAttr]: 8 });
        expect(evaluated).toEqual([]);
        // The audit's plan picks the same records, and evaluates nothing.
        const picked = yield* heldRecords(planned, run, memoryRepo(tree), records).pipe(spawning);
        const held = picked?.records;
        expect(held?.evaluations.map((e) => e.id)).toEqual([7, 8]);
        expect(held?.footprints.map((f) => f.id)).toEqual(["1"]);
        // With the settings they were picked under, which an evaluator agent's must match.
        expect(picked?.settings).toMatchObject({ nix: "nix (Nix) 2.34.9" });
        expect(evaluated).toEqual([]);

        // Its evaluation evaluates them afresh and reports both.
        const checked = yield* audit(run, memoryRepo(tree), held!, () => Effect.void).pipe(
          spawning,
        );

        expect(evaluated).toEqual([attr]);
        expect(checked.mismatches).toMatchObject([
          { attr, recorded: recordedDrv, evaluated: freshDrv, record: 7 },
          { attr: appAttr, record: 8 },
        ]);
        expect(checked.unchecked).toEqual([]);
      }),
  );

  it.effect("picks the records for the audit under the Nix settings it reports, read once", () =>
    Effect.gen(function* () {
      const attr = "packages.x86_64-linux.app";
      const tree = { "flake.nix": "{ outputs = _: { }; }" };
      const entries = [["flake.nix", "read"]] as const;

      const answers = (version: () => string) =>
        answering({
          "nix --version": { stdout: version },
          "nix config": { stdout: "true" },
          "nix-store --check-validity": {},
          "nix-store --query": {},
        }).spawner;

      const context = yield* evaluationContext("x86_64-linux").pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          answers(() => "nix (Nix) 2.34.9"),
        ),
      );

      const records = {
        footprints: [{ id: "1", revision: "a", entries: [...entries] }],
        evaluations: [
          {
            id: 7,
            attr,
            footprint: "1",
            count: 1,
            digest: Footprint.digest(
              files({ "flake.nix": createHash("sha256").update(tree["flake.nix"]).digest("hex") }),
              entries,
              1,
              context!,
            ),
            derivation: null,
          },
        ],
      };

      const run = {
        id: "app-1",
        project: "app",
        number: 1,
        revision: "b",
        branch: "main",
        trust: "trusted",
        event: Event.push("main"),
        flake: "git+file:///mirror",
        mirror: "/mirror",
        mirrors: {},
        pipelineDir: "",
        system: "x86_64-linux",
      } satisfies RunInfo;

      const project = Calder.project({
        rules: [On.push("main", [Nix.build(Flake.attr(attr), { name: "app" })])],
      });

      // Nix switches right after the picker's first read.
      let reads = 0;

      const picked = yield* heldRecords(
        yield* Calder.plan(project, run.event),
        run,
        memoryRepo(tree),
        records,
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          answers(() => (reads++ === 0 ? "nix (Nix) 2.34.9" : "nix (Nix) 2.35.0")),
        ),
      );

      expect(picked?.records.evaluations.map((e) => e.id)).toEqual([7]);
      expect(picked?.settings.nix).toBe("nix (Nix) 2.34.9");
    }),
  );

  it.effect(
    "says which record gave the app's name, so the controller knows whose record named what a merge deploys",
    () =>
      Effect.gen(function* () {
        const attr = "packages.x86_64-linux.app";

        const drv = {
          drv: "/nix/store/rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr-app.drv",
          out: "/nix/store/rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr-app",
          system: "x86_64-linux",
        };

        const { spawner, evaluated } = answering(
          {
            "nix --version": { stdout: "nix (Nix) 2.34.9" },
            "nix config": { stdout: "true" },
            "nix-store --check-validity": {},
            "nix-store --query": {},
          },
          () => drv,
        );

        const tree = { "flake.nix": "{ outputs = _: { }; }" };

        const context = yield* evaluationContext("x86_64-linux").pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const entries = [["flake.nix", "read"]] as const;

        const digest = Footprint.digest(
          files({ "flake.nix": createHash("sha256").update(tree["flake.nix"]).digest("hex") }),
          entries,
          1,
          context!,
        );

        // The build's record is a trusted run's, the app's another pull request's: only the controller can tell them apart.
        const records = {
          footprints: [{ id: "1", revision: "a", entries: [...entries] }],
          evaluations: [
            { id: 7, attr, footprint: "1", count: 1, digest, derivation: drv },
            {
              id: 8,
              attr: "lib.project.project",
              footprint: "1",
              count: 1,
              digest,
              derivation: null,
              app: "forged",
            },
          ],
        };

        const run = {
          id: "app-1",
          project: "app",
          number: 1,
          revision: "b",
          branch: "main",
          trust: "trusted",
          event: Event.push("main"),
          flake: "git+file:///mirror",
          mirror: "/mirror",
          mirrors: {},
          pipelineDir: "",
          system: "x86_64-linux",
        } satisfies RunInfo;

        const project = Calder.project({
          rules: [On.push("main", [Nix.build(Flake.attr(attr), { name: "app" })])],
        });

        const planned = yield* Effect.gen(function* () {
          return yield* resolve(
            yield* Calder.plan(project, run.event),
            project,
            run,
            memoryRepo(tree),
            undefined,
            { records },
          );
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        expect(evaluated).toEqual([]);
        expect(planned.app).toBe("forged");
        expect(planned.fromRecords).toEqual({ [attr]: 7, "lib.project.project": 8 });
      }),
  );
});
