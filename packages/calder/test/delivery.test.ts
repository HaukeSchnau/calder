import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import { backoff, converge, mergedPull, tick } from "#/controller/Delivery.ts";
import type { Repo } from "#/controller/Forge.ts";
import type { Gitea } from "#/controller/Gitea.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import { Runs } from "#/controller/Workflow.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { insertRun, insertStep, layer } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const project: Project = {
  name: "p",
  repo: "o/p",
  defaultBranch: "main",
  targets: null,
  secrets: {},
};

/** Pull request 7 with the head `h7`, as its run in the journal. */
const pullRun = insertRun("p-0", {
  at: 0,
  branch: "f",
  sha: "h7",
  event: '{"_tag":"PullRequest","number":7,"base":"main","head":"f","fork":false}',
});

/** A mirror whose history is m1 <- m2, where m1 merges `h7`. It fails to read the first `unread` commits. */
const fakes = (options: { readonly unread?: number; readonly repo?: Repo } = {}) => {
  const at = { ...project, repo: options.repo ?? project.repo };
  let unread = options.unread ?? 0;
  const comments: Array<{ pr: number; body: string; existing: number | null }> = [];
  const reruns: Array<string> = [];
  const history = ["m1", "m2"];

  const services = Layer.mergeAll(
    config(),
    Layer.succeed(Projects)({
      get: () => at,
      all: () => [at],
      byRepo: () => Effect.undefined,
      moved: () => Effect.die("unused"),
    }),
    Layer.succeed(Runs)({
      rerun: (id: string) =>
        Effect.sync(() => {
          reruns.push(id);

          return { id: `${id}-again` };
        }),
    } as unknown as Runs["Service"]),
    forge.gitea({
      head: () => Effect.succeed("m2"),
      comment: (_repo: string, pr: number, body: string, existing: number | null) =>
        Effect.sync(() => {
          comments.push({ pr, body, existing });

          return existing ?? 100;
        }),
    } as unknown as Gitea["Service"]),
    Layer.succeed(Mirror)({
      commit: (_project: string, sha: string) =>
        Effect.suspend(() =>
          unread-- > 0
            ? Effect.fail(new Error("git failed"))
            : Effect.succeed({ title: "title", parents: sha === "m1" ? ["m0", "h7"] : ["m0"] }),
        ),
      between: (_project: string, from: string, to: string) =>
        Effect.succeed(
          history
            .slice(history.indexOf(from) + 1, history.indexOf(to) + 1)
            .toReversed()
            .map((sha, i) => ({ sha, at: 1000 * (10 - i) })),
        ),
      contains: (_project: string, revision: string, commit: string) =>
        Effect.succeed(
          history.indexOf(commit) !== -1 && history.indexOf(commit) <= history.indexOf(revision),
        ),
    } as unknown as Mirror["Service"]),
  );

  return { comments, reruns, services };
};

describe("delivery", () => {
  it.effect(
    "tells a merge's pull request that its run failed, once, and that it shipped once a run including it passed",
    () => {
      const { comments, services } = fakes();

      return Effect.gen(function* () {
        yield* pullRun;
        yield* insertRun("p-1", {
          at: 1,
          branch: "main",
          sha: "m1",
          status: "failed",
          planned: true,
        });
        yield* insertStep("p-1", "placement", {
          status: "failed",
          error: "exited with 1: state store unreachable\nat cli.deploy",
        });
        yield* insertRun("p-2", {
          at: 2,
          branch: "main",
          sha: "direct",
          status: "failed",
          planned: true,
        });
        // The closed pull request's run at the merge only cleans up; it passing ships nothing.
        yield* insertRun("p-4", {
          at: 3,
          branch: "main",
          sha: "m1",
          planned: true,
          event: '{"_tag":"PullRequestClosed","number":7,"base":"main","head":"f"}',
        });
        // Nor does a nightly that only runs checks.
        yield* insertRun("p-5", {
          at: 4,
          branch: "main",
          sha: "m2",
          planned: true,
          event: '{"_tag":"Schedule","cron":"0 3 * * *"}',
        });
        yield* tick(10);
        yield* tick(20);
        expect(comments).toEqual([
          {
            pr: 7,
            existing: null,
            body:
              "**Merged, not shipped yet.** [run 1](http://calder.test/#/run/p-1) of this merge on `main` failed at `placement`: " +
              "exited with 1: state store unreachable.\n\nCalder edits this comment once a run that includes this merge passes.",
          },
        ]);

        yield* insertRun("p-3", {
          at: 3_600_001,
          branch: "main",
          sha: "m2",
          status: "passed",
          planned: true,
        });
        yield* tick(3_600_010);
        yield* tick(3_600_020);
        expect(comments.slice(1)).toEqual([
          {
            pr: 7,
            existing: 100,
            body: "**Shipped.** [run 3](http://calder.test/#/run/p-3) passed with this merge, 1h after [run 1](http://calder.test/#/run/p-1) failed.",
          },
        ]);
      }).pipe(Effect.provide(Layer.merge(layer, services)));
    },
  );

  it.effect("names the step that failed on Tangled, where everybody reads it, and not why", () => {
    const { comments, services } = fakes({ repo: "did:plc:p" });

    return Effect.gen(function* () {
      yield* pullRun;
      yield* insertRun("p-1", {
        at: 1,
        branch: "main",
        sha: "m1",
        status: "failed",
        planned: true,
      });
      yield* insertStep("p-1", "placement", {
        status: "failed",
        error: "ssh tower.private refused",
      });
      yield* tick(2);
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain("failed at `placement`.");
      expect(comments[0]!.body).not.toContain("private");
    }).pipe(Effect.provide(services), Effect.provide(layer));
  });

  it.effect("leaves a failed merge alone when a run including it passed already", () => {
    const { comments, services } = fakes();

    return Effect.gen(function* () {
      yield* insertRun("p-1", {
        at: 1,
        branch: "main",
        sha: "m1",
        status: "failed",
        planned: true,
      });
      yield* insertRun("p-2", {
        at: 2,
        branch: "main",
        sha: "m2",
        status: "passed",
        planned: true,
      });
      yield* tick(10);
      expect(comments).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(layer, services)));
  });

  it.effect("looks again after the mirror failed to read a merge", () => {
    const { comments, services } = fakes({ unread: 1 });

    return Effect.gen(function* () {
      yield* pullRun;
      yield* insertRun("p-1", {
        at: 1,
        branch: "main",
        sha: "m1",
        status: "failed",
        planned: true,
      });
      const looked = new Set<string>();
      yield* tick(10, looked);
      expect(comments).toEqual([]);
      yield* tick(20, looked);
      expect(comments.map((c) => c.pr)).toEqual([7]);
    }).pipe(Effect.provide(Layer.merge(layer, services)));
  });

  it.effect.each([
    [301, 1],
    [307, 2],
    [502, 2],
  ] as const)(
    "asks again after Gitea answered a comment with %i only if that may change (%i tries)",
    ([status, tries]) => {
      const { services } = fakes();
      let tried = 0;

      const request = HttpClientRequest.post(
        "http://gitea.test/api/v1/repos/o/p/issues/7/comments",
      );

      // As a renamed repository answers: hummel's comments failed every minute for days.
      const refusing = {
        comment: () =>
          Effect.suspend(() => {
            tried++;

            return Effect.die(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.StatusCodeError({
                  request,
                  response: HttpClientResponse.fromWeb(request, new Response(null, { status })),
                }),
              }),
            );
          }),
      } as unknown as Gitea["Service"];

      return Effect.gen(function* () {
        yield* pullRun;
        yield* insertRun("p-1", {
          at: 1,
          branch: "main",
          sha: "m1",
          status: "failed",
          planned: true,
        });
        const looked = new Set<string>();
        yield* Effect.provide(tick(10, looked), forge.gitea(refusing));
        yield* Effect.provide(tick(20, looked), forge.gitea(refusing));
        expect(tried).toBe(tries);
      }).pipe(Effect.provide(Layer.merge(layer, services)));
    },
  );
});

describe("mergedPull", () => {
  const commits: Record<
    string,
    { readonly title: string; readonly parents: ReadonlyArray<string> }
  > = {
    merge: { title: "Merge pull request 'a' (#7) from f into main", parents: ["m0", "h7"] },
    train: { title: "Merge #8 (h8) in a train on m0", parents: ["merge", "h8"] },
    h9: { title: "a (#7)", parents: ["m0"] },
    squash: { title: "a (#7)", parents: ["m0"] },
    foreign: { title: "a (#4711)", parents: ["m0"] },
    other: { title: "Merge branch 'g'", parents: ["m0", "h10"] },
    unknown: { title: "Merge pull request 'a' (#11) from h into main", parents: ["m0", "h11"] },
    direct: { title: "a", parents: ["m0"] },
  };

  const mirror = Layer.succeed(Mirror)({
    commit: (_project: string, sha: string) => Effect.succeed(commits[sha]),
  } as unknown as Mirror["Service"]);

  it.effect.each([
    ["a merge", "merge", 7],
    ["a train, whose tip merges its last member", "train", 8],
    ["a fast-forward to a head whose title names another", "h9", 9],
    ["a squash", "squash", 7],
    ["a commit that names a pull request the journal doesn't know", "foreign", null],
    ["a merge of a head whose pull request goes into another branch", "other", null],
    ["a merge of a pull request that never had a run", "unknown", null],
    ["a direct push", "direct", null],
  ] as const)("finds the pull request of %s", ([, sha, pr]) =>
    Effect.gen(function* () {
      for (const [i, [number, base]] of (
        [
          [7, "main"],
          [8, "main"],
          [9, "main"],
          [10, "next"],
        ] as const
      ).entries()) {
        yield* insertRun(`p-${i}`, {
          at: i,
          sha: `h${number}`,
          event: JSON.stringify({ _tag: "PullRequest", number, base, head: "f", fork: false }),
        });
      }

      // A second pull request with the head of the first, which Gitea doesn't name.
      yield* insertRun("p-9", {
        at: 9,
        sha: "h7",
        event: '{"_tag":"PullRequest","number":12,"base":"main","head":"g","fork":false}',
      });
      expect(yield* mergedPull(project, sha)).toBe(pr);
    }).pipe(Effect.provide(Layer.merge(layer, mirror))),
  );
});

describe("converge", () => {
  const hour = 3_600_000;

  /**
   * m1 deployed by p-1; m2, the head, failed in p-2 at a deploy (or, with `check`, a check), with
   * `exitCode` if given, which may be the deploy's `noRetryCode`.
   */
  const failedHead = (
    options: {
      readonly check?: boolean;
      readonly exitCode?: number;
      readonly noRetryCode?: number;
      readonly errorTag?: string;
      readonly error?: string;
      readonly status?: string;
    } = {},
  ) =>
    Effect.gen(function* () {
      yield* insertRun("p-1", { at: 1, branch: "main", sha: "m1", planned: true });
      yield* insertStep("p-1", "deploy", { critical: true });
      yield* insertRun("p-2", {
        at: hour,
        branch: "main",
        sha: "m2",
        status: "failed",
        planned: true,
      });
      yield* insertStep("p-2", "deploy", {
        critical: true,
        status: options.status ?? (options.check === true ? "blocked" : "failed"),
        ...(options.exitCode === undefined ? {} : { exitCode: options.exitCode }),
        ...(options.noRetryCode === undefined ? {} : { noRetryCode: options.noRetryCode }),
        ...(options.errorTag === undefined ? {} : { errorTag: options.errorTag }),
        ...(options.error === undefined ? {} : { error: options.error }),
      });
      yield* insertStep("p-2", "test", { status: options.check === true ? "failed" : "passed" });
    });

  it.effect(
    "says how far the deploy is behind, and reruns the head's failed deploy once its backoff passed",
    () => {
      const { reruns, services } = fakes();

      return Effect.gen(function* () {
        yield* failedHead();
        const behind = { commits: 1, since: 10_000 };
        expect(yield* converge(project, hour + 1)).toEqual({
          head: "m2",
          revision: "m1",
          behind,
          stalled: true,
          retry: { runId: "p-2", at: hour + backoff(1), attempt: 1 },
        });
        expect(reruns).toEqual([]);
        expect(yield* converge(project, hour + backoff(1))).toEqual({
          head: "m2",
          revision: "m1",
          behind,
          stalled: true,
          retry: null,
        });
        expect(reruns).toEqual(["p-2"]);

        // The rerun failed too: the next waits twice as long.
        yield* insertRun("p-3", {
          at: 2 * hour,
          branch: "main",
          sha: "m2",
          status: "failed",
          planned: true,
        });
        yield* insertStep("p-3", "deploy", { critical: true, status: "failed" });
        expect((yield* converge(project, 2 * hour + 1))?.retry).toEqual({
          runId: "p-3",
          at: 2 * hour + backoff(2),
          attempt: 2,
        });
        // Its rerun errored before it planned: the next repeats p-3, which ran.
        yield* insertRun("p-4", { at: 3 * hour, branch: "main", sha: "m2", status: "errored" });
        expect((yield* converge(project, 3 * hour + 1))?.retry).toEqual({
          runId: "p-3",
          at: 3 * hour + backoff(3),
          attempt: 3,
        });
        expect(backoff(2)).toBe(20 * 60_000);
        expect(backoff(10)).toBe(6 * hour);
      }).pipe(Effect.provide(Layer.merge(layer, services)));
    },
  );

  it.effect("counts each time a rerun ran the head's run again in place as an attempt", () => {
    const { services } = fakes();

    return Effect.gen(function* () {
      yield* failedHead();
      const sql = yield* SqlClient.SqlClient;
      // Two reruns in place, after which p-2 failed again: the next waits as long as for a third failed run.
      yield* sql`update runs set retries = 2, finished_at = ${2 * hour} where id = 'p-2'`;
      expect((yield* converge(project, 2 * hour + 1))?.retry).toEqual({
        runId: "p-2",
        at: 2 * hour + backoff(3),
        attempt: 3,
      });
    }).pipe(Effect.provide(Layer.merge(layer, services)));
  });

  it.effect(
    "reruns no older failed run of the head while one that ran again in place still runs",
    () => {
      const { reruns, services } = fakes();

      return Effect.gen(function* () {
        yield* failedHead();
        const sql = yield* SqlClient.SqlClient;
        // p-3 errored before it planned, so p-2 was rerun in place and runs again.
        yield* sql`update runs set status = 'running', finished_at = null, retries = 1 where id = 'p-2'`;
        yield* insertRun("p-3", { at: 2 * hour, branch: "main", sha: "m2", status: "errored" });
        expect(yield* converge(project, 10 * hour)).toMatchObject({ stalled: false, retry: null });
        expect(reruns).toEqual([]);
      }).pipe(Effect.provide(Layer.merge(layer, services)));
    },
  );

  it.effect(
    "tells a merge's pull request it shipped when its failed run passed once it ran again in place",
    () => {
      const { comments, services } = fakes();

      return Effect.gen(function* () {
        yield* pullRun;
        yield* insertRun("p-1", {
          at: 1,
          branch: "main",
          sha: "m1",
          status: "failed",
          planned: true,
        });
        yield* insertStep("p-1", "deploy", { status: "failed" });
        yield* tick(10);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`update runs set status = 'passed', finished_at = 20, retries = 1 where id = 'p-1'`;
        yield* tick(30);
        expect(comments.at(-1)?.body).toBe(
          "**Shipped.** [run 1](http://calder.test/#/run/p-1) passed with this merge when it ran again.",
        );
      }).pipe(Effect.provide(Layer.merge(layer, services)));
    },
  );

  it.effect(
    "waits its backoff from the try that ended last, also when that is an older one that ran again in place",
    () => {
      const { services } = fakes();

      return Effect.gen(function* () {
        yield* failedHead();
        const sql = yield* SqlClient.SqlClient;
        yield* insertRun("p-3", { at: 2 * hour, branch: "main", sha: "m2", status: "errored" });
        // p-3 errored before it planned; p-2 then ran again in place and failed at 3h.
        yield* sql`update runs set retries = 1, finished_at = ${3 * hour} where id = 'p-2'`;
        expect((yield* converge(project, 3 * hour + 1))?.retry).toEqual({
          runId: "p-2",
          at: 3 * hour + backoff(3),
          attempt: 3,
        });
      }).pipe(Effect.provide(Layer.merge(layer, services)));
    },
  );

  it.effect("leaves a failed check and a project that opts out to people", () => {
    const { reruns, services } = fakes();

    return Effect.gen(function* () {
      yield* failedHead({ check: true });
      expect((yield* converge(project, 10 * hour))?.retry).toBeNull();
      expect(yield* converge({ ...project, retryDeploys: false }, 10 * hour)).toMatchObject({
        retry: null,
        behind: { commits: 1 },
      });
      expect(reruns).toEqual([]);
    }).pipe(Effect.provide(Layer.merge(layer, services)));
  });

  it.effect(
    "leaves a deploy that failed with its noRetryCode to people, unless another deploy step failed otherwise",
    () => {
      const { reruns, services } = fakes();

      /** What converge says once the head's deploy failed with `exitCode`, and with `other` another deploy step too. */
      const after = (exitCode: number, other = false) =>
        Effect.gen(function* () {
          yield* failedHead({ exitCode, noRetryCode: 6 });

          if (other)
            yield* insertStep("p-2", "play", { critical: true, status: "failed", exitCode: 1 });

          return yield* converge(project, 10 * hour);
        }).pipe(Effect.provide(Layer.merge(layer, services)));

      return Effect.gen(function* () {
        expect(yield* after(6)).toMatchObject({ stalled: true, retry: null });
        expect(reruns).toEqual([]);
        expect(yield* after(10)).toMatchObject({ retry: null });
        expect(yield* after(6, true)).toMatchObject({ retry: null });
        expect(reruns).toEqual(["p-2", "p-2"]);
      });
    },
  );

  it.effect.each(["DeployFailed", "DeployRefused"])(
    "leaves a host deploy that ended with %s to people",
    (tag) => {
      const { reruns, services } = fakes();

      return Effect.gen(function* () {
        yield* failedHead({ errorTag: tag });
        expect(yield* converge(project, 10 * hour)).toMatchObject({ stalled: true, retry: null });
        expect(reruns).toEqual([]);
      }).pipe(Effect.provide(Layer.merge(layer, services)));
    },
  );

  it.effect.each([
    ["died", []],
    ["failed", ["p-2"]],
  ] as const)(
    "leaves a deploy whose worker died for a secret its project lacks to people, not one that %s quoting it (reruns %j)",
    ([status, rerun]) => {
      const { reruns, services } = fakes();

      return Effect.gen(function* () {
        // As hummel's testflight died, 108 reruns in 9 days.
        yield* failedHead({
          status,
          errorTag: status === "died" ? "Died" : "Failed",
          error:
            'Error: testflight needs the secret "app-store-connect", but project hummel has none by that name ' +
            "(the NixOS module's vps.services.calder.projects.hummel.secrets)\n" +
            "    at <anonymous> (/nix/store/calder/lib/calder/packages/calder/src/worker/Steps.ts:1303:13)",
        });
        yield* converge(project, 10 * hour);
        expect(reruns).toEqual(rerun);
      }).pipe(Effect.provide(Layer.merge(layer, services)));
    },
  );

  it.effect("counts a nightly that passed at the head as deployed only when it deploys", () => {
    const { services } = fakes();

    return Effect.gen(function* () {
      yield* failedHead();
      yield* insertRun("p-3", {
        at: 2 * hour,
        branch: "main",
        sha: "m2",
        planned: true,
        event: '{"_tag":"Schedule","cron":"0 3 * * *"}',
      });
      yield* insertStep("p-3", "test");
      expect(yield* converge(project, 2 * hour)).toMatchObject({
        revision: "m1",
        behind: { commits: 1 },
      });
      yield* insertRun("p-4", {
        at: 3 * hour,
        branch: "main",
        sha: "m2",
        planned: true,
        event: '{"_tag":"Schedule","cron":"0 * * * *"}',
      });
      yield* insertStep("p-4", "deploy", { critical: true });
      expect(yield* converge(project, 3 * hour)).toEqual({
        head: "m2",
        revision: "m2",
        behind: null,
        stalled: false,
        retry: null,
      });
    }).pipe(Effect.provide(Layer.merge(layer, services)));
  });

  it.effect("counts no run as deployed whose deploy gave way to a newer one that failed", () => {
    const { services } = fakes();

    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* failedHead();
      // Between the deployed m1 and the head, whose deploy failed.
      yield* insertRun("p-9", { at: 1.5 * hour, branch: "main", sha: "m1b", planned: true });
      yield* insertStep("p-9", "deploy", { status: "skipped", critical: true });
      yield* sql`update runs set gave_way = 1 where id = 'p-9'`;
      expect(yield* converge(project, 2 * hour)).toMatchObject({ revision: "m1" });
      // One that had nothing to deploy counts.
      yield* sql`update runs set gave_way = null where id = 'p-9'`;
      expect(yield* converge(project, 2 * hour)).toMatchObject({ revision: "m1b" });
    }).pipe(Effect.provide(Layer.merge(layer, services)));
  });

  it.effect("says a deploy that is still running isn't stalled", () => {
    const { services } = fakes();

    return Effect.gen(function* () {
      yield* insertRun("p-1", { at: 1, branch: "main", sha: "m1", planned: true });
      yield* insertStep("p-1", "deploy", { critical: true });
      yield* insertRun("p-2", {
        at: 2,
        branch: "main",
        sha: "m2",
        status: "running",
        planned: true,
      });
      yield* insertStep("p-2", "deploy", { critical: true, status: "running" });
      expect(yield* converge(project, 3)).toMatchObject({
        stalled: false,
        retry: null,
        behind: { commits: 1 },
      });
    }).pipe(Effect.provide(Layer.merge(layer, services)));
  });

  it.effect("says nothing for a project whose pushes don't deploy", () => {
    const { services } = fakes();

    return Effect.gen(function* () {
      yield* insertRun("p-1", { at: 1, branch: "main", sha: "m1", planned: true });
      yield* insertStep("p-1", "test");
      expect(yield* converge(project, 2)).toBeNull();
    }).pipe(Effect.provide(Layer.merge(layer, services)));
  });
});
