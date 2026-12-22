import { Lexicons, type LexiconDoc } from "@atproto/lexicon";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeAll, vi } from "vite-plus/test";
import type * as Spindle from "#/controller/tangled/Spindle.ts";
import type { Answer } from "./spindle-logs-bun.ts";
import * as knots from "./knot.ts";
// Tangled's own, at tangled-core 8f5b760e, the commit the fleet runs. Copy them again when that moves.
import lexicons from "./lexicons.json" with { type: "json" };
import { hidden, spindle, unknown } from "./spindle.ts";
import { insertRun, insertStep, layer as database } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const { satori, hauke, stranger, org, main, round, tangled } = knots;
const validator = new Lexicons(lexicons as unknown as Array<LexiconDoc>);

/** The public listener, and what the tests ask it. */
const openWith = (account: Parameters<typeof spindle>[0]) =>
  Effect.gen(function* () {
    const { routes, ...rest } = yield* spindle(account);
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));

    const ask = (path: string, init?: RequestInit) =>
      Effect.promise(async () => {
        const response = await handler(new Request(`https://calder.test${path}`, init));
        const text = await response.text();

        return { status: response.status, headers: response.headers, text };
      });

    /** The answer of an XRPC query, which its lexicon has to allow. */
    const xrpc = (
      method: string,
      params: Readonly<Record<string, string | ReadonlyArray<string>>>,
    ) =>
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

    return { ask, xrpc, list, ...rest };
  });

const open = openWith(knots.withBot);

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

// The server is Bun's, which vitest's Node lacks. A URL, not a joined path, so that CI's test step follows the
// script's imports into the controller.
const script = fileURLToPath(new URL("./spindle-logs-bun.ts", import.meta.url));

describe("a check's log on Tangled", () => {
  let got: Record<string, Answer>;

  beforeAll(() => {
    const ran = spawnSync("bun", [script], { encoding: "utf8", timeout: 60_000 });

    if (ran.status !== 0) throw new Error(`spindle-logs-bun.ts failed: ${ran.error ?? ran.stderr}`);
    got = JSON.parse(ran.stdout.trim().split("\n").at(-1)!) as Record<string, Answer>;
  }, 90_000);

  const log = (workflow: string, url: string) => [
    expect.objectContaining({ workflow, status: "start", content: "Calder's log" }),
    expect.objectContaining({
      workflow,
      stream: "stdout",
      content: `\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\\n`,
    }),
  ];

  it("is a link to the step's page and the end, in the lexicon's messages", () => {
    const { code, frames } = got.step!;
    expect(code).toBe(1000);
    expect(frames.map(({ body }) => body)).toEqual([
      ...log("test / 1", "https://calder.test/app/#/run/satori-1?step=test%20%2F%201"),
      {
        workflow: "test / 1",
        step: 0,
        time: "1970-01-01T00:00:00.120Z",
        content: "Calder's log",
        status: "end",
        outcome: "failed",
      },
    ]);

    for (const { header, body } of frames) {
      expect(header.op).toBe(1);
      validator.assertValidXrpcMessage("org.tangled.ci.subscribePipelineLogs", {
        ...body,
        $type: `org.tangled.ci.subscribePipelineLogs${header.t}`,
      });
    }
  });

  it("is the run's page for the run itself, and ends as well while the run goes on", () => {
    expect(got.running).toMatchObject({ code: 1000 });
    expect(got.running!.frames.map(({ body }) => body)).toEqual(
      log("calder", "https://calder.test/app/#/run/satori-2"),
    );
  });

  it("is every workflow's when the caller names none", () => {
    expect(new Set(got.all!.frames.map(({ body }) => body.workflow))).toEqual(
      new Set(["calder", "test / 1"]),
    );
  });

  it("goes to a private repository's members alone, whose token no answer repeats", () => {
    expect(got.member).toMatchObject({ code: 1000, protocol: "tangled.token" });
    expect(got.member!.frames[1]!.body.content).toContain("/#/run/hidden-1");
    expect(got.stranger).toEqual(got.unknown);
    expect(got.stranger).toMatchObject({ status: 404, error: "RepoNotFound" });
  });

  it("is refused before the socket opens for a run, a step or a request that isn't one", () => {
    expect(got.noRun).toMatchObject({ status: 404, error: "PipelineNotFound" });
    expect(got.otherRun).toEqual(got.noRun);
    expect(got.noStep).toMatchObject({ status: 404, error: "WorkflowNotFound" });
    expect(got.plain).toMatchObject({ status: 400, error: "InvalidRequest" });
  });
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
      ] as const)
        expect((yield* ask(path, { method })).status, `${method} ${path}`).toBe(404);

      for (const [method, name] of [
        ["GET", "org.tangled.event.notifyEvent"],
        ["POST", "org.tangled.ci.queryPipelines"],
        ["POST", "org.tangled.ci.retryPipeline"],
        ["POST", "org.tangled.secret.addSecret"],
        ["POST", "org.tangled.secret.removeSecret"],
      ] as const) {
        const { status, headers, text } = yield* ask(`/xrpc/${name}`, { method });
        expect(status, `${method} ${name}`).toBe(501);
        expect(JSON.parse(text)).toMatchObject({ error: "MethodNotImplemented" });
        // Without it the web app's pages get no answer at all.
        expect(headers.get("access-control-allow-origin")).toBe("*");
      }
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect(
    "is that Calder keeps no secrets for Tangled, whichever repository they ask about",
    () =>
      Effect.gen(function* () {
        const { ask, waits, xrpc } = yield* open;

        for (const repo of [satori, hidden, unknown])
          expect(yield* xrpc("org.tangled.secret.listSecrets", { repo })).toEqual({
            status: 200,
            body: { secrets: [] },
          });

        const { headers } = yield* ask(`/xrpc/org.tangled.secret.listSecrets?repo=${satori}`);
        expect(headers.get("access-control-allow-origin")).toBe("*");
        expect(waits).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(database)),
  );
});

describe("a private repository", () => {
  const query = "org.tangled.ci.queryPipelines";
  const get = "org.tangled.ci.getPipeline";

  const token = (
    claims: { readonly repo?: string; readonly method?: string; readonly by?: string } = {},
    changes?: Parameters<typeof knots.memberToken>[1],
  ) =>
    Effect.promise(() =>
      knots.memberToken({ repo: hidden, method: query, by: hauke, ...claims }, changes),
    );

  const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
  const seconds = () => Math.floor(Date.now() / 1000);

  const setup = Effect.gen(function* () {
    const opened = yield* open;
    yield* insertRun("hidden-1", { at: 100, sha: main });
    yield* insertStep("hidden-1", "secret-step");

    return opened;
  });

  it.effect.each<[string, string]>([
    ["the owner", org],
    ["a collaborator", hauke],
  ])("shows its runs to %s with the knot's token", ([, by]) =>
    Effect.gen(function* () {
      const { ask, waits } = yield* setup;
      const listed = yield* ask(`/xrpc/${query}?repo=${hidden}`, bearer(yield* token({ by })));
      const body = JSON.parse(listed.text) as { pipelines: Array<Spindle.Pipeline> };
      validator.assertValidXrpcOutput(query, body);
      expect(body.pipelines.map(statuses)).toEqual([["calder success", "secret-step success"]]);
      expect(listed.headers.get("cache-control")).toBe("no-store");

      const one = yield* ask(
        `/xrpc/${get}?repo=${hidden}&pipeline=hidden-1`,
        bearer(yield* token({ by, method: get })),
      );

      expect(JSON.parse(one.text)).toMatchObject({ id: "hidden-1", repo: hidden });
      expect(waits).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  /** What each refused caller sends for `repo`. */
  const refused: Record<string, (repo: string) => Effect.Effect<RequestInit>> = {
    "without a token": () => Effect.succeed({}),
    "with something else than a token": () => Effect.succeed(bearer("a.b.c")),
    "with a password": () => Effect.succeed({ headers: { authorization: "Basic YTpi" } }),
    "with an account's own token, which the knot didn't make": (repo) =>
      Effect.map(
        token({ repo }, { claims: { iss: stranger, act: undefined }, key: knots.otherKeypair }),
        bearer,
      ),
    "with a token that somebody else signed": (repo) =>
      Effect.map(token({ repo }, { key: knots.otherKeypair }), bearer),
    "with an unsigned token": (repo) =>
      Effect.map(token({ repo }, { header: { alg: "none" } }), (t) =>
        bearer(t.slice(0, t.lastIndexOf(".") + 1)),
      ),
    "with one of the knot's links": (repo) =>
      Effect.map(token({ repo }, { header: { typ: "tangled-link+jwt" } }), bearer),
    "with an expired token": (repo) =>
      Effect.map(token({ repo }, { claims: { exp: seconds() - 1 } }), bearer),
    "with a token from before the controller started": (repo) =>
      Effect.map(token({ repo }, { claims: { iat: seconds() - 30 } }), bearer),
    "with a token for another spindle": (repo) =>
      Effect.map(token({ repo }, { claims: { aud: "did:web:spindle.test" } }), bearer),
    "with a token for another method": (repo) => Effect.map(token({ repo, method: get }), bearer),
    "with a token for another repository": () => Effect.map(token({ repo: satori }), bearer),
    "with a token that names nobody": (repo) =>
      Effect.map(token({ repo }, { claims: { act: undefined } }), bearer),
  };

  it.effect.each(Object.entries(refused))(
    "looks like an unknown one to a caller %s, also in what Calder does to answer",
    ([, request]) =>
      Effect.gen(function* () {
        const { ask, waits, knot } = yield* setup;
        // The knot's key is known from here on.
        yield* ask(`/xrpc/${query}?repo=${hidden}`, bearer(yield* token()));

        const answer = (repo: string) =>
          Effect.gen(function* () {
            knot.asked.splice(0);
            waits.splice(0);

            const { status, text, headers } = yield* ask(
              `/xrpc/${query}?repo=${repo}&commits=${main}`,
              yield* request(repo),
            );

            return {
              status,
              text,
              headers: [...headers],
              asked: [...knot.asked],
              waits: [...waits],
            };
          });

        const known = yield* answer(hidden);
        expect(known).toEqual(yield* answer(unknown));
        expect(known).toMatchObject({ status: 404, asked: [], waits: ["wait"] });
        expect(known.text).toBe(
          `{"error":"RepoNotFound","message":"Calder has no runs of this repository"}`,
        );
      }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("takes each token once, also when it comes twice at once", () =>
    Effect.gen(function* () {
      const { ask } = yield* setup;
      const path = `/xrpc/${query}?repo=${hidden}`;
      const unknownAnswer = yield* ask(`/xrpc/${query}?repo=${unknown}`);
      const once = bearer(yield* token());

      const answers = yield* Effect.all([ask(path, once), ask(path, once), ask(path, once)], {
        concurrency: "unbounded",
      });

      expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 404, 404]);
      const again = yield* ask(path, once);
      expect([again.status, again.text]).toEqual([unknownAnswer.status, unknownAnswer.text]);
      expect((yield* ask(path, bearer(yield* token()))).status).toBe(200);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("is gone for a collaborator from the next request after the owner removes them", () =>
    Effect.gen(function* () {
      const { ask, knot } = yield* setup;
      const path = `/xrpc/${query}?repo=${hidden}`;
      const [before, after] = [yield* token(), yield* token()];
      expect((yield* ask(path, bearer(before))).status).toBe(200);
      knot.removes(hidden, hauke);
      const { status, text } = yield* ask(path, bearer(after));
      const nobody = yield* ask(`/xrpc/${query}?repo=${unknown}`);
      expect([status, text]).toEqual([nobody.status, nobody.text]);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("shows no member anything while the knot doesn't say who is one", () =>
    Effect.gen(function* () {
      const { ask, knot } = yield* setup;

      const manifest = knot.answers.find(
        (a) => a.params.repo === hidden && a.params.collection === "org.tangled.repo.manifest",
      )!;

      Object.assign(manifest, { status: 400, body: { error: "Forbidden" } });
      const { status } = yield* ask(`/xrpc/${query}?repo=${hidden}`, bearer(yield* token()));
      expect(status).toBe(404);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.live("holds up no public one while the knot doesn't give out its key", () =>
    Effect.gen(function* () {
      const { ask, knot } = yield* setup;
      knot.failing.set("did.json", "down");

      const path = `/xrpc/${query}?repo=${hidden}`;
      const asking = yield* Effect.forkChild(ask(path, bearer(yield* token())));
      yield* Effect.sleep("50 millis");
      expect((yield* ask(`/xrpc/${query}?repo=${satori}`)).status).toBe(200);
      knot.failing.clear();
      expect((yield* Fiber.join(asking)).status).toBe(200);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("shows everyone only the runs from since it is public, and members all of them", () =>
    Effect.gen(function* () {
      const { ask, knot, listed } = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRun("hidden-2", { at: 300, sha: main });
      knot.publishes(hidden);
      listed.add(hidden);
      yield* sql`update project_repos set private_until = 200 where repo = ${hidden}`;

      const ids = (init: RequestInit) =>
        Effect.map(ask(`/xrpc/${query}?repo=${hidden}`, init), ({ text }) =>
          (JSON.parse(text) as { pipelines: Array<Spindle.Pipeline> }).pipelines.map((p) => p.id),
        );

      expect(yield* ids({})).toEqual(["hidden-2"]);
      expect(yield* ids(bearer("a.b.c"))).toEqual(["hidden-2"]);
      expect(yield* ids(bearer(yield* token()))).toEqual(["hidden-2", "hidden-1"]);
      const old = yield* ask(`/xrpc/${get}?repo=${hidden}&pipeline=hidden-1`);
      expect(old.status).toBe(404);
      expect(old.text).toContain("PipelineNotFound");
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("is an unknown one to its members too while Calder has no account", () =>
    Effect.gen(function* () {
      const { ask } = yield* openWith({ tangled });
      yield* insertRun("hidden-1", { at: 100, sha: main });
      const { status } = yield* ask(`/xrpc/${query}?repo=${hidden}`, bearer(yield* token()));
      expect(status).toBe(404);
    }).pipe(Effect.scoped, Effect.provide(database)),
  );

  it.effect("lets the web app's pages send a token from the browser", () =>
    Effect.gen(function* () {
      const { ask } = yield* setup;

      const { status, headers } = yield* ask(`/xrpc/${query}?repo=${hidden}`, {
        method: "OPTIONS",
        headers: {
          origin: "https://tangled.test",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      });

      expect(status).toBe(204);
      expect(headers.get("access-control-allow-origin")).toBe("*");
      expect(headers.get("access-control-allow-headers")).toContain("authorization");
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

  it.effect.each([
    "org.tangled.space.notifyWrite",
    "org.tangled.space.notifySpaceDeleted",
    "org.tangled.ci.declareRepo",
  ])("only rings with %s, and tells every caller the same", (method) =>
    Effect.gen(function* () {
      const { ask, rung } = yield* open;

      const answers = yield* Effect.forEach(
        [{ space: hidden, repo: hidden }, { space: unknown, repo: unknown }, "nonsense"],
        (body) => ask(`/xrpc/${method}`, { method: "POST", body: JSON.stringify(body) }),
      );

      expect(new Set(answers.map(({ status, text }) => `${status} ${text}`))).toEqual(
        new Set(["200 "]),
      );
      expect(rung).toHaveLength(3);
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
