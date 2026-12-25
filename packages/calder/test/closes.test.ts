import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schedule from "effect/Schedule";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as SqlClient from "effect/sql/SqlClient";
import { createHmac } from "node:crypto";
import { vi } from "vite-plus/test";
import * as Catchup from "#/controller/Catchup.ts";
import { Closes, layer as closes } from "#/controller/Closes.ts";
import { NoBranch } from "#/controller/Forge.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Webhook from "#/controller/gitea/Webhook.ts";
import * as Intake from "#/controller/Intake.ts";
import { type RunInput, Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { unused } from "./drive.ts";
import { insertRun, layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const project: Project = {
  name: "app",
  repo: "o/app",
  defaultBranch: "main",
  targets: null,
  secrets: {},
};

/** A pull request as Gitea has it: open, or closed at `closedAt`. */
interface Pull {
  readonly number: number;
  /** `main` unless it is stacked on another branch. */
  readonly base?: string;
  readonly head: string;
  closedAt: number | null;
}

/** A run of pull request `number` that ended `status`. */
const ran = (id: string, number: number, status = "passed") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const event = { _tag: "PullRequest", number, base: "main", head: `pr-${number}`, fork: false };
    yield* insertRun(id, { at: 1, status, trust: "pr", event: JSON.stringify(event) });
    yield* sql`update runs set pr = ${number} where id = ${id}`;
  });

/** A closed run of pull request `number` that started `at`. */
const closedRun = (id: string, number: number, at: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const event = { _tag: "PullRequestClosed", number, base: "main", head: `pr-${number}` };
    yield* insertRun(id, { at, status: "running", event: JSON.stringify(event) });
    yield* sql`update runs set pr = ${number} where id = ${id}`;
  });

/**
 * Gitea with `pulls`, which answers for a branch's head with `head`, and the runs Calder started and
 * cancelled. A started run leaves no row, as a closed run that matches no rule doesn't.
 */
const world = (
  pulls: ReadonlyArray<Pull>,
  head: (branch: string) => Effect.Effect<string> = () => Effect.succeed("main-sha"),
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const started: Array<RunInput> = [];
    const cancelled: Array<string> = [];

    const layer = Intake.layer.pipe(
      Layer.provideMerge(closes),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(SqlClient.SqlClient)(sql),
          config(),
          Layer.succeed(Projects)({
            get: () => project,
            all: () => [project],
            byRepo: () => Effect.succeed(project),
            moved: unused,
          }),
          Layer.succeed(Mirror)({
            path: () => "/mirror",
            fetch: () => Effect.void,
            hasPipeline: () => Effect.succeed(true),
            mergeBase: unused,
            branches: () => Effect.succeed(null),
            ref: unused,
            join: unused,
            pipelineTree: unused,
            commit: unused,
            between: unused,
            contains: unused,
            pipelineDir: unused,
            flake: () => "",
            byUrl: () => ({}),
            train: unused,
            merge: unused,
            conflicts: unused,
            trainOf: unused,
            push: unused,
          }),
          Layer.succeed(Runs)({
            create: (input) =>
              Effect.sync(() => void started.push(input)).pipe(Effect.as({} as never)),
            ensure: () => Effect.succeed({} as never),
            cancel: (runId) => Effect.sync(() => void cancelled.push(runId)),
            rerun: unused,
            audit: unused,
            local: (_claim, effect) => effect,
          }),
          forge.gitea({
            head: (_repo, branch) => head(branch),
            openPulls: () =>
              Effect.succeed(
                pulls
                  .filter((p) => p.closedAt === null)
                  .map((p) => ({
                    number: p.number,
                    base: "main",
                    head: p.head,
                    sha: `sha-${p.number}`,
                    fork: false,
                    offered: true,
                    draft: false,
                  })),
              ),
            closedPulls: (_repo, since) =>
              Effect.succeed(
                pulls
                  .flatMap((p) =>
                    p.closedAt === null || p.closedAt < since
                      ? []
                      : [
                          {
                            number: p.number,
                            base: p.base ?? "main",
                            head: p.head,
                            closedAt: p.closedAt,
                          },
                        ],
                  )
                  .toSorted((a, b) => b.closedAt - a.closedAt),
              ),
            status: unused,
            comment: unused,
            repos: unused,
            hasFile: unused,
            repo: () => Effect.succeed({ repo: "o/app", defaultBranch: "main" }),
            pull: unused,
            mergePull: unused,
          }),
        ),
      ),
    );

    const closed = () =>
      started.map((r) =>
        r.event._tag === "PullRequestClosed"
          ? `#${r.event.number} ${r.event.head}@${r.sha}`
          : r.event._tag,
      );

    return { started, cancelled, closed, layer };
  });

/** Gitea's webhook of `pull`'s closing, signed with the test config's empty secret. */
const webhook = (pull: Pull) => {
  const body = JSON.stringify({
    action: "closed",
    number: pull.number,
    repository: { full_name: project.repo, default_branch: "main" },
    pull_request: {
      closed_at: new Date(pull.closedAt!).toISOString(),
      head: { ref: pull.head, sha: `sha-${pull.number}` },
      base: { ref: "main" },
    },
  });

  return Webhook.handle(
    HttpServerRequest.fromWeb(
      new Request("http://calder.test/hooks/gitea", {
        method: "POST",
        headers: {
          "x-gitea-event": "pull_request",
          "x-gitea-signature": createHmac("sha256", "").update(body).digest("hex"),
        },
        body,
      }),
    ),
  );
};

/** Gitea's `closed_at` has whole seconds. */
const secondsAgo = (seconds: number) => Math.floor(Date.now() / 1000 - seconds) * 1000;

describe("a closed pull request", () => {
  it.live(
    "whose webhook never came gets its closed run from the catch-up, once, also when the webhook comes late",
    () =>
      Effect.gen(function* () {
        // Studienbuch #121: Calder's merge queue merged it while a host switch restarted the controller.
        const merged = secondsAgo(60);

        const { closed, layer } = yield* world([
          { number: 121, head: "m1/icons-stickers", closedAt: merged },
        ]);

        yield* ran("app-1", 121);
        yield* Effect.gen(function* () {
          const sweep = yield* Catchup.make;
          yield* sweep;
          expect(closed()).toEqual(["#121 m1/icons-stickers@main-sha"]);
          yield* sweep;
          yield* (yield* Closes).close(project, {
            number: 121,
            base: "main",
            head: "m1/icons-stickers",
            closedAt: merged,
          });
        }).pipe(Effect.provide(layer));
        expect(closed()).toEqual(["#121 m1/icons-stickers@main-sha"]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.live(
    "whose webhook came gets no second closed run from the catch-up, but one for its closing after a reopen",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const pull: Pull = { number: 122, head: "m1/homework", closedAt: secondsAgo(60) };
        const { closed, cancelled, started, layer } = yield* world([pull]);
        yield* ran("app-1", 122, "running");
        yield* Effect.gen(function* () {
          const sweep = yield* Catchup.make;
          yield* webhook(pull);
          // The webhook starts the run in the background.
          yield* Effect.sync(() => started.length).pipe(
            Effect.repeat({ until: (n) => n > 0, schedule: Schedule.spaced("10 millis") }),
            Effect.timeout("5 seconds"),
          );
          expect(cancelled).toEqual(["app-1"]);
          expect(yield* sql`select settled from pull_closes where pr = 122`).toEqual([
            { settled: pull.closedAt },
          ]);
          yield* sweep;
          expect(closed()).toEqual(["#122 m1/homework@main-sha"]);
          pull.closedAt = secondsAgo(1);
          yield* sweep;
        }).pipe(Effect.provide(layer));
        expect(closed()).toEqual(["#122 m1/homework@main-sha", "#122 m1/homework@main-sha"]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.live("gets one closed run when its webhook comes while the catch-up handles it", () =>
    Effect.gen(function* () {
      const merged = secondsAgo(60);

      // Gitea answering slowly keeps both inside their closing at once.
      const { closed, layer } = yield* world(
        [{ number: 121, head: "m1/icons-stickers", closedAt: merged }],
        () => Effect.delay(Effect.succeed("main-sha"), "50 millis"),
      );

      yield* ran("app-1", 121);
      yield* Effect.gen(function* () {
        const closes = yield* Closes;
        yield* Effect.all(
          [
            closes.close(project, {
              number: 121,
              base: "main",
              head: "m1/icons-stickers",
              closedAt: merged,
            }),
            closes.catchUp(project),
          ],
          { concurrency: 2, discard: true },
        );
      }).pipe(Effect.provide(layer));
      expect(closed()).toEqual(["#121 m1/icons-stickers@main-sha"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live(
    "gets no second closed run from the catch-up when the controller stopped after starting its first",
    () =>
      Effect.gen(function* () {
        const merged = secondsAgo(60);

        const { closed, layer } = yield* world([
          { number: 121, head: "m1/icons-stickers", closedAt: merged },
        ]);

        yield* ran("app-1", 121);
        yield* closedRun("app-2", 121, merged + 500);
        yield* Effect.gen(function* () {
          yield* yield* Catchup.make;
        }).pipe(Effect.provide(layer));
        expect(closed()).toEqual([]);
      }).pipe(Effect.provide(sqlite)),
  );

  it.live("whose base branch is gone runs nothing, says so once and is settled", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const closedAt = secondsAgo(60);
      const logged: Array<string> = [];

      const { closed, cancelled, layer } = yield* world(
        [{ number: 12, base: "live/base", head: "stacked", closedAt }],
        (branch) =>
          branch === "main"
            ? Effect.succeed("main-sha")
            : Effect.die(NoBranch.make({ message: `o/app has no branch ${branch}` })),
      );

      yield* ran("app-1", 12, "running");
      yield* Effect.gen(function* () {
        const sweep = yield* Catchup.make;
        yield* sweep;
        yield* sweep;
      }).pipe(
        Effect.provide(layer),
        Effect.provide(
          Logger.layer([
            Logger.make((log) => void logged.push(`${log.logLevel} ${String(log.message)}`)),
          ]),
        ),
      );
      expect(closed()).toEqual([]);
      expect(cancelled).toEqual(["app-1"]);
      expect(yield* sql`select pr, settled from pull_closes`).toEqual([
        { pr: 12, settled: closedAt },
      ]);
      expect(logged.filter((line) => line.includes("#12"))).toEqual([
        expect.stringMatching(/^Info no webhook brought the closing of #12/),
        "Info closing #12 of app: its base live/base is gone, ignored",
      ]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live("stays unsettled while the forge can't be asked, and runs once it answers", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let down = true;

      const { closed, cancelled, layer } = yield* world(
        [{ number: 12, base: "live/base", head: "stacked", closedAt: secondsAgo(60) }],
        (branch) =>
          branch !== "main" && down
            ? Effect.die(new Error("the knot didn't answer"))
            : Effect.succeed(`${branch}-sha`),
      );

      yield* ran("app-1", 12, "running");
      yield* Effect.gen(function* () {
        const sweep = yield* Catchup.make;
        yield* sweep;
        expect(cancelled).toEqual(["app-1"]);
        expect(yield* sql`select * from pull_closes`).toEqual([]);
        down = false;
        yield* sweep;
      }).pipe(Effect.provide(layer));
      expect(closed()).toEqual(["#12 stacked@live/base-sha"]);
    }).pipe(Effect.provide(sqlite)),
  );

  it.live("that never ran gets no closed run from the catch-up, but one from its webhook", () =>
    Effect.gen(function* () {
      const closing = { number: 7, base: "main", head: "never-ran", closedAt: secondsAgo(60) };

      const { closed, layer } = yield* world([
        { number: 7, head: "never-ran", closedAt: closing.closedAt },
      ]);

      yield* Effect.gen(function* () {
        yield* yield* Catchup.make;
        expect(closed()).toEqual([]);
        yield* (yield* Closes).close(project, closing);
      }).pipe(Effect.provide(layer));
      expect(closed()).toEqual(["#7 never-ran@main-sha"]);
    }).pipe(Effect.provide(sqlite)),
  );
});
