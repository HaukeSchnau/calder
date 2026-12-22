import * as Effect from "effect/Effect";
import { Config } from "#/controller/Config.ts";
import type { Found, HostingOf, PullHead, PullsOf, TangledRepo } from "#/controller/Forge.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { Knot, type Manifest, type Ticket } from "./Knot.ts";

/** Whether a round's code is the repository's own: it comes from a branch of it. */
export const isOwn = (repo: TangledRepo, ticket: Ticket) => ticket.round.source?.repo === repo;

/**
 * Where a pull request's code is. While the repository has its source branch, that is the branch's tip, which a
 * round follows (Rounds.ts); otherwise the newest round's head.
 */
export const headOf = (
  repo: TangledRepo,
  ticket: Ticket,
  branches: ReadonlyMap<string, string>,
): PullHead => {
  const branch = isOwn(repo, ticket) ? ticket.round.source?.branch : undefined;
  const tip = branch === undefined ? undefined : branches.get(branch);

  return {
    number: ticket.number,
    base: ticket.targetBranch,
    head: branch === undefined || tip === undefined ? `refs/pull/${ticket.number}/head` : branch,
    sha: tip ?? ticket.round.head,
    fork: branch === undefined,
  };
};

export const hosting = Effect.gen(function* () {
  const { tangled } = yield* Config;
  const knot = yield* Knot;

  const found = (repo: TangledRepo, manifest: Manifest): Found => ({
    repo,
    name: manifest.name,
    defaultBranch: manifest.defaultBranch,
    offered:
      tangled !== null &&
      manifest.spindle === tangled.spindle &&
      tangled.owners.includes(manifest.owner),
  });

  const describe = (repo: TangledRepo) =>
    Effect.map(knot.manifest(repo), (m) => (m === undefined ? undefined : found(repo, m)));

  return {
    repos: Effect.gen(function* () {
      const all = yield* Effect.forEach((yield* knot.revisions).keys(), describe, {
        concurrency: 4,
      });

      return all.filter((f): f is Found => f?.offered === true);
    }),
    describe: (repo) => describe(repo),
    head: (repo, branch) =>
      Effect.flatMap(knot.branches(repo), (branches) => {
        const tip = branches.get(branch);

        return tip === undefined
          ? Effect.die(new Error(`${repo} has no branch ${branch}`))
          : Effect.succeed(tip);
      }),
    carriesPipeline: (repo, ref) => knot.hasFile(repo, ref, ".calder/ci.ts"),
    remote: (repo, access) =>
      Effect.gen(function* () {
        const manifest = yield* knot.manifest(repo);

        const token =
          access === "write" || manifest?.visibility === "private"
            ? yield* knot.gitToken(repo)
            : undefined;

        // The branches bring the rest.
        const foreign = (yield* knot.tickets(repo)).filter(
          (t) => t.state === "open" && !isOwn(repo, t),
        );

        return {
          url: `${tangled?.knot}/${repo}`,
          env: {
            GIT_TERMINAL_PROMPT: "0",
            ...(token === undefined
              ? {}
              : {
                  GIT_CONFIG_COUNT: "1",
                  GIT_CONFIG_KEY_0: "http.extraHeader",
                  GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
                }),
          },
          refs: ["+refs/heads/*:refs/heads/*", "+refs/calder/check/*:refs/calder/check/*"],
          commits: foreign.map((t) => `+${t.round.head}:refs/pull/${t.number}/head`),
        };
      }),
    urls: (repo) => (tangled?.remotes ?? []).map((url) => `${url}/${repo}`),
  } satisfies HostingOf<TangledRepo>;
});

export const pulls = Effect.gen(function* () {
  const knot = yield* Knot;
  const mirror = yield* Mirror;

  const landed: PullsOf<TangledRepo>["landed"] = (project, pull) =>
    Effect.flatMap(knot.ticket(project.repo, pull.number), (ticket) =>
      knot.complete(project.repo, ticket),
    );

  return {
    get: (project, number) =>
      Effect.gen(function* () {
        const repo = project.repo;
        const ticket = yield* knot.ticket(repo, number);

        return {
          ...headOf(repo, ticket, yield* knot.branches(repo)),
          title: ticket.title,
          state: ticket.state === "completed" ? "merged" : ticket.state,
        };
      }),
    open: (project) =>
      Effect.gen(function* () {
        const repo = project.repo;
        const branches = yield* knot.branches(repo);

        return (yield* knot.tickets(repo))
          .filter((t) => t.state === "open")
          .map((t) => headOf(repo, t, branches));
      }),
    closedSince: (project, since) =>
      Effect.gen(function* () {
        const repo = project.repo;
        const branches = yield* knot.branches(repo);

        const closings = yield* Effect.forEach(
          (yield* knot.tickets(repo)).filter((t) => t.state !== "open"),
          (t) =>
            Effect.map(knot.closedAt(repo, t), (closedAt) => {
              const { number, base, head } = headOf(repo, t, branches);

              return { number, base, head: t.round.source?.branch ?? head, closedAt };
            }),
          { concurrency: 4 },
        );

        return closings
          .filter((c) => c.closedAt >= since)
          .toSorted((a, b) => b.closedAt - a.closedAt);
      }),
    comment: (project, number, markdown, existing) =>
      knot.comment(project.repo, number, markdown, existing),
    land: (project, pull) =>
      Effect.gen(function* () {
        const branches = yield* knot.branches(project.repo);
        const base = branches.get(pull.base);

        if (base === undefined) return yield* Effect.fail(`${pull.base} is gone`);

        // The caller fetched both before it asked; the push below only lands on this base.
        const merge = yield* mirror
          .join(
            project.name,
            base,
            pull.sha,
            `Merge pull request '${pull.title}' (#${pull.number}) from ${pull.head} into ${pull.base}`,
          )
          .pipe(Effect.orDie);

        yield* mirror
          .push(project.name, merge, `refs/heads/${pull.base}`, { lease: base })
          .pipe(Effect.mapError((e) => e.message));
        yield* landed(project, pull);
      }),
    landed,
  } satisfies PullsOf<TangledRepo>;
});
