import { Lexicons, type LexiconDoc } from "@atproto/lexicon";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import type { Repo } from "#/controller/Forge.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Spindle from "#/controller/tangled/Spindle.ts";
import { Watch } from "#/controller/tangled/Watch.ts";
import { config } from "./config.ts";
import * as knots from "./knot.ts";
// Tangled's own, at tangled-core 8f5b760e, the commit the fleet runs. Copy them again when that moves.
import lexicons from "./lexicons.json" with { type: "json" };
import { insertRun, insertStep, layer as database } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const { satori, main, round, tangled } = knots;
const validator = new Lexicons(lexicons as unknown as Array<LexiconDoc>);
const hidden = "did:plc:hiddenhiddenhiddenhidden";
const unknown = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

const project = (name: string, repo: Repo): Project => ({
  name,
  repo,
  defaultBranch: "main",
  targets: null,
  secrets: {},
});

/** The public listener over a journal in which Calder has Satori, a private repository and one of Gitea's. */
const open = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rung: Array<string> = [];

  for (const [name, repo] of [
    ["satori", "schnau/Satori"],
    ["satori", satori],
    ["hidden", hidden],
    ["gitea", "schnau/gitea"],
  ])
    yield* sql`insert into project_repos (project, repo, since) values (${name}, ${repo}, ${repo === satori ? 100 : 0})`;

  const { handler, dispose } = HttpRouter.toWebHandler(
    Spindle.routes.pipe(
      Layer.provide([
        config({ tangled, publicUrl: "https://calder.test/app/" }),
        Layer.succeed(SqlClient.SqlClient)(sql),
        Layer.succeed(Projects)({
          all: () => [
            project("satori", satori),
            project("hidden", hidden),
            project("gitea", "schnau/gitea"),
          ],
        } as unknown as Projects["Service"]),
        Layer.succeed(Watch)({
          ring: Effect.sync(() => void rung.push("ring")),
          isPublic: (repo) => repo === satori,
        }),
      ]),
    ),
    { disableLogger: true },
  );

  yield* Effect.addFinalizer(() => Effect.promise(dispose));

  const ask = (path: string, init?: RequestInit) =>
    Effect.promise(async () => {
      const response = await handler(new Request(`https://calder.test${path}`, init));
      const text = await response.text();

      return { status: response.status, headers: response.headers, text };
    });

  /** The answer of an XRPC query, which its lexicon has to allow. */
  const xrpc = (method: string, params: Readonly<Record<string, string | ReadonlyArray<string>>>) =>
    Effect.gen(function* () {
      const search = new URLSearchParams(
        Object.entries(params).flatMap(([key, value]) =>
          [value].flat().map((v): [string, string] => [key, v]),
        ),
      );

      const { status, text } = yield* ask(`/xrpc/${method}?${search}`);
      const body = JSON.parse(text) as unknown;

      if (status === 200) validator.assertValidXrpcOutput(method, body);
      else {
        const { errors } = validator.getDefOrThrow(method, ["query"]) as {
          errors: Array<{ name: string }>;
        };

        expect(errors.map((e) => e.name)).toContain((body as { error: string }).error);
      }

      return { status, body };
    });

  const list = (params: Readonly<Record<string, string | ReadonlyArray<string>>> = {}) =>
    Effect.map(
      xrpc("org.tangled.ci.queryPipelines", { repo: satori, ...params }),
      ({ body }) =>
        body as { readonly total: number; readonly pipelines: ReadonlyArray<Spindle.Pipeline> },
    );

  return { ask, xrpc, list, rung };
});

const pullRequest = (head = "topic") =>
  JSON.stringify({ _tag: "PullRequest", number: 2, base: "main", head });

const statuses = (pipeline: Spindle.Pipeline | undefined) =>
  pipeline?.workflows.map((w) => `${w.id} ${w.status}`);

describe("a run as Tangled's check", () => {
  it.effect("is valid in its lexicon, for a push and for a pull request, in every status", () =>
    Effect.gen(function* () {
      const { list, xrpc } = yield* open;
      yield* insertRun("satori-1", { at: 100, sha: main, status: "failed", error: "on srv-2" });
      yield* insertStep("satori-1", "check", { started: 110, finished: 120 });
      yield* insertStep("satori-1", "test", { status: "failed", error: "secret of srv-2" });
      yield* insertStep("satori-1", "deploy", { status: "blocked" });
      yield* insertRun("satori-2", { at: 200, sha: round, event: pullRequest() });

      const { total, pipelines } = yield* list();
      expect(total).toBe(2);
      expect(pipelines.map((p) => p.id)).toEqual(["satori-2", "satori-1"]);
      expect(pipelines[0]).toMatchObject({
        repo: satori,
        commit: round,
        createdAt: "1970-01-01T00:00:00.200Z",
        trigger: {
          $type: "org.tangled.event.pullRequest",
          pull: `at://${satori}/org.tangled.track.ticket/2`,
          sourceBranch: "topic",
          targetBranch: "main",
        },
      });
      expect(pipelines[1]?.trigger).toMatchObject({ ref: "refs/heads/main", newSha: main });
      // `blocked` would ask for an approval nobody can give.
      expect(statuses(pipelines[1])).toEqual([
        "calder failed",
        "test failed",
        "deploy cancelled",
        "check success",
      ]);

      for (const status of ["queued", "planning", "running", "passed", "errored", "cancelled"]) {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`update runs set status = ${status}, started_at = null, finished_at = null where id = 'satori-1'`;

        const { body } = yield* xrpc("org.tangled.ci.getPipeline", {
          repo: satori,
          pipeline: "satori-1",
        });

        expect(body).toMatchObject({ id: "satori-1" });
      }
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("says of a failure only where Calder's log is", () =>
    Effect.gen(function* () {
      const { ask } = yield* open;
      yield* insertRun("satori-1", { at: 100, sha: main, status: "errored", error: "srv-2 died" });
      yield* insertStep("satori-1", "test", {
        status: "failed",
        error: "http://srv-2:18100 said no",
      });

      for (const path of [
        `queryPipelines?repo=${satori}`,
        `getPipeline?repo=${satori}&pipeline=satori-1`,
      ]) {
        const { text, headers } = yield* ask(`/xrpc/org.tangled.ci.${path}`);
        expect(text).toContain("https://calder.test/app/#/run/satori-1");
        expect(text).not.toContain("srv-2");
        expect(headers.get("access-control-allow-origin")).toBe("*");
      }
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "holds at most 50 workflows, the run and failed steps first, each under its own id",
    () =>
      Effect.gen(function* () {
        const { list } = yield* open;
        yield* insertRun("satori-1", { at: 100, sha: main, status: "failed" });

        for (let n = 0; n < 60; n++) yield* insertStep("satori-1", `step-${n}`);
        const long = "x".repeat(128);
        yield* insertStep("satori-1", `${long}-passed`);
        yield* insertStep("satori-1", `${long}-failed`, { status: "failed" });
        yield* insertStep("satori-1", "calder", { status: "running" });

        const [pipeline] = (yield* list()).pipelines;
        expect(pipeline?.workflows).toHaveLength(50);
        expect(statuses(pipeline)?.slice(0, 2)).toEqual(["calder failed", `${long} failed`]);
        expect(new Set(pipeline?.workflows.map((w) => w.id)).size).toBe(50);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("which runs Tangled gets", () => {
  it.effect("a commit's newest push or pull request before any commit's older one", () =>
    Effect.gen(function* () {
      const { list } = yield* open;
      yield* insertRun("satori-1", { at: 100, sha: round });
      yield* insertRun("satori-2", { at: 200, sha: main });
      yield* insertRun("satori-3", { at: 300, sha: main });
      // Newer on the same commit, and none of its checks.
      yield* insertRun("satori-4", {
        at: 400,
        sha: main,
        event: '{"_tag":"Schedule","cron":"0 3 * * *"}',
      });
      yield* insertRun("satori-5", {
        at: 500,
        sha: main,
        event: '{"_tag":"PullRequestClosed","number":2,"base":"main","head":"topic"}',
      });

      const asked = yield* list({ commits: [main, round], limit: "2" });
      expect(asked.pipelines.map((p) => p.id)).toEqual(["satori-3", "satori-1"]);
      expect(asked.total).toBe(3);
      expect((yield* list({ commits: ["c".repeat(40)] })).pipelines).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("those of the triggers it asks for", () =>
    Effect.gen(function* () {
      const { list } = yield* open;
      yield* insertRun("satori-1", { at: 100, sha: main });
      yield* insertRun("satori-2", { at: 200, sha: round, event: pullRequest("refs/pull/2/head") });

      const ids = (nsid: string) =>
        Effect.map(list({ triggers: nsid }), ({ pipelines }) => pipelines.map((p) => p.id));

      expect(yield* ids("org.tangled.event.push")).toEqual(["satori-1"]);
      expect(yield* ids("org.tangled.event.pullRequest")).toEqual(["satori-2"]);
      expect(yield* ids("org.tangled.ci.trigger.manual")).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("none from before the project had this repository, by any query", () =>
    Effect.gen(function* () {
      const { list, xrpc } = yield* open;
      yield* insertRun("satori-1", { at: 99, sha: main });
      expect(yield* list()).toEqual({ pipelines: [], total: 0 });
      expect((yield* list({ commits: main })).pipelines).toEqual([]);

      const { status } = yield* xrpc("org.tangled.ci.getPipeline", {
        repo: satori,
        pipeline: "satori-1",
      });

      expect(status).toBe(404);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("what a stranger learns", () => {
  it.effect("is the same of a private repository, one of Gitea's and one that doesn't exist", () =>
    Effect.gen(function* () {
      const { ask } = yield* open;
      yield* insertRun("hidden-1", { at: 100, sha: main });
      yield* insertRun("gitea-1", { at: 100, sha: main });

      const answers = yield* Effect.forEach(
        [hidden, "schnau/gitea", "gitea", unknown, ""].flatMap((repo) => [
          `queryPipelines?repo=${repo}`,
          `queryPipelines?repo=${repo}&commits=${main}`,
          `queryPipelines?repo=${repo}&limit=nonsense`,
          `getPipeline?repo=${repo}&pipeline=hidden-1`,
        ]),
        (query) => ask(`/xrpc/org.tangled.ci.${query}`),
      );

      expect(new Set(answers.map(({ status, text }) => `${status} ${text}`))).toEqual(
        new Set([`404 {"error":"RepoNotFound","message":"Calder has no runs of this repository"}`]),
      );
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("is nothing of another project's run through a public repository", () =>
    Effect.gen(function* () {
      const { xrpc } = yield* open;
      yield* insertRun("hidden-1", { at: 100, sha: main });
      yield* insertRun("satori-1", { at: 100, sha: round });

      const get = (pipeline: string) =>
        xrpc("org.tangled.ci.getPipeline", { repo: satori, pipeline });

      expect((yield* get("satori-1")).status).toBe(200);
      expect(yield* get("hidden-1")).toEqual(yield* get("nothing-1"));
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("ends at the listed methods", () =>
    Effect.gen(function* () {
      const { ask } = yield* open;

      for (const [method, path] of [
        ["GET", "/"],
        ["GET", "/health"],
        ["GET", "/rpc"],
        ["POST", "/hooks/gitea"],
        ["GET", "/xrpc/org.tangled.event.notifyEvent"],
        ["POST", "/xrpc/org.tangled.ci.queryPipelines"],
        ["POST", "/xrpc/org.tangled.ci.retryPipeline"],
        ["GET", "/xrpc/org.tangled.ci.subscribePipelineLogs"],
      ] as const)
        expect((yield* ask(path, { method })).status, `${method} ${path}`).toBe(404);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("a request that asks for too much", () => {
  it.effect.each([
    { limit: "0" },
    { limit: "251" },
    { limit: "all" },
    { commits: "main" },
    { commits: Array.from({ length: 251 }, (_, n) => n.toString(16).padStart(40, "0")) },
  ])("is refused: %o", (params) =>
    Effect.gen(function* () {
      const { xrpc } = yield* open;

      const { status, body } = yield* xrpc("org.tangled.ci.queryPipelines", {
        repo: satori,
        ...params,
      });

      expect(status).toBe(400);
      expect(body).toMatchObject({ error: "InvalidRequest" });
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("lists the steps of the newest 50 pipelines only, and says how every run went", () =>
    Effect.gen(function* () {
      const { list } = yield* open;

      for (let n = 1; n <= 60; n++) {
        yield* insertRun(`satori-${n}`, { at: 100 + n, sha: main });
        yield* insertStep(`satori-${n}`, "test");
      }

      const { pipelines } = yield* list({ limit: "250" });
      expect(pipelines).toHaveLength(60);
      expect(statuses(pipelines[49])).toEqual(["calder success", "test success"]);
      expect(statuses(pipelines[50])).toEqual(["calder success"]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.live("is turned away while 32 others wait for the journal", () =>
    Effect.gen(function* () {
      const { ask } = yield* open;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun("satori-1", { at: 100, sha: main });
      const query = ask(`/xrpc/org.tangled.ci.queryPipelines?repo=${satori}`);
      const written = yield* Deferred.make<void>();
      const writing = yield* Effect.forkChild(sql.withTransaction(Deferred.await(written)));
      const statuses: Array<number> = [];

      const asking = yield* Effect.forkChild(
        Effect.forEach(
          Array.from({ length: 40 }),
          () => Effect.map(query, ({ status }) => statuses.push(status)),
          { concurrency: "unbounded" },
        ),
      );

      yield* Effect.sleep("1 milli").pipe(Effect.repeat({ until: () => statuses.length >= 8 }));
      yield* Effect.sleep("20 millis");
      expect(statuses).toEqual(Array.from({ length: 8 }, () => 503));
      yield* Deferred.succeed(written, undefined);
      yield* Fiber.join(writing);
      yield* Fiber.join(asking);
      expect(statuses.filter((status) => status === 200)).toHaveLength(32);
      expect((yield* query).status).toBe(200);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("the knot's side", () => {
  it.effect("finds the spindle in the DID document", () =>
    Effect.gen(function* () {
      const { ask } = yield* open;
      expect(JSON.parse((yield* ask("/.well-known/did.json")).text)).toMatchObject({
        id: "did:web:calder.test",
        service: [
          {
            id: "#tangled_spindle",
            type: "TangledSpindle",
            serviceEndpoint: "https://calder.test",
          },
        ],
      });
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("only rings with an event, whatever it says, and gets one answer for all", () =>
    Effect.gen(function* () {
      const { ask, rung } = yield* open;

      const answers = yield* Effect.forEach(
        [
          JSON.stringify({ repo: satori, event: { $type: "org.tangled.event.push" } }),
          JSON.stringify({ repo: hidden }),
          "not json",
          "",
        ],
        (body) => ask("/xrpc/org.tangled.event.notifyEvent", { method: "POST", body }),
      );

      expect(new Set(answers.map(({ status, text }) => `${status} ${text}`)).size).toBe(1);
      const answer = JSON.parse(answers[0]!.text) as unknown;
      validator.assertValidXrpcOutput("org.tangled.event.notifyEvent", answer);
      expect(answer).toEqual({ ci: { message: "Calder: https://calder.test/app" } });
      expect(rung).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );
});
