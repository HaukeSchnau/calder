import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { Repo } from "#/controller/Forge.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Knot from "#/controller/tangled/Knot.ts";
import * as Spindle from "#/controller/tangled/Spindle.ts";
import { Watch } from "#/controller/tangled/Watch.ts";
import { config } from "./config.ts";
import * as knots from "./knot.ts";

const { satori, org } = knots;

export const hidden = "did:plc:hiddenhiddenhiddenhidden";
export const unknown = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

const project = (name: string, repo: Repo): Project => ({
  name,
  repo,
  defaultBranch: "main",
  targets: null,
  secrets: {},
});

/**
 * The routes of the public listener over a journal in which Calder has Satori, a private repository of the same members and one
 * of Gitea's. `waits` counts how often it waited for the knot's next list of public repositories.
 */
export const spindle = (account: Parameters<typeof config>[0]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rung: Array<string> = [];
    const waits: Array<string> = [];
    const listed = new Set<string>([satori]);
    const knot = knots.make();
    knot.fork(hidden, org);
    knot.hides(hidden);

    for (const [name, repo] of [
      ["satori", "schnau/Satori"],
      ["satori", satori],
      ["hidden", hidden],
      ["gitea", "schnau/gitea"],
    ])
      yield* sql`insert into project_repos (project, repo, since, private_until) values (${name}, ${repo},
      ${repo === satori ? 100 : 0}, ${repo === hidden ? Number.MAX_SAFE_INTEGER : null})`;

    const routes = Spindle.routes.pipe(
      Layer.provide(Layer.fresh(Knot.layer)),
      Layer.provide([
        config({ ...account, publicUrl: "https://calder.test/app/" }),
        knot.client,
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
          fresh: Effect.sync(() => void waits.push("wait")),
          isPublic: (repo) => listed.has(repo),
        }),
      ]),
    );

    return { routes, rung, waits, knot, listed };
  });
