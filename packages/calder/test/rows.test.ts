import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { counts, inChunks, mergeHead } from "#/controller/Rows.ts";
import { insertRun, insertStep, layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

describe("inChunks", () => {
  it.live("writes every row once, in order, a thousand at a time", () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 2500 }, (_, i) => i);
      const written: Array<ReadonlyArray<number>> = [];
      yield* inChunks(rows, (chunk) => Effect.sync(() => written.push(chunk)));
      expect(written.map((chunk) => chunk.length)).toEqual([1000, 1000, 500]);
      expect(written.flat()).toEqual(rows);
    }),
  );
});

describe("a run's counts", () => {
  it.live("count a task whose each matched no file apart from those that reused a result", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun("app-1", { at: 1 });
      yield* insertStep("app-1", "lint", { status: "passed" });
      yield* insertStep("app-1", "test", { status: "reused" });
      yield* insertStep("app-1", "test-ui", { status: "reused" });
      yield* sql`update steps set files_total = ${3} where name = 'test'`;
      yield* sql`update steps set files_total = ${0} where name = 'test-ui'`;
      expect((yield* counts(["app-1"])).get("app-1")).toEqual({
        passed: 1,
        reused: 1,
        "no-files": 1,
      });
    }).pipe(Effect.provide(sqlite)),
  );
});

describe("the run a project's merge queue waits for", () => {
  it.live(
    "is the first request's own while no train or update runs and nothing else holds it",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const request = (pr: number, requested: number) =>
          insertRun(`app-${pr}`, { at: 10 - pr }).pipe(
            Effect.andThen(sql`update runs set status = 'running', pr = ${pr},
            event = ${JSON.stringify({ _tag: "PullRequest", number: pr, base: "main", head: `b${pr}` })} where id = ${`app-${pr}`}`),
            Effect.andThen(sql`insert into merges (project, pr, base, status, requested_at)
            values ('app', ${pr}, 'main', 'waiting', ${requested})`),
          );

        // Asked first, though its run is the newest.
        yield* request(1, 1);
        yield* request(2, 2);
        yield* request(3, 3);
        expect(yield* mergeHead("app")).toBe("app-1");
        // Its last run failed, or a failed train set it aside, so the next request goes before it.
        yield* sql`update merges set message = 'its run app-0 failed' where pr = 1`;
        expect(yield* mergeHead("app")).toBe("app-2");
        yield* sql`update merges set aside = 'sha' where pr = 2`;
        expect(yield* mergeHead("app")).toBe("app-3");
        // Pushed to while its older run goes on, and then no longer into the branch it was requested for.
        yield* insertRun("app-4", { at: 19 });
        yield* sql`update runs set status = 'running', pr = 3, sha = 'pushed',
        event = (select event from runs where id = 'app-3') where id = 'app-4'`;
        expect(yield* mergeHead("app")).toBe("app-4");
        // The older one is of no use either once the newer ended.
        yield* sql`update runs set status = 'passed' where id = 'app-4'`;
        expect(yield* mergeHead("app")).toBeNull();
        yield* sql`update runs set status = 'running' where id = 'app-4'`;
        // A train goes before the request, whenever that was asked for.
        yield* insertRun("app-9", { at: 20 });
        yield* sql`update runs set status = 'running', branch = 'calder/check/train-main',
        event = '{"_tag":"Check","ref":"calder/check/train-main","base":"main"}' where id = 'app-9'`;
        expect(yield* mergeHead("app")).toBe("app-9");
        yield* sql`update runs set status = 'passed' where id = 'app-9'`;
        expect(yield* mergeHead("app")).toBe("app-4");
        yield* sql`update runs set event = json_set(event, '$.base', 'dev') where pr = 3`;
        expect(yield* mergeHead("app")).toBeNull();
      }).pipe(Effect.provide(sqlite)),
  );

  it.live("is a train's or an updated pull request's, the oldest that hasn't ended", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const run = (
        id: string,
        at: number,
        event: object,
        branch: string | null,
        pr: number | null,
      ) =>
        insertRun(id, { at }).pipe(
          Effect.andThen(sql`update runs set status = 'running', branch = ${branch}, pr = ${pr},
            event = ${JSON.stringify(event)} where id = ${id}`),
        );

      const pull = (number: number) => ({ _tag: "PullRequest", number, base: "main", head: "x" });
      yield* run("app-1", 1, pull(7), "x", 7);
      yield* sql`insert into merges (project, pr, base, status, requested_at) values ('app', 7, 'main', 'waiting', 1)`;
      expect(yield* mergeHead("app")).toBe("app-1");
      yield* sql`update merges set status = 'updating' where pr = 7`;
      expect(yield* mergeHead("app")).toBe("app-1");
      // An updated one goes before a request asked for earlier, unless a failed train set it aside.
      yield* run("app-0", 0, pull(6), "y", 6);
      yield* sql`insert into merges (project, pr, base, status, requested_at) values ('app', 6, 'main', 'waiting', 0)`;
      expect(yield* mergeHead("app")).toBe("app-1");
      yield* sql`update merges set aside = 'sha' where pr = 7`;
      expect(yield* mergeHead("app")).toBe("app-0");
      yield* sql`update merges set aside = null where pr = 7`;
      yield* sql`update runs set status = 'passed' where id = 'app-0'`;
      const ref = "calder/check/train-live";
      yield* run("app-2", 2, { _tag: "Check", ref, base: "live" }, ref, null);
      expect(yield* mergeHead("app")).toBe("app-1");
      yield* sql`update runs set status = 'passed' where id = 'app-1'`;
      expect(yield* mergeHead("app")).toBe("app-2");
      expect(yield* mergeHead("other")).toBeNull();
      // Run again as it is, the queue waits for the newer run.
      yield* run("app-3", 3, { _tag: "Check", ref, base: "live" }, ref, null);
      yield* sql`update runs set sha = 'same' where id in ('app-2', 'app-3')`;
      expect(yield* mergeHead("app")).toBe("app-3");
      // Anybody may name a branch like a train's.
      yield* sql`update runs set status = 'passed' where id in ('app-2', 'app-3')`;
      yield* run("app-4", 4, { ...pull(8), head: ref }, ref, 8);
      expect(yield* mergeHead("app")).toBeNull();
    }).pipe(Effect.provide(sqlite)),
  );
});
