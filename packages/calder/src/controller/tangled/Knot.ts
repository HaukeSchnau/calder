import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Config } from "#/controller/Config.ts";
import { isTangled, type TangledRepo } from "#/controller/Forge.ts";
import * as Bot from "./Bot.ts";
import * as Xrpc from "./Xrpc.ts";

/** A commit id, which goes into refspecs, so nothing else may pass for one. */
const Oid = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));

const ManifestRecord = Schema.Struct({
  declaration: Schema.Struct({ owner: Schema.String, name: Schema.String }),
  spindle: Schema.optional(Schema.String),
});

const RefsRecord = Schema.Struct({
  defaultBranch: Schema.String,
  /** What `git show-ref` prints. */
  refs: Schema.Struct({ $bytes: Schema.String }),
});

const TicketRecord = Schema.Struct({
  title: Schema.Struct({ text: Schema.String }),
  state: Schema.Literals(["open", "closed", "completed"]),
  /** Only a pull request's ticket has one; an issue's doesn't. */
  targetBranch: Schema.String,
});

const PatchRecord = Schema.Struct({
  ticket: Schema.String,
  head: Schema.Struct({ oid: Oid }),
  source: Schema.optional(Schema.Struct({ repo: Schema.String, branch: Schema.String })),
  createdAt: Schema.String,
  "x-tngl-editor": Schema.optional(Schema.String),
});

/** A repository as the knot lists it. */
export interface Listed {
  /** Its revision, which any push and any record moves. */
  readonly rev: string;
  /** The knot shows it to its members only. One that isn't private never becomes it again. */
  readonly isPrivate: boolean;
}

/** A repository as it describes itself (`org.tangled.repo.manifest`). */
export interface Manifest {
  /** The account that made it, which the knot lets nobody change. */
  readonly owner: string;
  readonly name: string;
  /** The DID of the spindle it chose. */
  readonly spindle: string | undefined;
}

export interface Refs {
  readonly defaultBranch: string;
  /** Its branches' tips by name. */
  readonly branches: ReadonlyMap<string, string>;
}

/** A round of a pull request (`org.tangled.review.patch`), which nobody can change once it is submitted. */
export interface Round {
  readonly head: string;
  /** Absent when the submitter named no branch. */
  readonly source: { readonly repo: string; readonly branch: string } | undefined;
  /** The account that submitted it. The knot writes it from the request's token, and `at`, to the second. */
  readonly by: string | undefined;
  readonly at: number;
}

/** A pull request: a ticket (`org.tangled.track.ticket`) with a target branch and at least one round. */
export interface Ticket {
  /** Its record's key, which the knot counts up per repository, issues included. */
  readonly number: number;
  readonly title: string;
  readonly state: (typeof TicketRecord.Type)["state"];
  readonly targetBranch: string;
  /** Oldest first. */
  readonly rounds: ReadonlyArray<Round>;
}

/**
 * The knot. Calder reads public repositories without credentials, and private ones with its account's, if it has
 * one that is their member: to anyone else the knot answers for a private one as for none. A read it doesn't
 * answer is tried again for up to 5 minutes, and then dies.
 */
export class Knot extends Context.Service<
  Knot,
  {
    /** Every public repository, and the private ones that Calder's account is a member of. */
    readonly repos: Effect.Effect<ReadonlyMap<TangledRepo, Listed>>;
    readonly manifest: (repo: string) => Effect.Effect<Manifest | undefined>;
    /** Undefined for a repository without commits. */
    readonly refs: (repo: string) => Effect.Effect<Refs | undefined>;
    /** The accounts its owner let push to it. */
    readonly collaborators: (repo: string) => Effect.Effect<ReadonlyArray<string>>;
    /** Whether an account is the repository's owner or a collaborator now. */
    readonly isMember: (repo: string, account: string) => Effect.Effect<boolean>;
    readonly tickets: (repo: string) => Effect.Effect<ReadonlyArray<Ticket>>;
    /** When a pull request's ticket was last changed. */
    readonly changedAt: (repo: string, number: number) => Effect.Effect<number>;
    readonly hasFile: (repo: string, ref: string, path: string) => Effect.Effect<boolean>;
    /** A token for git to fetch a private repository with. Undefined for a public one, which needs none. */
    readonly fetchToken: (repo: string) => Effect.Effect<string | undefined>;
    /** The key the knot signs with, as a `did:key`. */
    readonly key: Effect.Effect<string>;
    /** What Calder's account does there. Null without one, and then Calder only reads. */
    readonly bot: Bot.Bot | null;
  }
>()("calder/controller/tangled/Knot") {}

const collections = {
  manifest: "org.tangled.repo.manifest",
  refs: "org.tangled.git.refs",
  collaborator: "org.tangled.graph.collaborator",
  ticket: "org.tangled.track.ticket",
  patch: "org.tangled.review.patch",
};

/** The knot's DID document. */
const Identity = Schema.Struct({
  id: Schema.String,
  /** The one key it signs with. */
  verificationMethod: Schema.Tuple([Schema.Struct({ publicKeyMultibase: Schema.String })]),
});

const spaces = "org.tangled.space.listSpaces";

const keyOf = (uri: string) => uri.slice(uri.lastIndexOf("/") + 1);

export const layer = Layer.effect(Knot)(
  Effect.gen(function* () {
    const { tangled, botPassword } = yield* Config;

    if (tangled === null) return yield* Effect.die(new Error("no knot is configured"));
    const http = yield* HttpClient.HttpClient;
    const base = tangled.knot.replace(/\/$/, "");

    const bot =
      tangled.bot === null || botPassword === null
        ? null
        : yield* Bot.make(http, { knot: base, ...tangled.bot, password: botPassword });

    const identities = yield* Cache.makeWith(
      () =>
        http
          .get(`${base}/.well-known/did.json`)
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Identity)),
            Effect.timeout("10 seconds"),
            Effect.orDie,
          ),
      { capacity: 1, timeToLive: (exit) => (Exit.isSuccess(exit) ? "5 minutes" : 0) },
    );

    const identity = Cache.get(identities, "knot");

    type Params = Readonly<Record<string, string | number | undefined>>;

    /** The private repositories that Calder's account read so far. */
    const hidden = new Set<string>();

    /** Reads from a repository, as anyone, or with Calder's account where the knot tells anyone there is none. */
    const get = <A>(
      repo: string,
      method: string,
      params: Params,
      schema: Schema.Decoder<A>,
    ): Effect.Effect<A, Xrpc.Refused> => {
      const asAnyone = Xrpc.patiently(Xrpc.call(http, base, method, { params }, schema));

      if (bot === null) return asAnyone;

      const asBot = Xrpc.patiently(
        Effect.flatMap(bot.readToken(repo, method), (token) =>
          Xrpc.call(http, base, method, { params, token }, schema),
        ),
      );

      return hidden.has(repo)
        ? asBot
        : asAnyone.pipe(
            Effect.catchIf(
              (e) => e.error === "RepoNotFound",
              () => Effect.tap(asBot, () => Effect.sync(() => hidden.add(repo))),
            ),
          );
    };

    /** What `effect` reads, or undefined where the knot has none, or none that it shows Calder. */
    const orNone = <A>(effect: Effect.Effect<A, Xrpc.Refused>, ...none: ReadonlyArray<string>) =>
      effect.pipe(
        Effect.map((a): A | undefined => a),
        Effect.catchIf(
          (e) => none.includes(e.error),
          () => Effect.undefined,
        ),
        Effect.orDie,
      );

    const record = <A>(
      repo: string,
      collection: string,
      schema: Schema.Decoder<A>,
      rkey = "self",
    ) =>
      orNone(
        get(
          repo,
          "com.atproto.repo.getRecord",
          { repo, collection, rkey },
          Schema.Struct({ value: schema }),
        ).pipe(Effect.map(({ value }) => value)),
        "RepoNotFound",
        "RecordNotFound",
      );

    /** Every page of a list, each of which `ask` gets. */
    const pages = <A, P extends { readonly cursor?: string | null | undefined }, E>(
      ask: (cursor: string | undefined) => Effect.Effect<P, E>,
      items: (page: P) => ReadonlyArray<A>,
    ) =>
      Effect.gen(function* () {
        const all: Array<A> = [];
        let cursor: string | undefined;

        do {
          const next = yield* ask(cursor);
          all.push(...items(next));
          cursor = next.cursor ?? undefined;
        } while (cursor !== undefined);

        return all;
      }).pipe(Effect.orDie);

    const listed = (
      repos: ReadonlyArray<{ readonly did: string; readonly rev: string }>,
      isPrivate: boolean,
    ) =>
      repos.flatMap(({ did, rev }) => (isTangled(did) ? [[did, { rev, isPrivate }] as const] : []));

    const publicRepos = pages(
      (cursor) =>
        Xrpc.patiently(
          Xrpc.call(
            http,
            base,
            "com.atproto.sync.listRepos",
            { params: { limit: 1000, cursor } },
            Schema.Struct({
              repos: Schema.Array(Schema.Struct({ did: Schema.String, rev: Schema.String })),
              cursor: Schema.optional(Schema.String),
            }),
          ),
        ),
      ({ repos }) => listed(repos, false),
    );

    /** The private repositories as last listed, and whether the last try to list them failed. */
    let privateRepos: ReadonlyArray<readonly [TangledRepo, Listed]> = [];
    let failed = false;

    /** Lists the private repositories again. While that fails, the public ones go on without it. */
    const listPrivate = (bot: Bot.Bot) =>
      pages(
        (cursor) =>
          Effect.gen(function* () {
            const { id } = yield* identity;
            const token = yield* bot.token(id, spaces);

            return yield* Xrpc.call(
              http,
              base,
              spaces,
              { params: { limit: 1000, cursor }, token },
              Schema.Struct({
                // One without commits has no revision.
                spaces: Schema.Array(
                  Schema.Struct({ uri: Schema.String, rev: Schema.optional(Schema.String) }),
                ),
                cursor: Schema.optional(Schema.String),
              }),
            );
          }),
        (page) =>
          listed(
            page.spaces.map(({ uri, rev }) => ({ did: uri, rev: rev ?? "" })),
            true,
          ),
      ).pipe(
        Effect.timeout("5 seconds"),
        Effect.matchCauseEffect({
          onSuccess: (all) =>
            Effect.sync(() => {
              privateRepos = all;
              failed = false;
            }),
          onFailure: (cause) => {
            const again = failed;
            failed = true;

            return again
              ? Effect.void
              : Effect.logWarning("listing the knot's private repositories failed", cause);
          },
        }),
      );

    const Records = Schema.Struct({
      records: Schema.Array(Schema.Struct({ uri: Schema.String, value: Schema.Unknown })),
      cursor: Schema.optional(Schema.NullOr(Schema.String)),
    });

    /**
     * A collection's records by key. Anyone may write tickets, so one that Calder can't read is left out rather
     * than failing the rest.
     */
    const records = <A>(repo: string, collection: string, schema: Schema.Decoder<A>) => {
      const decode = Schema.decodeUnknownOption(schema);

      return pages(
        (cursor) =>
          get(
            repo,
            "com.atproto.repo.listRecords",
            { repo, collection, limit: 100, cursor },
            Records,
          ),
        (p) =>
          p.records.flatMap(({ uri, value }) =>
            Option.match(decode(value), {
              onNone: () => [],
              onSome: (value) => [{ key: keyOf(uri), value }],
            }),
          ),
      );
    };

    const manifest = (repo: string) =>
      record(repo, collections.manifest, ManifestRecord).pipe(
        Effect.map((m) =>
          m === undefined
            ? undefined
            : { owner: m.declaration.owner, name: m.declaration.name, spindle: m.spindle },
        ),
      );

    return {
      repos: Effect.all([publicRepos, bot === null ? Effect.void : listPrivate(bot)], {
        concurrency: 2,
      }).pipe(
        // One that became public meanwhile is in both, and is public.
        Effect.map(([all]) => new Map([...privateRepos, ...all])),
      ),
      manifest,
      refs: (repo) =>
        record(repo, collections.refs, RefsRecord).pipe(
          Effect.map((r) =>
            r === undefined
              ? undefined
              : {
                  defaultBranch: r.defaultBranch,
                  branches: new Map(
                    Buffer.from(r.refs.$bytes, "base64")
                      .toString("utf8")
                      .split("\n")
                      .flatMap((line) => {
                        const [, sha, branch] = /^([0-9a-f]+) refs\/heads\/(.+)$/.exec(line) ?? [];

                        return sha === undefined || branch === undefined
                          ? []
                          : [[branch, sha] as const];
                      }),
                  ),
                },
          ),
        ),
      collaborators: (repo) =>
        records(repo, collections.collaborator, Schema.Unknown).pipe(
          Effect.map((all) => all.map(({ key }) => key)),
        ),
      isMember: (repo, account) =>
        Effect.gen(function* () {
          const found = yield* manifest(repo);

          return (
            found !== undefined &&
            (found.owner === account ||
              (yield* record(repo, collections.collaborator, Schema.Unknown, account)) !==
                undefined)
          );
        }),
      tickets: (repo) =>
        Effect.gen(function* () {
          const [tickets, patches] = yield* Effect.all(
            [
              records(repo, collections.ticket, TicketRecord),
              records(repo, collections.patch, PatchRecord),
            ],
            { concurrency: 2 },
          );

          const rounds = Map.groupBy(patches, ({ value }) => value.ticket);

          return tickets.flatMap(({ key, value }): ReadonlyArray<Ticket> => {
            const own = rounds.get(key);

            return own === undefined || !/^[1-9]\d*$/.test(key)
              ? []
              : [
                  {
                    number: Number(key),
                    title: value.title.text,
                    state: value.state,
                    targetBranch: value.targetBranch,
                    rounds: own
                      .map(({ value: round }) => ({
                        head: round.head.oid,
                        source: round.source,
                        by: round["x-tngl-editor"],
                        at: Date.parse(round.createdAt),
                      }))
                      .toSorted((a, b) => a.at - b.at),
                  },
                ];
          });
        }),
      changedAt: (repo, number) =>
        get(
          repo,
          "org.tangled.repo.listRecordVersions",
          { uri: `at://${repo}/${collections.ticket}/${number}`, order: "desc", limit: 1 },
          Schema.Struct({
            versions: Schema.NonEmptyArray(Schema.Struct({ createdAt: Schema.String })),
          }),
        ).pipe(
          Effect.map(({ versions }) => Date.parse(versions[0].createdAt)),
          Effect.orDie,
        ),
      hasFile: (repo, ref, path) =>
        orNone(
          get(repo, "org.tangled.git.getEntry", { repo, ref, path }, Schema.Unknown).pipe(
            Effect.as(true),
          ),
          "RepoNotFound",
          "RefNotFound",
          "EntryNotFound",
        ).pipe(Effect.map((has) => has === true)),
      fetchToken: (repo) =>
        bot !== null && hidden.has(repo)
          ? Xrpc.patiently(bot.token(repo, "org.tangled.git.uploadPack")).pipe(Effect.orDie)
          : Effect.undefined,
      key: Effect.map(
        identity,
        ({ verificationMethod: [key] }) => `did:key:${key.publicKeyMultibase}`,
      ),
      bot,
    };
  }),
);
