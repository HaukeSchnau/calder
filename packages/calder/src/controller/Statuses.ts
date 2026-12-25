import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { Gitea, type StatusState } from "./Gitea.ts";

export interface Status {
  readonly context: string;
  readonly state: StatusState;
  readonly description: string;
  readonly targetUrl: string;
}

/**
 * Commit statuses on their way to Gitea. Posting one records it in the journal and returns: no step waits
 * for Gitea, which took up to 5 minutes to take a status while it restarted. One fiber sends them, each
 * context's in the order they were posted, and a commit's combined `calder` status after its steps'.
 * Those it couldn't send stay for the next controller.
 */
export class Statuses extends Context.Service<
  Statuses,
  {
    /**
     * Records the status, inside the caller's transaction if it has one, so it is sent as surely as what it
     * reports is written.
     */
    readonly post: (repo: string, sha: string, status: Status) => Effect.Effect<void>;
    /**
     * Whether a status posted for the commit in the last `lateAfter` still waits for Gitea, which then may not
     * know how its run ended.
     */
    readonly unsent: (repo: string, sha: string) => Effect.Effect<boolean>;
    /** Completes once every status posted so far reached Gitea, was refused by it, or was given up. */
    readonly drained: Effect.Effect<void>;
  }
>()("calder/controller/Statuses") {}

interface Row {
  readonly id: number;
  readonly repo: string;
  readonly sha: string;
  readonly context: string;
  readonly state: StatusState;
  readonly description: string;
  readonly target_url: string;
  readonly created_at: number;
  readonly attempts: number;
  readonly failing_since: number | null;
}

/** Contexts sent at once. */
const sendsAtOnce = 8;

/** How long one attempt may take; Gitea answered in well under a second when it answered at all. */
const attemptFor = "30 seconds";

/**
 * How long a status is tried from its first failed attempt before it is given up, such as one of a commit
 * Gitea no longer has.
 */
const giveUpAfter = 24 * 3_600_000;

/** How long what needs a commit's statuses waits for them: Gitea took up to 5 minutes while it restarted. */
const lateAfter = 10 * 60_000;

/** When a status whose `attempts`th attempt failed is tried again: 1 second, doubling up to a minute. */
const backoff = (attempts: number) => Math.min(1_000 * 2 ** (attempts - 1), 60_000);

export const layer = Layer.effect(Statuses)(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const gitea = yield* Gitea;
    /** Rings when a status was posted. */
    const posted = yield* Queue.sliding<void>(1);

    const db = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    /**
     * The statuses that go next: the oldest waiting one of each context. A commit's combined status waits
     * for its steps' older ones, so Gitea never hears it passed before they did.
     */
    const heads = sql`statuses s where id in (select min(id) from statuses group by repo, sha, context)
        and not (context = 'calder' and exists (select 1 from statuses o
          where o.repo = s.repo and o.sha = s.sha and o.context != 'calder' and o.id < s.id))`;

    /** Those of `heads` whose next attempt is due, oldest first. */
    const next = (now: number) =>
      db(sql<Row>`select * from ${heads} and due_at <= ${now} order by id limit ${sendsAtOnce}`);

    const send = (row: Row) =>
      gitea
        .status(row.repo, row.sha, {
          context: row.context,
          state: row.state,
          description: row.description,
          targetUrl: row.target_url,
        })
        .pipe(
          Effect.timeout(attemptFor),
          Effect.andThen(db(sql`delete from statuses where id = ${row.id}`)),
          // Gitea doesn't answer: the status stays, and so do the later ones of its context, until it
          // has failed for a day. Its next attempt counts from this one's failure.
          Effect.catch((e) => {
            const now = Date.now();

            return row.failing_since !== null && now - row.failing_since > giveUpAfter
              ? Effect.logWarning(
                  `gave up the status ${row.context} for ${row.repo}@${row.sha.slice(0, 12)}`,
                  e,
                ).pipe(Effect.andThen(db(sql`delete from statuses where id = ${row.id}`)))
              : Effect.logWarning(
                  `status ${row.context} for ${row.repo}@${row.sha.slice(0, 12)} waits for Gitea`,
                  e,
                ).pipe(
                  Effect.andThen(
                    db(sql`update statuses set attempts = attempts + 1, failing_since = coalesce(failing_since, ${now}),
                      due_at = ${now + backoff(row.attempts + 1)} where id = ${row.id}`),
                  ),
                );
          }),
        );

    /** When the next of `heads` is due, or null when none waits. */
    const due = db(sql<{ at: number | null }>`select min(due_at) as at from ${heads}`).pipe(
      Effect.map((rows) => rows[0]?.at ?? null),
    );

    yield* Effect.gen(function* () {
      while (true) {
        const now = Date.now();
        const rows = yield* next(now);

        if (rows.length > 0) {
          yield* Effect.forEach(rows, send, {
            concurrency: "unbounded",
            discard: true,
          });
          continue;
        }

        // Nothing due: wait for a post, or for the next retry.
        const at = yield* due;

        yield* at === null
          ? Queue.take(posted)
          : Queue.take(posted).pipe(Effect.timeout(Math.max(0, at - Date.now())), Effect.ignore);
      }
    }).pipe(
      // A statement that failed, such as on a busy database, ends the round; the sender goes on.
      Effect.catchCause((cause) => Effect.logError("sending statuses failed", cause)),
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.forkScoped,
    );

    return {
      post: (repo, sha, status) =>
        Effect.uninterruptible(
          db(sql`insert into statuses (repo, sha, context, state, description, target_url, created_at, due_at)
            values (${repo}, ${sha}, ${status.context}, ${status.state}, ${status.description}, ${status.targetUrl},
              ${Date.now()}, 0)`).pipe(Effect.andThen(Queue.offer(posted, undefined))),
        ).pipe(Effect.asVoid),
      unsent: (repo, sha) =>
        db(sql`select 1 from statuses where repo = ${repo} and sha = ${sha}
          and created_at > ${Date.now() - lateAfter} limit 1`).pipe(
          Effect.map((rows) => rows.length > 0),
        ),
      drained: db(sql<{ n: number }>`select count(*) as n from statuses`).pipe(
        Effect.repeat({
          until: (rows) => (rows[0]?.n ?? 0) === 0,
          schedule: Schedule.spaced("10 millis"),
        }),
        Effect.asVoid,
      ),
    };
  }),
);
