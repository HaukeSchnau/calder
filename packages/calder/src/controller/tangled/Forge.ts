import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Config } from "#/controller/Config.ts";
import { type Found, Hosting, isTangled, NoBranch, type Pull, Pulls } from "#/controller/Forge.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { Projects } from "#/controller/Projects.ts";
import { Knot, type Manifest, type Refs, type Ticket } from "./Knot.ts";

/**
 * Whether Calder may run a pull request: the repository's owner or a collaborator (`trusted`) submitted its
 * newest round. Anyone with an account may submit one to a public repository. The knot dates rounds to the
 * second, so where several share the newest one's, all of them have to be theirs.
 */
const isOffered = (ticket: Ticket, trusted: ReadonlySet<string>) =>
  ticket.rounds
    .filter((round) => round.at === ticket.rounds.at(-1)?.at)
    .every((round) => round.by !== undefined && trusted.has(round.by));

/**
 * A ticket as Calder's pull request. While the repository has the branch it comes from, its head is that
 * branch's tip: a push moves the branch, and a round only once someone submits one. A fork's branch may be
 * named like one of the repository's, so only the repository's own counts.
 */
export const pullOf = (
  repo: string,
  ticket: Ticket,
  refs: Refs,
  trusted: ReadonlySet<string>,
): Pull => {
  const round = ticket.rounds.at(-1)!;
  const own = round.source?.repo === repo;
  const tip = own ? refs.branches.get(round.source.branch) : undefined;

  return {
    number: ticket.number,
    title: ticket.title,
    state: ticket.state === "completed" ? "merged" : ticket.state,
    draft: false,
    base: ticket.targetBranch,
    head: own && tip !== undefined ? round.source.branch : `refs/pull/${ticket.number}/head`,
    sha: tip ?? round.head,
    fork: !own,
    offered: isOffered(ticket, trusted),
  };
};

const gone = (repo: string) =>
  Effect.die(new Error(`the knot has no repository ${repo}, or shows it to Calder no more`));

/** The repository's owner and collaborators. */
const trustedOf = (knot: Knot["Service"], repo: string) =>
  Effect.all([knot.manifest(repo), knot.collaborators(repo)], { concurrency: 2 }).pipe(
    Effect.flatMap(([manifest, collaborators]) =>
      manifest === undefined
        ? gone(repo)
        : Effect.succeed(new Set([manifest.owner, ...collaborators])),
    ),
  );

/** Calder's account on the knot, for what it writes to the repository. */
const botOf = (knot: Knot["Service"], repo: string) =>
  knot.bot === null
    ? Effect.die(new Error(`Calder has no account to write to ${repo} with`))
    : Effect.succeed(knot.bot);

const refsOf = (knot: Knot["Service"], repo: string) =>
  knot.refs(repo).pipe(
    Effect.filterOrElse(
      (refs) => refs !== undefined,
      () => gone(repo),
    ),
  );

/** Every pull request the repository ever had, each with its ticket. */
const pullsOf = (knot: Knot["Service"], repo: string) =>
  Effect.all([knot.tickets(repo), refsOf(knot, repo), trustedOf(knot, repo)], {
    concurrency: "unbounded",
  }).pipe(
    Effect.map(([tickets, refs, trusted]) =>
      tickets.map((ticket) => ({ ticket, trusted, pull: pullOf(repo, ticket, refs, trusted) })),
    ),
  );

/**
 * The pull requests that Calder's account submits a round of, since a push moved their branch past the newest
 * one. Its rounds count as trusted (`isOffered`), so they must bring in no code that wasn't: only a branch of
 * the repository itself, which none but the owner and collaborators push, and only while a pull request is
 * theirs already. One a stranger submitted stays the stranger's, whatever branch it names.
 */
export const behind = (knot: Knot["Service"], repo: string) =>
  Effect.map(pullsOf(knot, repo), (all) =>
    all.flatMap(({ ticket, pull }) =>
      pull.state === "open" && pull.offered && !pull.fork && pull.sha !== ticket.rounds.at(-1)?.head
        ? [pull]
        : [],
    ),
  );

const Identity = Schema.Struct({ alsoKnownAs: Schema.Array(Schema.String) });

/** The handle an account has now, by its DID document. */
const handleOf = (http: HttpClient.HttpClient, account: string) =>
  http
    .get(
      account.startsWith("did:web:")
        ? `https://${account.slice("did:web:".length)}/.well-known/did.json`
        : `https://plc.directory/${account}`,
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Identity)),
      Effect.timeout("10 seconds"),
      Effect.map(({ alsoKnownAs }) =>
        alsoKnownAs.find((name) => name.startsWith("at://"))?.slice("at://".length),
      ),
    );

export const hosting = Layer.effect(Hosting)(
  Effect.gen(function* () {
    const { tangled } = yield* Config;

    if (tangled === null) return yield* Effect.die(new Error("no knot is configured"));
    const knot = yield* Knot;
    const http = yield* HttpClient.HttpClient;
    const base = tangled.knot.replace(/\/$/, "");
    /** The owners' handles by their DIDs, and what each repository's manifest said last. */
    const handles = new Map<string, string | undefined>();
    const manifests = new Map<string, Manifest>();

    // In the background, since the directory of DIDs is somebody else's and only `address` needs it.
    yield* Effect.forEach(
      tangled.owners,
      (owner) =>
        handleOf(http, owner).pipe(
          Effect.tap((handle) => Effect.sync(() => handles.set(owner, handle))),
          Effect.as("1 hour" as const),
          Effect.catchCause((cause) =>
            Effect.logWarning(`looking up the handle of ${owner} failed`, cause).pipe(
              Effect.as("5 minutes" as const),
            ),
          ),
          Effect.flatMap(Effect.sleep),
          Effect.forever,
          Effect.forkScoped,
        ),
      { discard: true },
    );

    const offered = (repo: string): Effect.Effect<Found | undefined> =>
      Effect.gen(function* () {
        if (!isTangled(repo)) return undefined;
        const manifest = yield* knot.manifest(repo);

        if (manifest !== undefined) manifests.set(repo, manifest);

        // Anyone may fork a repository or name one like it, and may name Calder as its spindle.
        if (
          manifest === undefined ||
          manifest.spindle !== tangled.spindle ||
          !tangled.owners.includes(manifest.owner)
        )
          return undefined;
        const refs = yield* knot.refs(repo);

        return refs === undefined
          ? undefined
          : { repo, name: manifest.name, defaultBranch: refs.defaultBranch };
      });

    /** How git reaches the repository, as anyone or with a token of Calder's account. */
    const access = (repo: string, token: string | undefined) => ({
      url: `${base}/${repo}`,
      env: {
        ...(token === undefined
          ? {}
          : {
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "http.extraHeader",
              GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}`,
            }),
        GIT_TERMINAL_PROMPT: "0",
      },
    });

    return {
      repos: knot.repos.pipe(
        Effect.flatMap((repos) => Effect.forEach(repos.keys(), offered, { concurrency: 4 })),
        Effect.map((all) => all.filter((found) => found !== undefined)),
      ),
      offered,
      // Its DID stays whatever it is called and whoever owns it.
      nameNow: (repo) => Effect.succeed(repo),
      head: (repo, branch) =>
        Effect.flatMap(refsOf(knot, repo), ({ branches }) => {
          const tip = branches.get(branch);

          return tip === undefined
            ? Effect.die(NoBranch.make({ message: `${repo} has no branch ${branch}` }))
            : Effect.succeed(tip);
        }),
      carriesPipeline: (repo, ref) => knot.hasFile(repo, ref, ".calder/ci.ts"),
      remote: (repo) =>
        Effect.gen(function* () {
          const all = yield* pullsOf(knot, repo);
          const token = yield* knot.fetchToken(repo);

          return {
            ...access(repo, token),
            refs: [
              "+refs/heads/*:refs/heads/*",
              // What `calder check` pushed (Check.ts `gitRef`).
              "+refs/calder/check/*:refs/calder/check/*",
              // The knot has no refs for pull requests' heads, but gives out their commits by id. The branches
              // bring the rest, and code Calder won't run it doesn't fetch.
              ...all.flatMap(({ pull }) =>
                pull.state === "open" && pull.offered && pull.head.startsWith("refs/")
                  ? [`+${pull.sha}:${pull.head}`]
                  : [],
              ),
            ],
          };
        }),
      push: (repo) =>
        botOf(knot, repo).pipe(
          Effect.flatMap((bot) => bot.gitToken(repo)),
          Effect.orDie,
          Effect.map((token) => access(repo, token)),
        ),
      address: (repo) => {
        const { owner = "", name } = manifests.get(repo) ?? {};
        const handle = handles.get(owner);

        return handle === undefined ? undefined : `${handle}/${name}`;
      },
      urls: (repo) => [`${base}/${repo}`],
    };
  }),
);

export const pulls = Layer.effect(Pulls)(
  Effect.gen(function* () {
    const knot = yield* Knot;
    const mirror = yield* Mirror;
    const projects = yield* Projects;

    const get = (repo: string, number: number) =>
      Effect.flatMap(pullsOf(knot, repo), (all) => {
        const found = all.find(({ pull }) => pull.number === number);

        return found === undefined
          ? Effect.die(new Error(`${repo} has no pull request #${number}`))
          : Effect.succeed(found.pull);
      });

    /** When Calder first saw each closed pull request closed, by repository and number. */
    const closed = new Map<string, number>();

    return {
      get,
      open: (repo) =>
        Effect.map(pullsOf(knot, repo), (all) =>
          all.flatMap(({ pull }) => (pull.state === "open" ? [pull] : [])),
        ),
      closedSince: (repo, since) =>
        Effect.gen(function* () {
          const all = yield* pullsOf(knot, repo);

          const closings = yield* Effect.forEach(
            // One that no trusted account ever submitted a round to never ran, so its closing starts nothing,
            // and asking when it closed would let strangers make Calder ask as often as they like.
            all.filter(({ ticket, trusted }) =>
              ticket.rounds.some(({ by }) => by !== undefined && trusted.has(by)),
            ),
            ({ ticket, pull }) =>
              Effect.gen(function* () {
                const key = `${repo}#${pull.number}`;

                if (pull.state === "open") {
                  closed.delete(key);

                  return [];
                }

                // The knot says when a ticket last changed, which a label on a closed one moves too. The first
                // answer is the closing's, or after a restart the last change's, whose run is then one more.
                const closedAt = closed.get(key) ?? (yield* knot.changedAt(repo, pull.number));
                closed.set(key, closedAt);

                return [
                  {
                    number: pull.number,
                    base: pull.base,
                    head: ticket.rounds.at(-1)?.source?.branch ?? pull.head,
                    closedAt,
                  },
                ];
              }),
            { concurrency: 4 },
          );

          return closings
            .flat()
            .filter(({ closedAt }) => closedAt >= since)
            .toSorted((a, b) => b.closedAt - a.closedAt);
        }),
      comment: (repo, number, markdown, existing) =>
        botOf(knot, repo).pipe(
          Effect.flatMap((bot) => bot.comment(repo, number, markdown, existing)),
          Effect.orDie,
        ),
      land: (repo, pull) =>
        Effect.gen(function* () {
          const project = projects.all().find((p) => p.repo === repo);

          if (project === undefined)
            return yield* Effect.die(new Error(`no project has the repository ${repo}`));
          const tip = Effect.map(refsOf(knot, repo), ({ branches }) => branches.get(pull.base));
          const base = yield* tip;
          const now = yield* get(repo, pull.number);

          // The push below only checks the base, so this is the last look at who submitted what.
          if (
            base === undefined ||
            now.state !== "open" ||
            !now.offered ||
            now.base !== pull.base ||
            now.sha !== pull.sha ||
            !(yield* mirror.contains(project.name, pull.sha, base))
          )
            return false;

          const merge = yield* mirror
            .join(
              project.name,
              base,
              pull.sha,
              `Merge pull request '${pull.title}' (#${pull.number}) from ${pull.head} into ${pull.base}`,
            )
            .pipe(Effect.orDie);

          const refused = yield* mirror
            .push(project.name, merge, `refs/heads/${pull.base}`, { lease: base })
            .pipe(
              Effect.as(null),
              Effect.catch((e) => Effect.succeed(e.message)),
            );

          if (refused === null) return true;

          // The base moved, or is this merge already and only the answer got lost.
          if ((yield* tip) !== base) return false;

          return yield* Effect.fail(`pushing the merge failed: ${refused}`);
        }),
      landed: (repo, pull) =>
        Effect.gen(function* () {
          const bot = yield* botOf(knot, repo);

          // What was pushed since didn't land, and its pull request stays open for it.
          if ((yield* get(repo, pull.number)).sha === pull.sha)
            yield* bot.complete(repo, pull.number);
        }).pipe(Effect.orDie),
    };
  }),
);
