import { JoseKey } from "@atproto/jwk-jose";
import {
  buildAtprotoLoopbackClientMetadata,
  type InternalStateData,
  type Key,
  OAuthClient,
  type OAuthClientMetadataInput,
  type TokenSet,
} from "@atproto/oauth-client";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createHash, randomBytes } from "node:crypto";

/** The account server didn't start or complete a sign-in, or what it answered didn't hold up. */
export class Failed extends Schema.TaggedError<Failed>("calder/SignInFailed")("SignInFailed", {
  cause: Schema.Defect(),
}) {}

/** How long someone has to sign in at the account server, as long as it keeps what Calder asked of it. */
export const minutes = 10;

/** The most sign-ins kept open. One more drops the oldest. */
const mostOpen = 1000;

/** The most sign-ins that ask the account server at once. */
const mostAsking = 8;

/** Proves who someone is, and asks for nothing of their account. */
const scope = "atproto";

/** How the account server knows Calder: by the URL of this document, or by its redirect on a loopback address. */
const clientOf = (app: string): OAuthClientMetadataInput => {
  const redirect = `${app}/auth/callback`;

  if (app.startsWith("http:"))
    return buildAtprotoLoopbackClientMetadata({ scope, redirect_uris: [redirect] });

  return {
    client_id: `${app}/auth/client-metadata.json`,
    client_name: "Calder",
    client_uri: `${app}/`,
    redirect_uris: [redirect as `https://${string}`],
    scope,
    grant_types: ["authorization_code"],
    response_types: ["code"],
    application_type: "web",
    token_endpoint_auth_method: "none",
    dpop_bound_access_tokens: true,
  };
};

/**
 * Signs people in to the app at `app` with their accounts at the AT Protocol account server `pds`. Calder
 * learns the account's DID and keeps nothing else: it revokes the grant right away.
 */
export const make = (options: {
  readonly app: string;
  readonly pds: string;
  readonly fetch: typeof globalThis.fetch;
}) => {
  const metadata = clientOf(options.app);
  const open = new Map<string, { readonly data: InternalStateData; readonly expires: number }>();
  const grants = new WeakMap<Key, TokenSet>();
  let asking = 0;

  const get = (state: string) => {
    const found = open.get(state);

    return found !== undefined && found.expires > Date.now() ? found.data : undefined;
  };

  const client = new OAuthClient({
    clientMetadata: metadata,
    responseMode: "query",
    fetch: Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const timeout = AbortSignal.timeout(10_000);

        return options.fetch(input, {
          ...init,
          signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        });
      },
      { preconnect: options.fetch.preconnect },
    ),
    runtimeImplementation: {
      createKey: (algorithms) => JoseKey.generate(algorithms),
      getRandomValues: randomBytes,
      digest: (bytes, { name }) => createHash(name).update(bytes).digest(),
    },
    // Calder goes by DIDs alone, so no account's handle counts.
    handleResolver: { resolve: async () => null },
    stateStore: {
      // Taken, so that a sign-in completes once at most.
      get: (state) => {
        const data = get(state);
        open.delete(state);

        return data;
      },
      set: (state, data) => {
        const now = Date.now();

        for (const [other, { expires }] of open)
          if (expires <= now || open.size >= mostOpen) open.delete(other);
          else break;
        open.set(state, { data, expires: now + minutes * 60_000 });
      },
      del: (state) => void open.delete(state),
    },
    sessionStore: {
      get: () => undefined,
      set: (_, { dpopKey, tokenSet }) => void grants.set(dpopKey, tokenSet),
      del: () => undefined,
    },
  });

  return {
    /** What the account server fetches to know who asks. */
    metadata,

    /** Where to send the browser that keeps the secret `browser`, or undefined when too many ask at once. */
    start: (browser: string): Effect.Effect<URL | undefined, Failed> =>
      Effect.suspend(() => {
        if (asking >= mostAsking) return Effect.undefined;
        asking++;

        return Effect.tryPromise({
          try: () => client.authorize(options.pds, { state: browser }),
          catch: (cause) => Failed.make({ cause }),
        }).pipe(Effect.ensuring(Effect.sync(() => asking--)));
      }),

    /**
     * The DID of the account that signed in, by what the account server sent the browser back with. Its own
     * account server vouches for it: the client looks the DID up and refuses one that names another. Undefined
     * when that browser has no such sign-in open, such as one that expired, completed or is someone else's.
     */
    finish: (params: URLSearchParams, browser: string): Effect.Effect<string | undefined, Failed> =>
      Effect.suspend(() => {
        if (get(params.get("state") ?? "")?.appState !== browser) return Effect.undefined;

        return Effect.tryPromise({
          try: async () => {
            const { session } = await client.callback(params);
            const grant = grants.get(session.server.dpopKey);

            // Without the refresh token Tranquil finds nothing to revoke.
            if (grant !== undefined)
              await session.server.revoke(grant.refresh_token ?? grant.access_token);

            return session.did;
          },
          catch: (cause) => Failed.make({ cause }),
        });
      }),
  };
};
