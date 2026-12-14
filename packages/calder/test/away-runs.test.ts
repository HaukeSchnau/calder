import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Rows from "#/controller/Rows.ts";
import { insertRun, insertStep, layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const left = Date.parse("2026-12-11T21:30:00Z");

/** mbp's agent left at `left`; every other host's agent is there. */
const awaySince = (host: string) =>
  Effect.succeed(host === "mbp" ? { since: left, left: true } : null);

describe("a run that only waits for deploys of hosts whose agents are away", () => {
  it.effect("names those deploys, and nothing while it waits for anything else", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // fleet-2371 on 11 Dec: every step passed but the deploy of mbp, which was away for hours.
      yield* insertRun("fleet-2371", { at: left, status: "running" });
      yield* insertStep("fleet-2371", "mbp-system");
      yield* insertStep("fleet-2371", "deploy-m1", { deploys: "m1" });
      yield* insertStep("fleet-2371", "deploy-mbp", { status: "queued", deploys: "mbp" });
      // A check after the deploy waits for it.
      yield* insertStep("fleet-2371", "smoke", { status: "pending" });

      const run = { id: "fleet-2371", status: "running" };

      expect(yield* Rows.awayOnly(run, awaySince)).toEqual([
        { step: "deploy-mbp", host: "mbp", since: left, left: true },
      ]);

      // A deploy whose agent is there, or any other step that runs, is something else it waits for.
      yield* insertStep("fleet-2371", "deploy-tower", { status: "queued", deploys: "tower" });
      expect(yield* Rows.awayOnly(run, awaySince)).toBeNull();
      yield* sql`update steps set status = 'passed' where name = 'deploy-tower'`;
      yield* insertStep("fleet-2371", "lint", { status: "running" });
      expect(yield* Rows.awayOnly(run, awaySince)).toBeNull();

      // A run that ended waits for nothing.
      expect(yield* Rows.awayOnly({ id: "fleet-2371", status: "cancelled" }, awaySince)).toBeNull();
    }).pipe(Effect.provide(sqlite)),
  );
});
