import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const Refusal = Schema.Struct({ error: Schema.String, message: Schema.optional(Schema.String) });

/** The server refused a request, with the name its lexicon gives the error. The request did nothing. */
export class Refused extends Schema.TaggedError<Refused>("calder/XrpcRefused")("XrpcRefused", {
  error: Schema.String,
  message: Schema.String,
}) {}

/** The server didn't answer, or not now: it was down, still reading its repositories, or limiting its callers. */
export class Unanswered extends Schema.TaggedError<Unanswered>("calder/XrpcUnanswered")(
  "XrpcUnanswered",
  {
    message: Schema.String,
    /** It took no request then, so this one did nothing. Otherwise it may have done what a procedure asked. */
    busy: Schema.Boolean,
  },
) {}

/** One request to the server at `base`: a procedure when it has a `body`, and a query otherwise. */
export const call = <A>(
  http: HttpClient.HttpClient,
  base: string,
  method: string,
  input: {
    readonly params?: Readonly<Record<string, string | number | undefined>>;
    readonly body?: Readonly<Record<string, unknown>>;
    readonly token?: string;
  },
  schema: Schema.Decoder<A>,
): Effect.Effect<A, Refused | Unanswered> => {
  const url = `${base}/xrpc/${method}`;
  const { host } = new URL(base);

  const request =
    input.body === undefined
      ? HttpClientRequest.get(url, { urlParams: input.params })
      : HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(input.body));

  return http
    .execute(
      input.token === undefined
        ? request
        : request.pipe(HttpClientRequest.bearerToken(input.token)),
    )
    .pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError((e) => Unanswered.make({ message: `${method}: ${e.message}`, busy: false })),
      Effect.filterOrFail(
        ({ status }) => status < 500 && status !== 429,
        ({ status }) =>
          Unanswered.make({
            message: `${method}: ${host} answered ${status}`,
            busy: status === 429 || status === 503,
          }),
      ),
      Effect.flatMap((response) =>
        response.status === 200
          ? HttpClientResponse.schemaBodyJson(schema)(response).pipe(Effect.orDie)
          : HttpClientResponse.schemaBodyJson(Refusal)(response).pipe(
              Effect.orDie,
              Effect.flatMap(({ error, message }) =>
                Effect.fail(
                  Refused.make({
                    error,
                    message: `${method}: ${host} answered ${error}${message === undefined ? "" : `: ${message}`}`,
                  }),
                ),
              ),
            ),
      ),
    );
};

const backoff = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]);

/** Repeats what the server didn't answer for up to 5 minutes, and then dies. Only for what may happen twice. */
export const patiently = <A>(effect: Effect.Effect<A, Refused | Unanswered>) =>
  effect.pipe(
    Effect.retry({
      while: (e) => e._tag === "XrpcUnanswered",
      schedule: backoff.pipe(Schedule.upTo({ duration: "5 minutes" })),
    }),
    Effect.catchTags({ XrpcUnanswered: Effect.die }),
  );

/**
 * Repeats what the server was too busy to take for up to a minute, which is safe for what must not happen
 * twice. A knot takes 20 requests of an address at once and then 10 a second, about what one look at a
 * repository asks.
 */
export const whileBusy = <A>(effect: Effect.Effect<A, Refused | Unanswered>) =>
  effect.pipe(
    Effect.retry({
      while: (e) => e._tag === "XrpcUnanswered" && e.busy,
      schedule: backoff.pipe(Schedule.upTo({ duration: "1 minute" })),
    }),
  );
