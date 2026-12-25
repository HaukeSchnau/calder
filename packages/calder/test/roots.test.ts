import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { vi } from "vite-plus/test";
import { prune } from "#/controller/Db.ts";
import * as Outputs from "#/controller/Outputs.ts";
import * as Rows from "#/controller/Rows.ts";
import { insertRun, insertStep, layer } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

// None of these paths is in the store, so the sweep only removes roots and never runs nix-store.
const noProcesses = ChildProcessSpawner.make(() =>
  Effect.die(new Error("no processes in this test")),
);

const path = (name: string) => `/nix/store/${"0".repeat(32)}-${name}`;

const day = 86_400_000;

/** What `Outputs.sweep` at `now` leaves of the roots of `names`. */
const kept = (
  names: ReadonlyArray<string>,
  now: number,
  /** Branches that were deleted. */
  deleted: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const stateDir = mkdtempSync(join(tmpdir(), "calder-roots-"));
    mkdirSync(join(stateDir, "gcroots"));

    for (const name of names)
      symlinkSync(path(name), join(stateDir, "gcroots", basename(path(name))));
    const branches = ["main", "old-main", "topic"].filter((branch) => !deleted.includes(branch));
    yield* Outputs.sweep(stateDir, () => Effect.succeed(new Set(branches)), now).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noProcesses),
    );

    return names.filter((name) =>
      readdirSync(join(stateDir, "gcroots")).includes(basename(path(name))),
    );
  });

describe("outputs with a limit", () => {
  /**
   * A run that ended on day `at` and whose steps passed with the output each names, with their results. Its last
   * `keep` in days, if given, is what its pipeline says of all of them.
   */
  const ran = (
    id: string,
    at: number,
    outputs: Record<string, string>,
    options: {
      readonly keep?: number | undefined;
      readonly pr?: number;
      readonly fork?: boolean;
      readonly status?: string;
      readonly step?: string;
      readonly branch?: string;
      readonly check?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const branch = options.branch ?? "main";

      yield* insertRun(id, {
        at: at * day,
        branch,
        status: options.status ?? "passed",
        event: JSON.stringify(
          options.check === true
            ? { _tag: "Check", ref: branch, base: "main" }
            : options.pr === undefined
              ? { _tag: "Push", branch }
              : { _tag: "PullRequest", number: options.pr, base: "main", head: branch },
        ),
      });
      yield* sql`update runs set fork = ${options.fork === true ? 1 : 0} where id = ${id}`;
      const run = (yield* Rows.loadRun(id))!;

      for (const [step, name] of Object.entries(outputs)) {
        const json = JSON.stringify({ release: path(name) });
        yield* insertStep(id, step, { status: options.step ?? "passed" });
        yield* sql`update steps set outputs = ${json} where run_id = ${id} and name = ${step}`;

        if (options.step === undefined)
          yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, status)
            values (${`${step}-${name}`}, ${id}, ${step}, 'trusted', 'null', ${json}, ${at * day}, 'passed')`;

        // As a step that passed says it (Runs `settle`).
        if ("keep" in options && options.step === undefined)
          yield* Outputs.kept(
            run,
            Rows.provenanceOf(run, "main"),
            step,
            { release: path(name) },
            options.keep === undefined ? undefined : options.keep * day,
          );
      }
    });

  it.live("go once it passed, those from before it too, but never a branch's newest", () =>
    Effect.gen(function* () {
      yield* ran("p-1", 1, { app: "old" });
      yield* ran("p-2", 2, { app: "reused" });
      yield* ran("p-3", 50, { app: "recent" });
      yield* ran("p-4", 51, { app: "reused", other: "unlimited" });
      const names = ["old", "reused", "recent", "unlimited"];
      expect(yield* kept(names, 100 * day)).toEqual(names);
      yield* ran("p-5", 60, { app: "newest" }, { keep: 7 });
      expect(yield* kept(names, 55 * day)).toEqual(["reused", "recent", "unlimited"]);
      expect(yield* kept(["reused", "newest"], 61 * day)).toEqual(["newest"]);
      expect(yield* kept([...names, "newest"], 1000 * day)).toEqual(["unlimited", "newest"]);
      // Its pipeline says nothing of it any more.
      yield* ran("p-6", 70, { app: "after" }, { keep: undefined });
      expect(yield* kept([...names, "newest"], 1000 * day)).toEqual([...names, "newest"]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("of a pull request, also a fork's from its own main, are its own alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ran("p-1", 1, { app: "old" });
      yield* ran("p-2", 2, { app: "newest" });
      yield* ran("p-3", 3, { app: "other pull request" }, { pr: 3 });

      for (const [n, fork] of [
        [7, false],
        [8, true],
      ] as const)
        yield* ran(`p-${n}`, n, { app: `own-${n}` }, { keep: 0, pr: n, fork });
      const others = ["old", "newest", "other pull request"];
      expect(yield* kept([...others, "own-7", "own-8"], 100 * day)).toEqual(others);
      // Nothing is left of what it limited once its runs are pruned.
      yield* sql`delete from steps where run_id = 'p-7'`;
      yield* sql`delete from results where run_id = 'p-7'`;
      yield* kept(others, 100 * day);
      expect(yield* sql`select pr from output_limits`).toEqual([{ pr: 8 }]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("of other branches follow the default branch's, and each keeps its newest", () =>
    Effect.gen(function* () {
      // Such as those from when another branch was the default.
      yield* ran("p-1", 1, { app: "before" }, { branch: "old-main" });
      yield* ran("p-2", 2, { app: "last" }, { branch: "old-main" });
      yield* ran("p-3", 3, { app: "checked" }, { check: true });
      yield* ran("p-4", 4, { app: "newest" }, { keep: 7 });
      // Neither says anything for the project.
      yield* ran("p-5", 5, { app: "branch" }, { keep: 0, branch: "topic" });
      yield* ran("p-6", 6, { app: "check" }, { keep: 0, check: true });
      const names = ["before", "last", "checked", "newest", "branch", "check"];
      expect(yield* kept(names, 9 * day)).toEqual(names.slice(1));
      expect(yield* kept(names, 100 * day)).toEqual(["last", "newest", "branch"]);
      // One that no longer exists keeps none.
      expect(yield* kept(names, 100 * day, ["old-main", "topic"])).toEqual(["newest"]);
    }).pipe(Effect.provide(layer)),
  );

  /** A step of `id` that takes the output `name` of an earlier run, so it has no result of its own. */
  const reuses = (id: string, name: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`update steps set status = 'reused', reused_from = 'x' where run_id = ${id}`;
      yield* sql`delete from results where run_id = ${id} and key = ${`app-${name}`}`;
    });

  it.live.each([
    { made: "a merge train", by: { check: true }, keep: 7 },
    { made: "an older run", by: {}, keep: 7 },
    { made: "a pull request that keeps none", by: { pr: 7, keep: 0 }, keep: undefined },
  ])("stay as main's newest once its run is pruned, though $made made them", ({ by, keep }) =>
    Effect.gen(function* () {
      yield* ran("p-1", 1, { app: "taken" }, by);
      yield* ran("p-2", 2, { app: "between" }, { keep });
      yield* ran("p-3", 3, { app: "taken" }, { keep });
      yield* reuses("p-3", "taken");
      // Main is quiet while pull requests go on.
      yield* ran("p-4", 90, { other: "other" }, { pr: 9 });
      yield* prune(30, 95 * day);
      expect(yield* Rows.loadSteps("p-3")).toEqual([]);
      expect(yield* kept(["taken"], 95 * day)).toEqual(["taken"]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("hold for other branches also once main's own runs are pruned", () =>
    Effect.gen(function* () {
      yield* ran("p-1", 1, { app: "taken" }, { pr: 7 });
      yield* ran("p-2", 2, { app: "taken" }, { keep: 7 });
      yield* reuses("p-2", "taken");
      yield* ran("p-3", 90, { other: "other" }, { pr: 9 });
      yield* prune(30, 95 * day);
      yield* kept([], 95 * day);
      yield* ran("p-4", 100, { app: "older" }, { branch: "topic" });
      yield* ran("p-5", 101, { app: "newer" }, { branch: "topic" });
      expect(yield* kept(["older", "newer"], 200 * day)).toEqual(["newer"]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("stay on a branch that nobody could ask for, or that came after its forge answered", () =>
    Effect.gen(function* () {
      const tomorrow = Date.now() / day + 1;
      yield* ran("p-1", 1, { app: "main" }, { keep: 0 });
      yield* ran("p-2", 2, { app: "gone" }, { branch: "gone" });
      yield* ran("p-3", tomorrow, { app: "new" }, { branch: "new", keep: undefined });
      const stateDir = mkdtempSync(join(tmpdir(), "calder-roots-"));
      mkdirSync(join(stateDir, "gcroots"));
      const names = ["main", "gone", "new"];

      for (const name of names)
        symlinkSync(path(name), join(stateDir, "gcroots", basename(path(name))));

      const left = (branches: ReadonlySet<string> | null) =>
        Effect.gen(function* () {
          const asked: Array<string> = [];

          yield* Outputs.sweep(
            stateDir,
            (project) =>
              // A step that settles meanwhile needn't wait for the forge.
              Outputs.rooting.withPermits(1)(Effect.sync(() => (asked.push(project), branches))),
            (tomorrow + 100) * day,
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noProcesses));
          expect(asked).toEqual(["p"]);

          return names.filter((name) =>
            readdirSync(join(stateDir, "gcroots")).includes(basename(path(name))),
          );
        });

      expect(yield* left(null)).toEqual(names);
      expect(yield* left(new Set())).toEqual(names);
      expect(yield* left(new Set(["main"]))).toEqual(["main", "new"]);
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`select branch from newest_outputs order by branch`).toEqual([
        { branch: "main" },
        { branch: "new" },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("count for a sweep as long as it looks, since the prune waits for it", () =>
    Effect.gen(function* () {
      yield* ran("p-1", 1, { app: "old" });
      yield* ran("p-2", 90, { app: "new" });

      const pruning = yield* Outputs.rooting.withPermits(1000)(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(prune(30, 95 * day));
          yield* Effect.sleep("100 millis");
          expect(yield* Rows.loadSteps("p-1")).toHaveLength(1);

          return fiber;
        }),
      );

      yield* Fiber.join(pruning);
      expect(yield* Rows.loadSteps("p-1")).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("follow what the newest run said, also after an older one runs again", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ran("p-1", 1, { app: "old" });
      yield* ran("p-3", 3, { app: "newest" }, { keep: undefined });
      yield* ran("p-2", 2, { app: "again" }, { keep: 0 });
      expect(yield* kept(["old", "newest", "again"], 100 * day)).toEqual([
        "old",
        "newest",
        "again",
      ]);
      expect(yield* sql`select outputs from newest_outputs`).toEqual([
        { outputs: JSON.stringify({ release: path("newest") }) },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("stay while another step names the same path, until both let go", () =>
    Effect.gen(function* () {
      yield* ran("p-1", 1, { app: "same", site: "same" }, { keep: 7 });
      yield* ran("p-2", 20, { app: "app" }, { keep: 7 });
      expect(yield* kept(["same"], 30 * day)).toEqual(["same"]);
      yield* ran("p-3", 21, { site: "site" }, { keep: 7 });
      expect(yield* kept(["same", "app", "site"], 30 * day)).toEqual(["app", "site"]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("stay for `<project>-latest` after a week of pull requests and failed runs", () =>
    Effect.gen(function* () {
      const latest = Outputs.latestRun("p", "main", "app", "release");
      yield* ran("p-1", 1, { app: "passed" }, { keep: 7 });
      yield* ran("p-2", 2, { app: "run failed" }, { keep: 7, status: "failed" });
      yield* ran("p-3", 3, { app: "log" }, { keep: 7, status: "failed", step: "failed" });

      for (const n of [10, 11, 12]) yield* ran(`p-${n}`, n, { app: `pr-${n}` }, { keep: 7, pr: n });
      expect(yield* latest).toBe("p-1");
      // The newest that passed is the failed run's, and a step that failed kept only a log.
      expect(yield* kept(["passed", "run failed", "log", "pr-10", "pr-12"], 100 * day)).toEqual([
        "passed",
        "run failed",
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("stay while a step that goes on took them for one of its shards", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ran("p-1", 1, { app: "shard" });
      yield* ran("p-2", 2, { app: "newest" }, { keep: 7 });
      // Its sources are those of p-1 again, and its other shard still runs.
      yield* insertRun("p-3", { at: 30 * day, status: "running" });
      yield* insertStep("p-3", "app", { status: "running" });
      yield* sql`update runs set finished_at = null where id = 'p-3'`;
      yield* sql`insert into shards (run_id, step, shard, key, status, reused_from) values ('p-3', 'app', 1, 'k', 'reused', 'p-1')`;
      expect(yield* kept(["shard"], 100 * day)).toEqual(["shard"]);
      // Superseded, but its deploy goes on.
      yield* sql`update runs set status = 'cancelled' where id = 'p-3'`;
      expect(yield* kept(["shard"], 100 * day)).toEqual(["shard"]);
      yield* sql`update runs set finished_at = ${31 * day} where id = 'p-3'`;
      expect(yield* kept(["shard"], 100 * day)).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.live("stay while their run goes on", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ran("p-1", 1, { app: "deploying" }, { keep: 0, pr: 1 });
      yield* sql`update runs set status = 'running', finished_at = null where id = 'p-1'`;
      expect(yield* kept(["deploying"], 100 * day)).toEqual(["deploying"]);
    }).pipe(Effect.provide(layer)),
  );
});

describe("output roots", () => {
  it.live("drops the roots of outputs that neither a kept step nor a passed result names", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun("p-1", { at: 1 });
      yield* insertStep("p-1", "e2e");
      yield* sql`update steps set outputs = ${JSON.stringify({ screenshots: path("screenshots") })} where run_id = 'p-1'`;

      const result = (key: string, outputs: Record<string, string>, status: string) =>
        sql`insert into results (key, run_id, step, trust, value, outputs, created_at, status)
          values (${key}, 'p-1', 'build', 'trusted', 'null', ${JSON.stringify(outputs)}, 1, ${status})`;

      yield* result("reusable", { dist: path("dist") }, "passed");
      yield* result("failed", { log: path("log") }, "failed");

      const stateDir = mkdtempSync(join(tmpdir(), "calder-roots-"));
      mkdirSync(join(stateDir, "gcroots"));

      for (const name of ["screenshots", "dist", "log", "pruned"])
        symlinkSync(path(name), join(stateDir, "gcroots", basename(path(name))));

      yield* Outputs.sweep(stateDir, () => Effect.succeed(null)).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noProcesses),
      );
      expect(readdirSync(join(stateDir, "gcroots")).toSorted()).toEqual([
        basename(path("dist")),
        basename(path("screenshots")),
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.live(
    "roots a build output this store holds in its run's directory, and leaves one it doesn't hold alone",
    () =>
      Effect.gen(function* () {
        const stateDir = mkdtempSync(join(tmpdir(), "calder-roots-"));
        const ran: Array<ReadonlyArray<string>> = [];

        const recording = ChildProcessSpawner.make((command) =>
          Effect.sync(() =>
            ran.push([
              (command as { command: string }).command,
              ...(command as { args: ReadonlyArray<string> }).args,
            ]),
          ).pipe(Effect.andThen(Effect.die(new Error("recorded")))),
        );

        // A path outside /nix/store has no hash, and a store path that isn't on disk isn't held here.
        yield* Outputs.rootBuilt(
          stateDir,
          "t3code-801",
          mkdtempSync(join(tmpdir(), "calder-held-")),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recording));
        yield* Outputs.rootBuilt(stateDir, "t3code-801", path("release")).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recording),
        );
        expect(ran).toEqual([]);

        // The runtime running this test lives in the store, so this store holds it.
        const held = realpathSync(process.execPath).split("/").slice(0, 4).join("/");
        yield* Effect.exit(
          Outputs.rootBuilt(stateDir, "t3code-801", held).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recording),
          ),
        );
        expect(ran).toEqual([
          [
            "nix-store",
            "--option",
            "substitute",
            "false",
            "--add-root",
            join(stateDir, "derivations", "t3code-801", basename(held)),
            "--realise",
            held,
          ],
        ]);
      }),
  );
});
