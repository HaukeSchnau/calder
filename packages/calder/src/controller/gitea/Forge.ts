import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Config } from "#/controller/Config.ts";
import { Hosting } from "#/controller/Forge.ts";
import * as Gitea from "#/controller/Gitea.ts";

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
    const base = config.gitea.url.replace(/\/$/, "");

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
            // What `calder check` pushed (Check.ts `gitRef`).
            "+refs/calder/check/*:refs/calder/check/*",
          ],
        }),
      urls: (repo) => urls(config.gitea.url, repo),
    };
  }),
);
