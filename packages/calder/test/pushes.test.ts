import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { drive } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

/** Says that the push rules of `.calder/` tree `tree` name `branches`. */
const pushes = (branches: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`insert into pipeline_pushes (project, tree, branches) values ('app', 'tree', ${JSON.stringify(branches)})`;
  });

describe("a push to a branch other than the default", () => {
  it.live("isn't planned when the pipeline's push rules don't name it", () =>
    Effect.gen(function* () {
      const { status, jobs } = yield* drive({
        steps: [],
        event: { _tag: "Push", branch: "fix/lane-tab-new-window" },
        unplanned: true,
        seed: pushes(["main", "release/*"]),
      });

      expect(status).toBe("missing");
      expect(jobs).toEqual([]);
    }),
  );

  it.live(
    "whose pipeline no plan has seen reads the rules without a plan slot, and isn't planned when they don't name it",
    () =>
      Effect.gen(function* () {
        // No plan slot at all: a push that waited for one would never end.
        const { status, jobs } = yield* drive({
          steps: [],
          event: { _tag: "Push", branch: "fix/lane-tab-new-window" },
          plan: { pushes: ["main", "release/*"] },
          unplanned: true,
          planSlots: 0,
        });

        expect(status).toBe("missing");
        expect(jobs).toEqual(["rules"]);
      }),
  );

  it.live("is planned when they name it, or when the rules read for an unseen pipeline do", () =>
    Effect.gen(function* () {
      const named = yield* drive({
        steps: [],
        event: { _tag: "Push", branch: "release/1" },
        unplanned: true,
        seed: pushes(["main", "release/*"]),
      });

      expect(named.jobs).toEqual(["plan"]);

      let recorded: unknown = undefined;

      const unknown = yield* drive({
        steps: [],
        event: { _tag: "Push", branch: "release/1" },
        plan: { pushes: ["release/*"] },
        unplanned: true,
        meanwhile: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          const rows = yield* sql<{
            branches: string;
          }>`select branches from pipeline_pushes where project = 'app' and tree = 'tree'`.pipe(
            Effect.repeat({
              until: (rows) => rows.length > 0,
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeout("5 seconds"),
            Effect.orDie,
          );

          recorded = JSON.parse(rows[0]!.branches);
        }),
      });

      expect(unknown.jobs).toEqual(["rules", "plan"]);
      expect(recorded).toEqual(["release/*"]);
    }),
  );
});

describe("a closed pull request", () => {
  const event = { _tag: "PullRequestClosed", number: 5, base: "main", head: "feature" } as const;

  /** What an earlier plan of the pipeline said about rules for closed pull requests. */
  const closes = (closes: number | null) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`insert into pipeline_pushes (project, tree, branches, closes) values ('app', 'tree', '["main"]', ${closes})`;
    });

  it.live("isn't planned when no rule of the pipeline is for it", () =>
    Effect.gen(function* () {
      const run = yield* drive({
        steps: [],
        event,
        unplanned: true,
        planSlots: 0,
        seed: closes(0),
      });

      expect(run.status).toBe("missing");
      expect(run.jobs).toEqual([]);
    }),
  );

  it.live("reads the rules without a plan slot when no plan said, as one from before did", () =>
    Effect.gen(function* () {
      const plan = { pushes: ["main"], closes: false };
      let kept: number | null | undefined;

      const run = yield* drive({
        steps: [],
        event,
        plan,
        unplanned: true,
        planSlots: 0,
        seed: closes(null),
        // For the next closed pull request of the same pipeline.
        meanwhile: Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          const rows = yield* sql<{
            closes: number | null;
          }>`select closes from pipeline_pushes where project = 'app' and tree = 'tree'`.pipe(
            Effect.repeat({
              until: (rows) => typeof rows[0]?.closes === "number",
              schedule: Schedule.spaced("10 millis"),
            }),
            Effect.timeout("5 seconds"),
            Effect.orDie,
          );

          kept = rows[0]?.closes;
        }),
      });

      expect(kept).toBe(0);

      expect(run.status).toBe("missing");
      expect(run.jobs).toEqual(["rules"]);
    }),
  );

  it.live(
    "keeps what a plan said of its rule when an older worker plans next, which doesn't say",
    () =>
      Effect.gen(function* () {
        let kept: number | null | undefined;

        yield* drive({
          steps: [],
          event,
          plan: { pushes: ["release/*"] },
          unplanned: true,
          seed: closes(1),
          meanwhile: Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;

            const rows = yield* sql<{
              branches: string;
              closes: number | null;
            }>`select branches, closes from pipeline_pushes where project = 'app' and tree = 'tree'`.pipe(
              Effect.repeat({
                until: (rows) => rows[0]?.branches === '["release/*"]',
                schedule: Schedule.spaced("10 millis"),
              }),
              Effect.timeout("5 seconds"),
              Effect.orDie,
            );

            kept = rows[0]?.closes;
          }),
        });

        expect(kept).toBe(1);
      }),
  );

  it.live("is planned when a rule is for it, or when an older worker doesn't say", () =>
    Effect.gen(function* () {
      const named = yield* drive({ steps: [], event, unplanned: true, seed: closes(1) });
      expect(named.jobs).toEqual(["plan"]);

      const older = yield* drive({ steps: [], event, plan: { pushes: ["main"] }, unplanned: true });
      expect(older.jobs).toEqual(["rules", "plan"]);
    }),
  );
});
