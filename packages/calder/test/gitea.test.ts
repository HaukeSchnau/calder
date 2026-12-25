import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Hosting, NoBranch } from "#/controller/Forge.ts";
import { Gitea, layer } from "#/controller/Gitea.ts";
import * as Forge from "#/controller/gitea/Forge.ts";
import { config } from "./config.ts";

/** A Gitea that answers edits with `status` and posts with a new comment, recording each request. */
const answering = (status: number) =>
  Effect.gen(function* () {
    const requests: Array<string> = [];

    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push(`${request.method} ${request.url.replace("http://gitea.test/api/v1", "")}`);

        return request.method === "PATCH"
          ? HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ message: "no" }), { status }),
            )
          : HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ id: 43 }), { status: 201 }),
            );
      }),
    );

    const gitea = yield* Effect.provide(
      Effect.service(Gitea),
      layer.pipe(
        Layer.provide(Layer.mergeAll(config(), Layer.succeed(HttpClient.HttpClient)(client))),
      ),
    );

    return { gitea, requests };
  });

describe("Gitea", () => {
  it.effect("posts a new comment in place of one someone deleted", () =>
    Effect.gen(function* () {
      const { gitea, requests } = yield* answering(404);
      expect(yield* gitea.comment("o/app", 5, "body", 42)).toBe(43);
      expect(requests).toEqual([
        "PATCH /repos/o/app/issues/comments/42",
        "POST /repos/o/app/issues/5/comments",
      ]);
    }),
  );

  it.effect(
    "keeps a comment it can't edit for another reason, rather than posting a second one",
    () =>
      Effect.gen(function* () {
        const { gitea, requests } = yield* answering(500);
        expect(yield* Effect.exit(gitea.comment("o/app", 5, "body", 42))).toMatchObject({
          _tag: "Failure",
        });
        expect(requests).toEqual(["PATCH /repos/o/app/issues/comments/42"]);
      }),
  );
});

describe("a branch's head", () => {
  /** Why asking for the branch `gone` fails when Gitea answers for it with `branch` and for its repository with `repo`. */
  const why = (branch: number, repo: number) =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/branches/gone")
              ? new Response('{"message":"not found"}', { status: branch })
              : Response.json(
                  { full_name: "o/app", default_branch: "main", archived: false, empty: false },
                  { status: repo },
                ),
          ),
        ),
      );

      const hosting = yield* Effect.provide(
        Effect.service(Hosting),
        Forge.hosting.pipe(
          Layer.provide(layer),
          Layer.provide(Layer.mergeAll(config(), Layer.succeed(HttpClient.HttpClient)(client))),
        ),
      );

      const asking = yield* Effect.forkChild(
        Effect.flip(Effect.sandbox(hosting.head("o/app", "gone"))),
      );

      yield* TestClock.adjust("6 minutes");

      return Cause.squash(yield* Fiber.join(asking));
    });

  // Gitea answers 404 for a branch of a repository it has and of one it doesn't have or show.
  it.effect("is told apart from a branch, a repository and a Gitea that isn't there", () =>
    Effect.gen(function* () {
      expect(yield* why(404, 200)).toBeInstanceOf(NoBranch);
      expect(yield* why(404, 404)).not.toBeInstanceOf(NoBranch);
      expect(yield* why(404, 503)).not.toBeInstanceOf(NoBranch);
      expect(yield* why(503, 200)).not.toBeInstanceOf(NoBranch);
    }),
  );
});

describe("a pull request as Gitea answers for it", () => {
  const read = (answer: object) =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                title: "a change",
                state: "closed",
                merged: false,
                draft: false,
                head: {
                  ref: "feature",
                  label: "feature",
                  sha: "head",
                  repo: { full_name: "o/app" },
                },
                base: { ref: "main", repo: { full_name: "o/app" } },
                ...answer,
              }),
            ),
          ),
        ),
      );

      const gitea = yield* Effect.provide(
        Effect.service(Gitea),
        layer.pipe(
          Layer.provide(Layer.mergeAll(config(), Layer.succeed(HttpClient.HttpClient)(client))),
        ),
      );

      return yield* gitea.pull("o/app", 7);
    });

  it.effect("is open, closed or merged, and a fork's when its head's repository is another", () =>
    Effect.gen(function* () {
      expect(yield* read({ state: "open" })).toEqual({
        number: 7,
        title: "a change",
        state: "open",
        base: "main",
        head: "feature",
        sha: "head",
        fork: false,
        offered: true,
        draft: false,
      });
      expect((yield* read({ state: "open", draft: true })).draft).toBe(true);
      expect((yield* read({})).state).toBe("closed");
      expect((yield* read({ merged: true })).state).toBe("merged");

      // A fork that was deleted leaves no repository.
      for (const repo of [{ full_name: "stranger/app" }, null])
        expect(
          (yield* read({ head: { ref: "feature", label: "feature", sha: "head", repo } })).fork,
        ).toBe(true);
    }),
  );
});

describe("a write to a renamed repository", () => {
  /**
   * Gitea as it answers for a renamed repository: a 301 to the new name, whose comments and statuses a GET
   * lists, an array. Records each request.
   */
  const renamed = Effect.acquireRelease(
    Effect.promise(async () => {
      const requests: Array<string> = [];

      const server = createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`);

        if (request.url?.startsWith("/api/v1/repos/o/old/") === true) {
          response.writeHead(301, { location: request.url.replace("/o/old/", "/o/new/") });
          response.end();
        } else {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(request.method === "PATCH" ? '{"id":42}' : "[]");
        }
      });

      await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));

      return {
        server,
        requests,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      };
    }),
    ({ server }) => Effect.promise(() => new Promise((closed) => server.close(closed))),
  );

  const giteaAt = (url: string) =>
    Effect.provide(
      Effect.service(Gitea),
      layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            config({ gitea: { url, tokenFile: "", webhookSecretFile: "" } }),
            FetchHttpClient.layer,
          ),
        ),
      ),
    );

  it.effect("fails a POST, naming where Gitea moved it, rather than reading a GET's answer", () =>
    Effect.gen(function* () {
      const { requests, url } = yield* renamed;
      const gitea = yield* giteaAt(url);

      const exit = yield* Effect.exit(gitea.comment("o/old", 5, "body", null));
      expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain(
        "Gitea moved it to /api/v1/repos/o/new/issues/5/comments",
      );
      expect(requests).toEqual(["POST /api/v1/repos/o/old/issues/5/comments"]);
      // fetch sends a PATCH again as it was, so an edit reaches the new name.
      expect(yield* gitea.comment("o/old", 5, "body", 42)).toBe(42);
      expect(requests.slice(1)).toEqual([
        "PATCH /api/v1/repos/o/old/issues/comments/42",
        "PATCH /api/v1/repos/o/new/issues/comments/42",
      ]);
    }).pipe(Effect.scoped),
  );

  // The status outbox drops a status once `status` succeeds and tries a failed one again for a day.
  it.effect("takes a status as refused, and says so once per repository", () =>
    Effect.gen(function* () {
      const { requests, url } = yield* renamed;
      const gitea = yield* giteaAt(url);
      const logged: Array<string> = [];
      const sent = { context: "calder", state: "success", description: "", targetUrl: "" } as const;

      yield* Effect.forEach(["a", "b"], (sha) => gitea.status("o/old", sha, sent)).pipe(
        Effect.provide(Logger.layer([Logger.make((log) => void logged.push(String(log.message)))])),
      );

      expect(requests).toEqual([
        "POST /api/v1/repos/o/old/statuses/a",
        "POST /api/v1/repos/o/old/statuses/b",
      ]);
      expect(logged).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

describe("the repositories Gitea offers Calder", () => {
  /** Gitea with `schnau/new`, which it redirects `schnau/old` to, and the requests it got. */
  const world = Effect.gen(function* () {
    const requests: Array<string> = [];

    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        const path = request.url.replace("http://gitea.test/api/v1", "");
        requests.push(path);

        // The client follows the redirect, so it sees the new name's answer.
        return HttpClientResponse.fromWeb(
          request,
          /^\/repos\/schnau\/(old|new)$/i.test(path)
            ? new Response(
                JSON.stringify({
                  full_name: "schnau/new",
                  default_branch: "trunk",
                  archived: false,
                  empty: false,
                }),
              )
            : new Response(JSON.stringify({ message: "not found" }), { status: 404 }),
        );
      }),
    );

    const settings = config({ owners: ["schnau"] });

    const hosting = yield* Effect.provide(
      Effect.service(Hosting),
      Forge.hosting.pipe(
        Layer.provide(layer),
        Layer.provide(Layer.mergeAll(settings, Layer.succeed(HttpClient.HttpClient)(client))),
      ),
    );

    return { hosting, requests };
  });

  it.effect("are its owners' under the name they have now", () =>
    Effect.gen(function* () {
      const { hosting } = yield* world;

      const offered = { repo: "schnau/new", name: "new", defaultBranch: "trunk" };
      expect(yield* hosting.offered("schnau/new")).toEqual(offered);
      expect(yield* hosting.offered("schnau/New")).toEqual(offered);
      expect(yield* hosting.offered("schnau/old")).toBeUndefined();
      expect(yield* hosting.offered("schnau/gone")).toBeUndefined();
      expect(yield* hosting.nameNow("schnau/old")).toBe("schnau/new");
      expect(yield* Effect.exit(hosting.nameNow("schnau/gone"))).toMatchObject({
        _tag: "Failure",
      });
    }),
  );

  // Gitea's system webhook tells of every repository, also those of owners Calder doesn't serve.
  it.effect("cost no request when another owner's", () =>
    Effect.gen(function* () {
      const { hosting, requests } = yield* world;
      expect(yield* hosting.offered("stranger/new")).toBeUndefined();
      expect(yield* hosting.offered("")).toBeUndefined();
      expect(requests).toEqual([]);
    }),
  );
});

describe("Gitea's open pull requests", () => {
  // As Gitea v28.3.0's list endpoint answers (services/convert/pull.go `ToAPIPullRequests`).
  const pull = (number: number, head: object) => ({
    number,
    head: { sha: `sha-${number}`, repo: { full_name: "o/app" }, ...head },
    base: { ref: "main", repo: { full_name: "o/app" } },
  });

  const answering = (pulls: ReadonlyArray<object>) => {
    const client = HttpClient.make((request, url) => {
      const page = Number(url.searchParams.get("page") ?? 1);
      const batch = pulls.slice((page - 1) * 50, page * 50);

      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(JSON.stringify(batch))),
      );
    });

    return Effect.provide(
      Effect.service(Gitea),
      layer.pipe(
        Layer.provide(Layer.mergeAll(config(), Layer.succeed(HttpClient.HttpClient)(client))),
      ),
    );
  };

  it.effect("come from every page, so an old one that gets a new base gets a run into it", () =>
    Effect.gen(function* () {
      const pulls = Array.from({ length: 51 }, (_, i) => pull(51 - i, { ref: "feature" }));
      const gitea = yield* answering(pulls);

      expect((yield* gitea.openPulls("o/app")).map((p) => p.number)).toEqual(
        pulls.map((p) => p.number),
      );
    }),
  );

  it.effect(
    "name an AGit pull request's head by its ref, also when a branch has its topic's name",
    () =>
      Effect.gen(function* () {
        const gitea = yield* answering([
          pull(7, { ref: "feature", label: "" }),
          pull(8, { ref: "refs/pull/8/head", label: "" }),
          pull(9, { ref: "feature", label: "feature" }),
        ]);

        expect((yield* gitea.openPulls("o/app")).map((p) => [p.number, p.head])).toEqual([
          [7, "refs/pull/7/head"],
          [8, "refs/pull/8/head"],
          [9, "feature"],
        ]);
      }),
  );
});
