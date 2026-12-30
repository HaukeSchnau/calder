import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClientError from "effect/http/HttpClientError";
import { Config } from "#/controller/Config.ts";
import { Hosting, Moved, NoBranch, Pulls } from "#/controller/Forge.ts";
import * as Gitea from "#/controller/Gitea.ts";
import { Statuses } from "#/controller/Statuses.ts";

const found = ({ repo, defaultBranch }: Gitea.Found) => ({
  repo,
  name: repo.slice(repo.indexOf("/") + 1),
  defaultBranch,
});

/** The URLs a flake input names a repository of the forge with: `git+ssh` and `git+https`. */
export const urls = (forge: string, repo: string) => {
  const base = forge.replace(/\/$/, "");

  return [`ssh://git@${new URL(base).host}/${repo}.git`, `${base}/${repo}.git`];
};

export const hosting = Layer.effect(Hosting)(
  Effect.gen(function* () {
    const gitea = yield* Gitea.Gitea;
    const config = yield* Config;
    // Forges.ts builds this only with a Gitea.
    const url = config.gitea!.url;
    const base = url.replace(/\/$/, "");

    const access = (repo: string) => ({
      url: `${base}/${repo}.git`,
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: `Authorization: token ${config.giteaToken}`,
        GIT_TERMINAL_PROMPT: "0",
      },
    });

    return {
      repos: Effect.forEach(config.owners, (owner) => gitea.repos(owner)).pipe(
        Effect.map((lists) => lists.flat().map(found)),
      ),
      offered: (repo) =>
        Effect.gen(function* () {
          // Gitea's webhook tells of every owner's repositories: one Calder doesn't serve costs no request.
          if (!config.owners.includes(repo.split("/")[0]!)) return undefined;
          const now = yield* gitea.repo(repo);

          return now?.repo.toLowerCase() === repo.toLowerCase() ? found(now) : undefined;
        }),
      nameNow: (repo) =>
        Effect.flatMap(gitea.repo(repo), (now) =>
          now === undefined
            ? Effect.die(
                new Error(`Gitea has no repository ${repo}, or shows it to Calder no more`),
              )
            : Effect.succeed(now.repo),
        ),
      head: (repo, branch) =>
        gitea.head(repo, branch).pipe(
          Effect.catchDefect((defect) =>
            Gitea.missing(defect)
              ? // Gitea answers the same for a repository it doesn't have, or doesn't show the bot.
                Effect.flatMap(gitea.repo(repo), (now) =>
                  Effect.die(
                    now === undefined
                      ? defect
                      : NoBranch.make({ message: `${repo} has no branch ${branch}` }),
                  ),
                )
              : Effect.die(defect),
          ),
        ),
      carriesPipeline: (repo, ref) => gitea.hasFile(repo, ref, ".calder/ci.ts"),
      remote: (repo) =>
        Effect.succeed({
          ...access(repo),
          refs: [
            "+refs/heads/*:refs/heads/*",
            "+refs/pull/*/head:refs/pull/*/head",
            // What `calder check` pushed (Check.ts `gitRef`).
            "+refs/calder/check/*:refs/calder/check/*",
          ],
        }),
      push: (repo) => Effect.succeed(access(repo)),
      address: (repo) => repo,
      urls: (repo) => urls(url, repo),
    };
  }),
);

/** Gitea answers a POST at a renamed repository's old name so. A temporary redirect is a proxy's, and passes. */
const movedForGood = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "StatusCodeError" &&
  error.reason.request.method === "POST" &&
  (error.reason.response.status === 301 || error.reason.response.status === 308);

export const pulls = Layer.effect(Pulls)(
  Effect.gen(function* () {
    const gitea = yield* Gitea.Gitea;
    const statuses = yield* Statuses;

    return {
      get: (repo, number) => gitea.pull(repo, number),
      open: (repo) => gitea.openPulls(repo),
      closedSince: (repo, since) => gitea.closedPulls(repo, since),
      comment: (repo, number, markdown, existing) =>
        gitea.comment(repo, number, markdown, existing === null ? null : Number(existing)).pipe(
          Effect.map(String),
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);

            return movedForGood(error)
              ? Effect.die(Moved.make({ message: (error as Error).message }))
              : Effect.failCause(cause);
          }),
        ),
      land: (repo, pull) =>
        Effect.gen(function* () {
          // Gitea checks the head as it merges, but takes whatever base the pull request has by then.
          if ((yield* gitea.pull(repo, pull.number)).base !== pull.base) return false;

          // Where the base requires the run's result, Gitea refuses the merge until it has it.
          if (yield* statuses.unsent(repo, pull.sha)) return false;

          yield* gitea
            .mergePull(repo, pull.number, pull.sha)
            .pipe(Effect.mapError((message) => `Gitea refused the merge: ${message}`));

          return true;
        }),
      landed: () => Effect.void,
    };
  }),
);
