import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as HttpClientError from "effect/http/HttpClientError";
import { Config } from "#/controller/Config.ts";
import {
  type Found,
  type GiteaRepo,
  type HostingOf,
  Moved,
  type PullsOf,
} from "#/controller/Forge.ts";
import { Gitea } from "#/controller/Gitea.ts";

export const hosting = Effect.gen(function* () {
  const gitea = yield* Gitea;
  const config = yield* Config;
  const base = config.gitea.url.replace(/\/$/, "");

  const found = (repo: string, defaultBranch: string): Found => {
    const [owner = "", name = ""] = repo.split("/");

    return {
      repo: `${owner}/${name}`,
      name,
      defaultBranch,
      offered: config.owners.includes(owner),
    };
  };

  return {
    repos: Effect.suspend(() => Effect.forEach(config.owners, (owner) => gitea.repos(owner))).pipe(
      Effect.map((lists) => lists.flat().map((r) => found(r.repo, r.defaultBranch))),
    ),
    // One GET of `/repos/<repo>` in the client answers both, and `undefined` for a 404.
    describe: (repo) =>
      Effect.gen(function* () {
        const name = yield* gitea.fullName(repo);
        const owner = name.split("/")[0]!;
        const listed = config.owners.includes(owner) ? yield* gitea.repos(owner) : [];
        const same = listed.find((r) => r.repo.toLowerCase() === name.toLowerCase());

        return found(name, same?.defaultBranch ?? "main");
      }),
    head: (repo, branch) => gitea.head(repo, branch),
    carriesPipeline: (repo, ref) => gitea.hasFile(repo, ref, ".calder/ci.ts"),
    remote: (repo) =>
      Effect.succeed({
        url: `${base}/${repo}.git`,
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: `Authorization: token ${config.giteaToken}`,
          GIT_TERMINAL_PROMPT: "0",
        },
        refs: [
          "+refs/heads/*:refs/heads/*",
          "+refs/pull/*/head:refs/pull/*/head",
          "+refs/calder/check/*:refs/calder/check/*",
        ],
        commits: [],
      }),
    urls: (repo) => [`ssh://git@${new URL(base).host}/${repo}.git`, `${base}/${repo}.git`],
  } satisfies HostingOf<GiteaRepo>;
});

export const pulls = Effect.gen(function* () {
  const gitea = yield* Gitea;

  /** Gitea's answer to a POST at a repository's old name (Gitea.ts `movedTo`). */
  const moved = (cause: Cause.Cause<never>) => {
    const error = Cause.squash(cause);

    return HttpClientError.isHttpClientError(error) &&
      error.reason._tag === "StatusCodeError" &&
      error.reason.request.method === "POST" &&
      (error.reason.response.status === 301 || error.reason.response.status === 308)
      ? Effect.die(Moved.make({ to: error.reason.response.headers.location ?? "elsewhere" }))
      : Effect.failCause(cause);
  };

  return {
    get: (project, number) =>
      Effect.map(
        Effect.all([
          gitea.pull(project.repo, number), // The same GET answers both; the client asks for the title on its own today.
          gitea
            .pullTitle(project.repo, number)
            .pipe(Effect.catchDefect(() => Effect.succeed(null))),
        ]),
        ([p, title]) => ({
          number,
          title: title ?? "",
          state: p.merged ? "merged" : p.open ? "open" : "closed",
          base: p.base,
          head: p.head,
          sha: p.sha,
          fork: p.fork,
        }),
      ),
    open: (project) => gitea.openPulls(project.repo),
    closedSince: (project, since) => gitea.closedPulls(project.repo, since),
    comment: (project, number, markdown, existing) =>
      gitea
        .comment(project.repo, number, markdown, existing === null ? null : Number(existing))
        .pipe(Effect.map(String), Effect.catchCause(moved)),
    land: (project, pull) => gitea.mergePull(project.repo, pull.number, pull.sha),
    // Gitea closes a pull request whose head its base holds on its own (autodetect_manual_merge).
    landed: () => Effect.void,
  } satisfies PullsOf<GiteaRepo>;
});
