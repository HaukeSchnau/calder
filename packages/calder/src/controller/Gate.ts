import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/**
 * One deploy job's point of no return (Task `pointOfNoReturn`). A superseded run's started deploy
 * finishes, unless its worker said it asks before its point of no return: then it stops until it asks.
 * Each of these is one synchronous transition, so a supersede and the worker's question can't both win.
 */
export interface Gate {
  /** The worker asks before its point of no return (WorkerServer `stoppable`). */
  readonly stoppable: () => void;
  /**
   * Whether the worker may pass its point of no return (WorkerServer `pass`): no once a supersede withdrew
   * the job. From a yes on, a supersede waits for the job, as for any deploy.
   */
  readonly pass: () => boolean;
  /**
   * Withdraws the job for a supersede once it may stop, at once or when its worker says so; never once it
   * passed. Completes once the job is forgotten (`forgets`), before its run records anything, so no
   * controller after a restart adopts it and answers its worker yes.
   */
  readonly withdraw: Effect.Effect<void>;
  /** How Jobs forgets the job: out of its jobs and its journal, so the worker's calls are refused. */
  readonly forgets: (forget: Effect.Effect<void>) => void;
  /** Whether a supersede withdrew the job, so its worker's result no longer counts. */
  readonly withdrawn: () => boolean;
}

export const make = (): Gate => {
  let state: "finishes" | "stoppable" | "passed" | "withdrawn" = "finishes";
  let superseded = false;
  let forget: Effect.Effect<void> = Effect.void;
  const stops = Deferred.makeUnsafe<void>();

  const settle = () => {
    if (!superseded || state !== "stoppable") return;
    state = "withdrawn";
    Deferred.doneUnsafe(stops, Effect.void);
  };

  return {
    stoppable: () => {
      if (state === "finishes") state = "stoppable";
      settle();
    },
    pass: () => {
      if (state === "withdrawn") return false;
      state = "passed";

      return true;
    },
    withdraw: Effect.suspend(() => {
      superseded = true;
      settle();

      return Deferred.await(stops).pipe(Effect.andThen(Effect.suspend(() => forget)));
    }),
    forgets: (how) => {
      forget = how;
    },
    withdrawn: () => state === "withdrawn",
  };
};
