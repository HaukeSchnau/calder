import { Secp256k1Keypair } from "@atproto/crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { ConfigShape } from "#/controller/Config.ts";
import type { TangledRepo } from "#/controller/Forge.ts";
import recorded from "./knot.json" with { type: "json" };

// The knot at knot.schnau.dev as it answered on 22 December 2026 (knot.json), when schnau.dev/Satori had one
// branch and one closed pull request. A test adds what somebody else would have written as a changed copy of a
// recorded record, so its shape stays the knot's.

export const satori: TangledRepo = "did:plc:bbfob23g4aqt7fujg3ns2pd3";

/** The organization that owns Satori. */
export const org = "did:plc:ag65w6c6swluvb6vz6glno6s";

/** What the organization is called in its DID document, which `make` answers for. */
export const handle = "schnau.dev";

/** A collaborator on Satori, who submitted pull request #1. */
export const hauke = "did:plc:pess6j637ul5lal3i2lkeob2";
export const stranger = "did:plc:strangerstrangerstranger";

/** Calder's account, a collaborator on Satori too, and its PDS, which `make` answers for beside the knot. */
export const bot = "did:plc:553qyb4jeg5lt32uhtrhngwi";
const pds = "https://pds.test";

/** The knot's own DID. */
const did = "did:web:knot.test";
const password = "app-password";

/** What Satori's `main` and pull request #1's only round are at. */
export const main = "aaff28e56579c0495fa4ec2a8fdd0cd103f31ad5";
export const round = "2356d43a05f3bd6dacefaf849544abec871f5d58";

export const tangled: NonNullable<ConfigShape["tangled"]> = {
  knot: "https://knot.test",
  spindle: "did:web:calder.test",
  listen: { host: "127.0.0.1", port: 0 },
  owners: [org],
  bot: null,
};

/** The configuration of a controller that has Calder's account. */
export const withBot = {
  tangled: { ...tangled, bot: { pds, account: "calder.test", passwordFile: "" } },
  botPassword: password,
};

/** The knot's key, which `make`'s DID document names, and one of somebody else's. */
const keypair = await Secp256k1Keypair.create();
export const otherKeypair = await Secp256k1Keypair.create();

/**
 * The token the knot makes for `by`, a member of `repo`, to call `method` of Calder with, now and for a minute.
 * A test changes what it needs to.
 */
export const memberToken = async (
  { repo, method, by }: { readonly repo: string; readonly method: string; readonly by: string },
  changes: {
    readonly header?: Readonly<Record<string, unknown>>;
    readonly claims?: Readonly<Record<string, unknown>>;
    readonly key?: Secp256k1Keypair;
  } = {},
) => {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

  const signed = [
    part({ typ: "JWT", alg: "ES256K", ...changes.header }),
    part({
      iss: repo,
      aud: tangled.spindle,
      lxm: method,
      iat: now,
      exp: now + 60,
      jti: crypto.randomUUID(),
      act: { sub: by },
      ...changes.claims,
    }),
  ].join(".");

  const signature = await (changes.key ?? keypair).sign(new TextEncoder().encode(signed));

  return `${signed}.${Buffer.from(signature).toString("base64url")}`;
};

interface Entry {
  uri: string;
  cid?: string;
  value: Record<string, unknown>;
}

interface Answer {
  method: string;
  params: Readonly<Record<string, string | undefined>>;
  status: number;
  body: Record<string, unknown>;
}

const collections = {
  collaborator: "org.tangled.graph.collaborator",
  manifest: "org.tangled.repo.manifest",
  refs: "org.tangled.git.refs",
  ticket: "org.tangled.track.ticket",
  patch: "org.tangled.review.patch",
  comment: "org.tangled.feed.comment",
};

/** What Calder sends in a procedure's body, all of it optional, since the fake answers for every method. */
interface Sent {
  readonly password?: string;
  readonly repo?: string;
  readonly collection?: string;
  readonly rkey?: string;
  readonly swapRecord?: string;
  readonly record?: Record<string, unknown> & {
    readonly subject?: { readonly uri: string; readonly cid: string };
    readonly body?: { readonly text: string };
  };
  readonly patch?: {
    readonly ticket: string;
    readonly base: { readonly oid: string };
    readonly head: { readonly oid: string };
    readonly sourceRepo: string;
    readonly sourceBranch: string;
  };
}

/** Why the knot or the PDS answers a request with an error. */
class Refusal extends Error {
  readonly status: number;
  readonly error: string;

  constructor(status: number, error: string) {
    super(error);
    this.status = status;
    this.error = error;
  }
}

export const make = () => {
  const answers: Array<Answer> = structuredClone(recorded);
  const asked: Array<string> = [];
  /** What Calder's account wrote, as `<method> <what>`. */
  const wrote: Array<string> = [];
  const comments: Array<Entry & { cid: string }> = [];
  const sessions = new Set<string>();
  const tokens = new Set<string>();
  /** The private repositories, which the knot shows to its members only. */
  const hidden = new Set<string>();
  let logins = 0;
  let count = 0;
  /**
   * How the next request of a method fails: the server is too busy to take it, or stops answering before or
   * after it did what was asked, or somebody else changed every ticket and comment just before. With
   * `down` every one fails until a test clears it.
   */
  const failing = new Map<string, "busy" | "before" | "after" | "changed" | "down">();

  const directory = { down: false };

  const find = (method: string, params: Answer["params"]) =>
    answers.find(
      (a) =>
        a.method === method &&
        Object.keys({ ...a.params, ...params }).every((key) => a.params[key] === params[key]),
    );

  const entry = "org.tangled.git.getEntry";
  const ci = ".calder/ci.ts";

  const self = (repo: string, collection: string) =>
    find("com.atproto.repo.getRecord", { repo, collection, rkey: "self" })!
      .body as unknown as Entry;

  const list = (repo: string, collection: string) =>
    find("com.atproto.repo.listRecords", { repo, collection, limit: "100" })!.body
      .records as Array<Entry>;

  const repos = find("com.atproto.sync.listRepos", { limit: "1000" })!.body.repos as Array<{
    did: string;
    rev: string;
  }>;

  /** The private repositories as the knot lists them to Calder's account. */
  const spaces: Array<{ uri: string; rev: string }> = [];

  const moved = (repo: string) => {
    const listed = repos.find((r) => r.did === repo) ?? spaces.find((r) => r.uri === repo)!;
    listed.rev += "a";
  };

  /** Whether `token` is one of Calder's account for `method` of `audience`: a repository or the knot. */
  const allows = (token: string | undefined, audience: string | undefined, method: string) =>
    token !== undefined && tokens.has(token) && token.startsWith(`${audience} ${method} `);

  const pushes = (repo: string, branch: string, sha: string) => {
    const { value } = self(repo, collections.refs);
    const refs = value.refs as { $bytes: string };

    const others = Buffer.from(refs.$bytes, "base64")
      .toString()
      .split("\n")
      .filter((line) => line !== "" && !line.endsWith(` refs/heads/${branch}`));

    refs.$bytes = Buffer.from([...others, `${sha} refs/heads/${branch}`, ""].join("\n")).toString(
      "base64",
    );
    moved(repo);
  };

  const submits = (
    by: string,
    number: number,
    patch: {
      readonly head: string;
      readonly source?: { readonly repo: string; readonly branch: string };
      readonly seconds?: number;
    },
  ) => {
    const patches = list(satori, collections.patch);
    const { source: _, ...value } = patches[0]!.value;

    patches.push({
      uri: `at://${satori}/${collections.patch}/${patch.head}`,
      value: {
        ...value,
        ticket: String(number),
        head: { $type: "org.tangled.git.oid", oid: patch.head },
        ...(patch.source === undefined ? {} : { source: patch.source }),
        createdAt: new Date(
          Date.parse(value.createdAt as string) + (patch.seconds ?? 60) * 1000,
        ).toISOString(),
        "x-tngl-editor": by,
      },
    });
    moved(satori);
  };

  /** The knot's tickets and comments, which are read and written by their key. */
  const written = (collection: string, rkey: string) => {
    const uri = `at://${satori}/${collection}/${rkey}`;
    const all = collection === collections.ticket ? list(satori, collection) : comments;
    const found = all.find((e) => e.uri === uri);

    if (found === undefined) throw new Refusal(400, "RecordNotFound");
    found.cid ??= `cid-${++count}`;

    return found as Entry & { cid: string };
  };

  /** What a write does, once its token is checked. */
  const write = (method: string, body: Sent): Record<string, unknown> => {
    if (method === "org.tangled.review.submitPatch") {
      const { ticket, base, head, sourceRepo, sourceBranch } = body.patch!;
      const { value } = self(satori, collections.refs);
      const refs = Buffer.from((value.refs as { $bytes: string }).$bytes, "base64").toString();

      // The knot checks that a head it is told a branch of its own for is on that branch.
      if (!refs.includes(`${head.oid} refs/heads/${sourceBranch}\n`))
        throw new Refusal(400, "InvalidRequest");
      submits(bot, Number(ticket), {
        head: head.oid,
        source: { repo: sourceRepo, branch: sourceBranch },
        seconds: 1000 + ++count,
      });
      wrote.push(`round of #${ticket}: ${base.oid.slice(0, 4)}..${head.oid.slice(0, 4)}`);

      return { uri: `at://${satori}/${collections.patch}/x`, cid: "x" };
    }

    const cid = `cid-${++count}`;

    if (method === "com.atproto.repo.createRecord") {
      const record = body.record!;
      const subject = record.subject!;
      const ticket = written(collections.ticket, subject.uri.split("/").at(-1)!);

      if (subject.cid !== ticket.cid) throw new Refusal(400, "InvalidRequest");
      const uri = `at://${satori}/${collections.comment}/3mcomment${count}`;
      comments.push({ uri, cid, value: record });
      wrote.push(`comment on #${ticket.uri.split("/").at(-1)}: ${record.body!.text}`);
      moved(satori);

      return { uri, cid };
    }

    const found = written(body.collection!, body.rkey!);

    if (body.swapRecord !== found.cid) throw new Refusal(409, "InvalidSwap");
    Object.assign(found, { cid, value: body.record! });
    wrote.push(
      body.collection === collections.ticket
        ? `#${body.rkey} ${String(body.record!.state)}`
        : `edit of ${body.rkey}: ${body.record!.body!.text}`,
    );
    moved(satori);

    return { uri: found.uri, cid };
  };

  /** Answers for the PDS, and for the knot what nothing was recorded for. */
  const serve = (
    method: string,
    params: Answer["params"],
    body: Sent | undefined,
    token: string | undefined,
  ): Record<string, unknown> => {
    switch (method) {
      case "com.atproto.server.createSession": {
        logins++;

        if (body?.password !== password) throw new Refusal(401, "AuthenticationRequired");
        const accessJwt = `session-${logins}`;
        sessions.add(accessJwt);

        return { accessJwt, refreshJwt: "", handle: "calder.test", did: bot };
      }

      case "com.atproto.server.getServiceAuth": {
        if (!sessions.has(token ?? "")) throw new Refusal(400, "ExpiredToken");
        const minted = `${params.aud} ${params.lxm} ${++count}`;
        tokens.add(minted);

        return { token: minted };
      }

      case "com.atproto.repo.getRecord": {
        if (params.collection !== collections.collaborator)
          return written(params.collection!, params.rkey!) as unknown as Record<string, unknown>;

        const collaborator = list(params.repo!, collections.collaborator).find(({ uri }) =>
          uri.endsWith(`/${params.rkey}`),
        );

        if (collaborator === undefined) throw new Refusal(400, "RecordNotFound");

        return collaborator as unknown as Record<string, unknown>;
      }

      default: {
        const listing = method === "org.tangled.space.listSpaces";

        // The knot takes a token once for anything but a read of a repository.
        if (!allows(token, listing ? did : body?.repo, method) || !tokens.delete(token!))
          throw new Refusal(401, "AuthenticationRequired");

        return listing ? { spaces } : write(method, body!);
      }
    }
  };

  /** What the knot answers to a read of a private repository, or of one it doesn't have. */
  const missing = { error: "RepoNotFound", message: "why" };

  return {
    /** The knot shows the repository to its members only, of whom Calder's account is one. */
    hides: (repo: string) => {
      const at = repos.findIndex((r) => r.did === repo);
      hidden.add(repo);
      spaces.push({ uri: repo, rev: repos[at]!.rev });
      repos.splice(at, 1);
    },
    /** Makes a private repository public. */
    publishes: (repo: string) => {
      const at = spaces.findIndex((r) => r.uri === repo);
      hidden.delete(repo);
      repos.push({ did: repo, rev: `${spaces[at]!.rev}a` });
      spaces.splice(at, 1);
    },
    /** The owner removes a collaborator. */
    removes: (repo: string, account: string) => {
      const all = list(repo, collections.collaborator);
      all.splice(
        all.findIndex(({ uri }) => uri.endsWith(`/${account}`)),
        1,
      );
      moved(repo);
    },
    /** Each request, as `<method> <repo or uri>`. */
    asked,
    answers,
    wrote,
    comments,
    failing,
    /** The directory of DIDs, which a test may take down. */
    directory,
    logins: () => logins,
    /** The state of one of Satori's tickets. */
    state: (number: number) => written(collections.ticket, String(number)).value.state,
    tip: (branch: string) =>
      new RegExp(`^(\\w+) refs/heads/${branch}$`, "m").exec(
        Buffer.from(
          (self(satori, collections.refs).value.refs as { $bytes: string }).$bytes,
          "base64",
        ).toString(),
      )?.[1],
    /** Ends Calder's sessions at the PDS, as their two hours do. */
    expire: () => sessions.clear(),
    /** Changes a repository's settings, such as its spindle. */
    settle: (repo: string, settings: Readonly<Record<string, unknown>>) => {
      Object.assign(self(repo, collections.manifest).value, settings);
      moved(repo);
    },
    pushes,
    /** A revision or branch of a repository carries `.calder/ci.ts`; without this none does. */
    carries: (repo: string, ref: string) => {
      const { status, body } = find(entry, { repo: satori, ref: "main", path: "README.md" })!;
      const params = { repo, ref, path: ci };
      const known = find(entry, params);

      if (known === undefined) answers.push({ method: entry, params, status, body });
      else Object.assign(known, { status, body });
    },
    /** `owner` forks Satori under the same name. */
    fork: (repo: string, owner: string) => {
      for (const answer of answers.filter((a) => a.params.repo === satori))
        answers.push({ ...structuredClone(answer), params: { ...answer.params, repo } });
      Object.assign(self(repo, collections.manifest).value.declaration as object, { owner });
      repos.push({ did: repo, rev: "3n57a62i75622" });
    },
    /** Opens pull request `number` on Satori without a round. */
    opens: (number: number, ticket: Readonly<Record<string, unknown>> = {}) => {
      const tickets = list(satori, collections.ticket);
      const uri = `at://${satori}/${collections.ticket}/${number}`;
      const kept = tickets.filter((t) => t.uri !== uri);

      tickets.splice(0, tickets.length, ...kept, {
        uri,
        value: { ...tickets[0]!.value, state: "open", ...ticket },
      });
      moved(satori);
    },
    /** `by` submits a round to Satori's pull request `number`, `seconds` after #1's recorded round. */
    submits,
    client: Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make((request, url) =>
        Effect.gen(function* () {
          if (url.href === `https://plc.directory/${org}`)
            return HttpClientResponse.fromWeb(
              request,
              directory.down
                ? new Response(null, { status: 503 })
                : Response.json({ id: org, alsoKnownAs: [`at://${handle}`] }),
            );

          // The knot takes a connection for its key and says nothing.
          while (url.pathname === "/.well-known/did.json" && failing.has("did.json"))
            yield* Effect.sleep("5 millis");

          const method = url.pathname.slice("/xrpc/".length);
          const params = Object.fromEntries(url.searchParams);
          asked.push(`${method} ${params.repo ?? params.uri ?? ""}`.trim());

          const respond = (status: number, body: unknown) =>
            HttpClientResponse.fromWeb(request, Response.json(body, { status }));

          if (url.pathname === "/.well-known/did.json")
            return respond(200, {
              id: did,
              verificationMethod: [
                {
                  id: `${did}#atproto`,
                  publicKeyMultibase: keypair.did().slice("did:key:".length),
                },
              ],
            });
          const token = request.headers.authorization?.replace(/^Bearer /, "");
          const repo = params.repo ?? /^at:\/\/([^/]+)/.exec(params.uri ?? "")?.[1];

          if (repo !== undefined && token === undefined && hidden.has(repo))
            return respond(400, missing);

          if (repo !== undefined && token !== undefined && !allows(token, repo, method))
            return respond(401, { error: "AuthenticationRequired" });

          // Nothing was recorded for a pipeline at a revision a test made up.
          const answer =
            find(method, params) ??
            (params.path === ci ? find(entry, { repo: satori, ref: "main", path: ci }) : undefined);

          if (answer !== undefined) return respond(answer.status, answer.body);
          const when = failing.get(method);

          if (when !== "down") failing.delete(method);

          if (when === "busy") return respond(429, { error: "RateLimitExceeded" });

          if (when === "changed")
            for (const e of [...list(satori, collections.ticket), ...comments])
              e.cid = `cid-${++count}`;

          if (when === "before" || when === "down")
            return respond(502, { error: "UpstreamFailure" });

          const body =
            request.body._tag === "Uint8Array"
              ? JSON.parse(new TextDecoder().decode(request.body.body))
              : undefined;

          try {
            const done = serve(method, params, body, token);

            return when === "after" ? respond(504, { error: "Timeout" }) : respond(200, done);
          } catch (e) {
            if (!(e instanceof Refusal))
              throw new Error(`${request.method} ${url.href}`, { cause: e });

            return respond(e.status, { error: e.error, message: "why" });
          }
        }),
      ),
    ),
  };
};
