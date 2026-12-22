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

/** A collaborator on Satori, who submitted pull request #1. */
export const hauke = "did:plc:pess6j637ul5lal3i2lkeob2";
export const stranger = "did:plc:strangerstrangerstranger";

/** What Satori's `main` and pull request #1's only round are at. */
export const main = "aaff28e56579c0495fa4ec2a8fdd0cd103f31ad5";
export const round = "2356d43a05f3bd6dacefaf849544abec871f5d58";

export const tangled: NonNullable<ConfigShape["tangled"]> = {
  knot: "https://knot.test",
  spindle: "did:web:calder.test",
  listen: { host: "127.0.0.1", port: 0 },
  owners: [org],
};

interface Entry {
  uri: string;
  value: Record<string, unknown>;
}

interface Answer {
  method: string;
  params: Readonly<Record<string, string | undefined>>;
  status: number;
  body: Record<string, unknown>;
}

const collections = {
  manifest: "org.tangled.repo.manifest",
  refs: "org.tangled.git.refs",
  ticket: "org.tangled.track.ticket",
  patch: "org.tangled.review.patch",
};

export const make = () => {
  const answers: Array<Answer> = structuredClone(recorded);
  const asked: Array<string> = [];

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

  const moved = (repo: string) => {
    repos.find((r) => r.did === repo)!.rev += "a";
  };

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

  return {
    /** Each request, as `<method> <repo or uri>`. */
    asked,
    answers,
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
    submits: (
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
    },
    client: Layer.succeed(HttpClient.HttpClient)(
      HttpClient.make((request, url) =>
        Effect.sync(() => {
          const method = url.pathname.slice("/xrpc/".length);
          const params = Object.fromEntries(url.searchParams);
          asked.push(`${method} ${params.repo ?? params.uri ?? ""}`.trim());

          // Nothing was recorded for a pipeline at a revision a test made up.
          const answer =
            find(method, params) ??
            (params.path === ci ? find(entry, { repo: satori, ref: "main", path: ci }) : undefined);

          if (answer === undefined) throw new Error(`nothing recorded for ${url.href}`);

          return HttpClientResponse.fromWeb(
            request,
            Response.json(answer.body, { status: answer.status }),
          );
        }),
      ),
    ),
  };
};
