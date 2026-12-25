import { describe, expect, it } from "@effect/vitest";
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type * as Os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { onTestFinished, vi } from "vite-plus/test";
import { Calder, CurrentRun, Step } from "@calder-ci/core";
import type { Job as JobSpec, RunInfo } from "#/Protocol.ts";
import { Job } from "#/worker/Client.ts";
import * as Footprint from "#/worker/Footprint.ts";
import {
  derivations,
  fromRecords,
  inPlace,
  type Memory,
  recorder,
  remoteOnly,
  Reported,
  withOwnNix,
} from "#/worker/Resolve.ts";
import * as Steps from "#/worker/Steps.ts";
import { memoryRepo } from "./memory-repo.ts";

vi.mock("node:os", async (original) => ({
  ...(await original<typeof Os>()),
  availableParallelism: () => 4,
}));

const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), "calder-fetcher-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

  return dir;
};

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

const nix = spawnSync("nix", ["--version"]).status === 0;

const records = process.platform === "linux" && nix && spawnSync("strace", ["-V"]).status === 0;

/** A budget every attribute outgrows, so each gets an evaluator of its own. */
const oneEach: Memory = { budget: 0, resident: () => 1, every: "1 hour" };

/** `files` committed to a new repository, as a run of that commit and the revision a recorder reads. */
const committed = (files: Record<string, string>) => {
  const dir = temporary();

  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }

  const git = (...args: Array<string>) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();

  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "flake");

  const run = {
    flake: `git+file://${dir}?rev=${git("rev-parse", "HEAD")}`,
    system: "x86_64-linux",
  } as RunInfo;

  return { run, repo: memoryRepo(files) };
};

const attr = (name: string, src: string) =>
  `checks.x86_64-linux.${name} = derivation { name = "${name}"; system = "x86_64-linux"; builder = "/bin/sh"; src = ${src}; };`;

/** Evaluates `a` and `b` of the commit's flake, recorded, each in an evaluator of its own. */
const evaluated = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const { run, repo } = committed(files);
    const recording = yield* recorder(run, repo);
    expect(recording).toBeDefined();
    const said: Array<string> = [];

    const result = yield* derivations(
      run,
      ["checks.x86_64-linux.a", "checks.x86_64-linux.b"],
      null,
      (text) => Effect.sync(() => said.push(text)),
      oneEach,
      { recorder: recording },
    );

    expect(said.some((line) => line.includes(" with 2 evaluators"))).toBe(true);

    return result;
  }).pipe(withOwnNix, Effect.provide(processes));

/** A run of `files`' commit that reads it from a bare mirror, as the controller's are. */
const mirrored = (files: Record<string, string>) => {
  const { run, repo } = committed(files);
  const [, origin, revision] = /^git\+file:\/\/(.*)\?rev=(.*)$/.exec(run.flake)!;
  const mirror = join(temporary(), "app.git");
  execFileSync("git", ["clone", "-q", "--bare", origin!, mirror]);

  return { run: { ...run, flake: `git+file://${mirror}?rev=${revision}` }, repo, revision };
};

/** Nix read a commit without leaving a clone of its repository in the job's cache. */
const readInPlace = () => {
  expect(readdirSync(process.env.NIX_CACHE_HOME!)).toContain("fetcher-cache-v4.sqlite");
  expect(existsSync(join(process.env.NIX_CACHE_HOME!, "gitv3"))).toBe(false);
};

describe("the controller's bare mirror", () => {
  it.live.skipIf(!records)("is read in place by a recorder, without a clone", () =>
    Effect.gen(function* () {
      const { run, repo, revision } = mirrored({ "flake.nix": "{ outputs = _: { }; }\n" });
      const recording = yield* recorder(run, repo);

      expect(recording).toMatchObject({ revision });
      expect(recording!.url).toContain("revCount=1");
      readInPlace();
    }).pipe(withOwnNix, Effect.provide(processes)),
  );

  it.live.skipIf(!nix)("is read in place for the description an action asks for", () =>
    Effect.gen(function* () {
      const { run } = mirrored({
        "flake.nix": `{ outputs = _: { lib.project = { project = "app"; }; }; }\n`,
      });

      const promote = Step.make("action", "promote", {
        _tag: "Action",
        needs: {},
        after: [],
        grants: {},
        *body() {
          return yield* (yield* CurrentRun).descriptor;
        },
      });

      const job = {
        run: { ...run, trust: "pr", event: { _tag: "Push", branch: "main" } },
        inputs: {},
      } as unknown as Extract<JobSpec, { _tag: "Step" }>;

      const result = yield* Steps.action(job, Calder.project({ rules: [] }), promote).pipe(
        Effect.provideService(Job, { log: () => Effect.void } as unknown as Job["Service"]),
      );

      expect(result).toMatchObject({ _tag: "Passed", value: { project: "app" } });
      readInPlace();
    }).pipe(withOwnNix, Effect.provide(processes)),
  );

  it.effect("leaves its user's own Git configuration in place, and opens another user's", () =>
    Effect.gen(function* () {
      const { run } = mirrored({ "flake.nix": "{ outputs = _: { }; }\n" });
      expect((yield* inPlace(run.flake)).env).toEqual({});

      const getuid = vi.spyOn(process, "getuid").mockReturnValue(statSync("/").uid + 54_321);
      onTestFinished(() => getuid.mockRestore());
      const { env } = yield* inPlace(run.flake);

      expect(readFileSync(join(env.XDG_CONFIG_HOME!, "git", "config"), "utf8")).toContain(
        "directory = *",
      );
      expect(env.NIX_CONFIG_HOME).toBeDefined();
    }).pipe(Effect.scoped),
  );
});

describe("a recorded evaluation's evaluators", () => {
  it.live.skipIf(!records)(
    "isolate reads across concurrent reports and keep the other shards when one attribute fails",
    () =>
      Effect.gen(function* () {
        const names = ["a", "b", "c", "d"];
        const attrs = names.map((name) => `checks.x86_64-linux.${name}`);

        const files = {
          "flake.nix": `{ outputs = _: { ${names.map((name) => attr(name, `builtins.readFile ./${name}.txt`)).join("\n")} }; }\n`,
          ...Object.fromEntries(names.map((name) => [`${name}.txt`, name])),
        };

        const { run, repo } = committed(files);
        const recording = yield* recorder(run, repo);
        expect(recording).toBeDefined();
        const changed = Footprint.tree(yield* memoryRepo({ ...files, "a.txt": "changed" }).entries);

        const evaluate = (budget: number, some: ReadonlyArray<string>) =>
          derivations(run, some, null, undefined, { ...oneEach, budget }, { recorder: recording });

        const serial = yield* evaluate(4 * 2 ** 30, attrs);
        expect(serial.recorded!.evaluations).toHaveLength(4);
        expect(serial.recorded!.footprints).toHaveLength(1);
        expect(fromRecords(serial.recorded!, attrs, changed, recording!.context).size).toBe(0);

        const reports: Array<string> = [];
        const all = yield* Deferred.make<void>();
        const missing = "checks.x86_64-linux.missing";

        const parallel = yield* evaluate(16 * 2 ** 30, [...attrs, missing]).pipe(
          Effect.provideService(Reported, (name, value) =>
            Effect.gen(function* () {
              expect(value).toEqual(serial.derivations.get(name));
              reports.push(name);

              // No shard may finish its first report until all four have arrived.
              if (reports.length === 4) yield* Deferred.succeed(all, undefined);
              yield* Deferred.await(all);
            }),
          ),
        );

        expect(reports.toSorted()).toEqual(attrs);
        expect(parallel.derivations).toEqual(serial.derivations);
        expect([...parallel.errors.keys()]).toEqual([missing]);
        expect(parallel.recorded!.footprints).toHaveLength(4);
        const hits = fromRecords(parallel.recorded!, attrs, changed, recording!.context);
        expect([...hits.keys()].toSorted()).toEqual(attrs.slice(1));
      }).pipe(withOwnNix, Effect.provide(processes)),
    120_000,
  );

  it.live.skipIf(!records)(
    "each record the source's files they read, though an earlier one put them in the store",
    () =>
      Effect.gen(function* () {
        const result = yield* evaluated({
          "flake.nix": `{ outputs = _: { ${attr("a", "./sub")} ${attr("b", "./sub")} }; }\n`,
          "sub/file": "hello\n",
        });

        const { footprints, evaluations } = result.recorded!;
        expect(evaluations.map((e) => e.attr).toSorted()).toEqual([
          "checks.x86_64-linux.a",
          "checks.x86_64-linux.b",
        ]);

        // With the fetcher cache the first evaluator left, Nix took the hash of sub it cached and the second
        // read none of sub's files: b's footprint lacked sub/file, and a change to it would have reused b.
        for (const evaluation of evaluations) {
          const { entries } = footprints.find((f) => f.id === evaluation.footprint)!;
          expect(entries.slice(0, evaluation.count)).toContainEqual(["sub/file", "read"]);
        }
      }),
    60_000,
  );

  it.live.skipIf(!records)(
    "download a tarball once for all of them",
    () =>
      Effect.gen(function* () {
        // A tarball of one file, served over HTTP, counting its downloads.
        const tree = temporary();
        mkdirSync(join(tree, "t"));
        writeFileSync(join(tree, "t", "file"), "hello\n");
        execFileSync("tar", ["-czf", join(tree, "t.tar.gz"), "-C", tree, "t"]);
        const tarball = readFileSync(join(tree, "t.tar.gz"));

        const narHash = execFileSync("nix", ["hash", "path", join(tree, "t")], {
          encoding: "utf8",
        });

        let downloads = 0;

        const server = yield* Effect.acquireRelease(
          Effect.callback<ReturnType<typeof createServer>>((resume) => {
            const s = createServer((_, response) => {
              downloads++;
              response.end(tarball);
            });

            s.once("error", (error) => resume(Effect.die(error)));
            s.listen(0, "127.0.0.1", () => resume(Effect.succeed(s)));
          }),
          (s) => Effect.sync(() => s.close()),
        );

        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/t.tar.gz`;
        const fetched = `(builtins.fetchTree { type = "tarball"; url = "${url}"; narHash = "${narHash.trim()}"; })`;

        const result = yield* evaluated({
          "flake.nix": `{ outputs = _: { ${attr("a", fetched)} ${attr("b", fetched)} }; }\n`,
        });

        expect(result.derivations.get("checks.x86_64-linux.b")?.drv).toMatch(/-b\.drv$/);
        expect(downloads).toBe(1);
      }).pipe(Effect.scoped),
    60_000,
  );
});

describe("a fetcher cache between evaluators", () => {
  const cache = (rows: ReadonlyArray<readonly [string, Record<string, string>]>) => {
    const dir = temporary();
    const db = new DatabaseSync(join(dir, "fetcher-cache-v4.sqlite"));
    db.exec(
      "create table Cache (domain text not null, key text not null, value text not null, timestamp integer not null, primary key (domain, key))",
    );
    const insert = db.prepare("insert into Cache values (?, ?, '{}', 0)");

    for (const [domain, key] of rows) insert.run(domain, JSON.stringify(key));
    db.close();
    mkdirSync(join(dir, "tarball-cache-v2"));
    mkdirSync(join(dir, "gitv3"));
    writeFileSync(join(dir, "eval-cache-v6"), "");

    return dir;
  };

  const left = (dir: string) => {
    const db = new DatabaseSync(join(dir, "fetcher-cache-v4.sqlite"));
    const rows = db.prepare("select domain, key from Cache order by domain, key").all();
    db.close();

    return rows.map((row) => [row["domain"], JSON.parse(String(row["key"]))]);
  };

  it("keeps only what Nix downloaded over HTTP(S), and the Git repository it unpacks tarballs into", () => {
    const github = { url: "https://api.github.com/repos/NixOS/nixpkgs/tarball/abc" };
    const tarball = { url: "http://127.0.0.1:1/t.tar.gz" };
    const rev = { rev: "abc" };

    const dir = cache([
      ["tarball", github],
      ["file", tarball],
      ["gitRevToTreeHash", rev],
      ["gitRevToLastModified", rev],
      ["treeHashToNarHash", { treeHash: "def" }],
      // The source's files by their path, a tarball and a file in the store, and a local repository.
      ["sourcePathToHash", { fingerprint: "path:sha256-source", method: "nar", path: "/sub" }],
      ["tarball", { url: "file:///nix/store/0000000000000000000000000000000-source/t.tar.gz" }],
      ["file", { url: "file:///nix/store/0000000000000000000000000000000-source/f" }],
      ["gitLastModified", { rev: "abc" }],
      ["file", { path: "unknown" }],
    ]);

    remoteOnly(dir);

    expect(left(dir)).toEqual([
      ["file", tarball],
      ["gitRevToLastModified", rev],
      ["gitRevToTreeHash", rev],
      ["tarball", github],
      ["treeHashToNarHash", { treeHash: "def" }],
    ]);
    expect(readdirSync(dir).toSorted()).toEqual(["fetcher-cache-v4.sqlite", "tarball-cache-v2"]);
  });

  it("empties a cache it can't read", () => {
    const dir = cache([]);
    writeFileSync(join(dir, "fetcher-cache-v4.sqlite"), "not a database");
    remoteOnly(dir);
    expect(existsSync(dir)).toBe(false);
  });
});
