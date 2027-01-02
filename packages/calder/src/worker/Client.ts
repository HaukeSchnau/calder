import { BunSocket } from "@effect/platform-bun";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import { type JobEvent, WorkerRpcs } from "#/Protocol.ts";
import * as Repo from "./Repo.ts";

const makeClient = RpcClient.make(WorkerRpcs);

export type Client = Effect.Success<typeof makeClient>;

/** The controller stopped while it handled a call: Effect's RpcServer interrupts its handlers and sends the interrupt back. */
class ControllerStopped extends Schema.TaggedError<ControllerStopped>("calder/ControllerStopped")(
  "ControllerStopped",
  {},
) {}

/**
 * How long calls keep trying once the controller went away. A restarting controller adopts running
 * workers, but it may first wait two minutes for an action to finish. A deploy of the controller's own
 * host may then wait minutes for the new controller to answer, and switch back to the old one.
 */
const patience = "15 minutes";

/** A try that lasted this long was taken by a controller, such as a wait for the deploy lease; a failure after it starts a new wait. */
const taken = "1 minute";

/** What kept the client from reading what the controller sent, such as a message over its limit, which a retry gets again. */
const unreadable = (error: unknown) =>
  error instanceof RpcClientError.RpcClientError && error.reason._tag === "RpcClientDefect"
    ? error.reason
    : undefined;

/**
 * Retries a call that a lost connection or a stopping controller cut short; the client reconnects on
 * its own. A controller that stalls past the client's 5-second ping drops the connection, and with it
 * every call in flight. The call runs in a fiber of its own, so an interrupt that ends it came from the
 * controller. Interrupting `reconnecting` interrupts the call, unless the caller made it uninterruptible:
 * a deploy waits for the lease in the acquire of an `acquireRelease`, which only the lease's grant or
 * a controller's answer ends.
 */
export const reconnecting = <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    // When the latest try began, and when the failures since the last try a controller took began.
    let tried = 0;
    let since: number | undefined;

    return Effect.gen(function* () {
      tried = yield* Clock.currentTimeMillis;
      const exit = yield* Fiber.await(yield* Effect.forkChild(call, { startImmediately: true }));

      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
        return yield* ControllerStopped.make({});

      return yield* exit;
    }).pipe(
      Effect.retry({
        while: (error) =>
          Effect.gen(function* () {
            if (
              unreadable(error) !== undefined ||
              (!Predicate.isTagged(error, "RpcClientError") &&
                !(error instanceof ControllerStopped))
            )
              return false;
            const now = yield* Clock.currentTimeMillis;

            if (since === undefined || now - tried >= Duration.toMillis(taken)) since = now;

            return now - since < Duration.toMillis(patience);
          }),
        schedule: Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("5 seconds")]),
      }),
      Effect.catchIf(
        (error): error is ControllerStopped => error instanceof ControllerStopped,
        () =>
          Effect.die(
            new Error(
              `the controller stopped while handling the call, and every try for ${patience}`,
            ),
          ),
      ),
    );
  });

/** Whether the controller at `url` answers now. */
const answers = (url: string) =>
  Effect.promise(async () => {
    try {
      const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5_000) });
      await response.arrayBuffer();

      return response.ok;
    } catch {
      return false;
    }
  });

/**
 * Retries a transfer from or to the controller: a git fetch, an input's download or an output's upload.
 * While an agent's worker can't reach the controller, for as long as `patience`: every srv-2 switch restarts
 * it, and it then answered nothing for up to 86 s from 9 to 13 Dec. While it answers, a transfer that failed
 * tries 3 more times, since streams across the internet sometimes reset; one that died, such as on the
 * controller's own refusal of an upload of gigabytes, doesn't.
 */
export const fetching = <A, E, R>(remote: Remote | null, transfer: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let resets = 0;

    while (true) {
      const exit = yield* Effect.exit(transfer);

      if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;

      if (remote !== null && !(yield* answers(remote.url))) {
        const back = yield* answers(remote.url).pipe(
          Effect.repeat({ until: (up) => up, schedule: Schedule.spaced("2 seconds") }),
          Effect.timeoutOption(patience),
        );

        if (Option.isNone(back)) return yield* exit;
      } else if (resets < 3 && Cause.hasFails(exit.cause)) {
        yield* Effect.sleep(Duration.seconds(2 * 2 ** resets++));
      } else {
        return yield* exit;
      }
    }
  });

/** For workers an agent started on another host: the controller's URL and the agent's workspace directory. */
export interface Remote {
  readonly url: string;
  readonly workspaces: string;
  /** On an agent that evaluates: the controller's store, where an evaluation job pushes its derivations. */
  readonly store?: string;
  /**
   * For a build the agent started as its own user: the host's command that publishes the build's outputs to
   * the binary cache (Publish `outputs`). A worker in a unit asks its agent to instead (`bridged`).
   */
  readonly publish?: string;
  /**
   * In a unit of an agent's host (`calder agent --units`): `url` leads to the agent's socket, where an
   * evaluation asks the agent to push its derivations (ControllerProxy `serve`'s `push`).
   */
  readonly bridged?: boolean;
}

/** The worker's job: its id and token, the controller client, and a buffer for events. */
export class Job extends Context.Service<
  Job,
  {
    readonly id: string;
    readonly token: string;
    readonly remote: Remote | null;
    readonly client: Client;
    readonly emit: (event: JobEvent) => Effect.Effect<void>;
    readonly log: (stream: "stdout" | "stderr" | "calder", text: string) => Effect.Effect<void>;
    /** Masks the job's secrets in text that leaves the worker another way than its log. */
    readonly redact: (text: string) => string;
    readonly flush: Effect.Effect<void>;
  }
>()("calder/worker/Job") {}

/**
 * By default without the 16 MiB a message may have otherwise: a plan's job carries the project's footprint
 * records, which grow with the project. The controller keeps that limit for what workers send it.
 */
export const layerClient = (
  socket: string,
  options: RpcSerialization.StreamOptions = { maxBufferSize: "unbounded" },
) =>
  RpcClient.layerProtocolSocket().pipe(
    Layer.provide(BunSocket.layerNet({ path: socket })),
    Layer.provide(
      Layer.succeed(RpcSerialization.RpcSerialization)(RpcSerialization.makeNdjson(options)),
    ),
  );

/** The worker's job, or null where it can't read it, which it then reports as the job's end. */
export const fetchJob = (
  client: Pick<Client, "job" | "finish">,
  auth: { readonly job: string; readonly token: string },
) =>
  reconnecting(client.job(auth)).pipe(
    Effect.catch((error) => {
      const why = unreadable(error);

      if (why === undefined) return Effect.fail(error);
      const message = `the worker can't read its job: ${why.message}: ${String(why.cause)}`;

      // What it can't read fails every call in flight until the last of it arrived, this one's answer too: it
      // is asked again, and refused once the first report ended the job.
      return reconnecting(client.finish({ ...auth, result: { _tag: "Died", message } })).pipe(
        Effect.retry({
          while: (e) => unreadable(e) !== undefined,
          schedule: Schedule.spaced("250 millis"),
          times: 40,
        }),
        Effect.catchTags({ Unauthorized: () => Effect.void }),
        Effect.as(null),
      );
    }),
  );

export const layerClientRemote = (remote: Remote) =>
  RpcClient.layerProtocolSocket().pipe(
    Layer.provide(BunSocket.layerWebSocket(`${remote.url.replace(/^http/, "ws")}/worker`)),
    Layer.provide(RpcSerialization.layerJson),
  );

/** Git's environment for this job; an agent's worker fetches from the controller with its token. */
export const gitEnv = (job: Job["Service"]) =>
  job.remote === null
    ? Repo.gitEnv
    : {
        ...Repo.gitEnv,
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_1: "http.extraHeader",
        GIT_CONFIG_VALUE_1: `Authorization: Bearer ${job.id}:${job.token}`,
      };

/**
 * Git's environment for Nix's fetches in an evaluation on an agent: each forge repository from the
 * controller's endpoint (`mirrors`, whose targets are its `/git/` URLs), with the job's token sent to that
 * origin alone, never to another host an input names, and no prompt for credentials.
 */
export const evaluationEnv = (
  mirrors: Readonly<Record<string, string>>,
  job: { readonly id: string; readonly token: string },
) => {
  const origins = [
    ...new Set(
      Object.values(mirrors).flatMap((target) => {
        const at = /^(https?:\/\/[^/]+)\/git\//.exec(target);

        return at === null ? [] : [`${at[1]}/git/`];
      }),
    ),
  ];

  return {
    ...Repo.insteadOf(mirrors, [
      ["safe.directory", "*"],
      ...origins.map(
        (origin) =>
          [`http.${origin}.extraHeader`, `Authorization: Bearer ${job.id}:${job.token}`] as const,
      ),
    ]),
    GIT_TERMINAL_PROMPT: "0",
  };
};

export const make = (
  id: string,
  token: string,
  remote: Remote | null,
): Effect.Effect<Job["Service"], never, RpcClient.Protocol | Scope.Scope> =>
  Effect.gen(function* () {
    const client = yield* makeClient;
    let buffer: Array<JobEvent> = [];
    let batch = 0;
    // One batch at a time, in order, so the controller can tell a batch sent again by its number.
    const sending = yield* Semaphore.make(1);

    const flush = sending.withPermits(1)(
      Effect.suspend(() => {
        if (buffer.length === 0) return Effect.void;
        const events = buffer;
        buffer = [];
        batch += 1;

        return reconnecting(client.events({ job: id, token, events, batch })).pipe(Effect.orDie);
      }),
    );

    yield* flush.pipe(Effect.delay("250 millis"), Effect.forever, Effect.forkScoped);
    yield* Effect.addFinalizer(() => flush);

    const emit = (event: JobEvent) =>
      Effect.suspend(() => {
        buffer.push(event);

        return buffer.length >= 500 ? flush : Effect.void;
      });

    return {
      id,
      token,
      remote,
      client,
      emit,
      log: (stream, text) => emit({ _tag: "Log", stream, text, timestamp: Date.now() }),
      // The worker masks secrets once it has its job (`Worker.run`).
      redact: (text) => text,
      flush,
    };
  });
