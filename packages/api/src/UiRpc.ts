import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import {
  AuditMismatch,
  Change,
  DeploymentRecord,
  LogEntry,
  MergeQueue,
  MergeRequest,
  MergeRequested,
  Metrics,
  Overview,
  Run,
  RunDetail,
  Span,
  StepStats,
  TestResult,
} from "./Domain.ts";

export class NotFound extends Schema.TaggedError<NotFound>("@calder-ci/api/NotFound")("NotFound", {
  what: Schema.String,
}) {
  override get message() {
    return `Calder has no record of ${this.what}`;
  }
}

export class Refused extends Schema.TaggedError<Refused>("@calder-ci/api/Refused")("Refused", {
  reason: Schema.String,
  /** What was wrong with the operator token, when that is why (`Operator`). */
  token: Schema.optional(Schema.Literals(["missing", "wrong"])),
}) {
  override get message() {
    return this.reason;
  }
}

/** The stored part of a log couldn't be read, which says nothing about whether it has lines. */
export class LogsUnread extends Schema.TaggedError<LogsUnread>("@calder-ci/api/LogsUnread")(
  "LogsUnread",
  { reason: Schema.String },
) {
  override get message() {
    return `the stored log couldn't be read, try again: ${this.reason}`;
  }
}

/**
 * On the calls that merge, start, repeat, stop or audit something. Each listener of the controller brings its own: the
 * private one asks for the operator token as `authorization: Bearer <token>`, and the web app's sign-in is enough.
 */
export class Operator extends RpcMiddleware.Service<Operator>()("@calder-ci/api/Operator", {
  error: Refused,
}) {}

/** What the web UI asks the controller. Served over a WebSocket at `/rpc`. */
export class UiRpcs extends RpcGroup.make(
  Rpc.make("overview", { success: Overview }),
  /** Every change as it happens. The UI applies them to what it loaded. */
  Rpc.make("changes", { success: Change, stream: true }),
  Rpc.make("runs", {
    payload: {
      project: Schema.optional(Schema.String),
      /** Only runs of this pull request. */
      pullRequest: Schema.optional(Schema.Number),
      limit: Schema.optional(Schema.Number),
      /** Runs created before this time, for paging. */
      before: Schema.optional(Schema.Number),
    },
    /** `seq` is the last change included; apply only changes with a higher one. */
    success: Schema.Struct({ seq: Schema.Number, runs: Schema.Array(Run) }),
  }),
  Rpc.make("run", { payload: { id: Schema.String }, success: RunDetail, error: NotFound }),
  /**
   * History from vitals' hub, then live lines while the step runs. `limit` keeps the last lines of the
   * history (default 5000); `before` pages back from a line's `index`. Fails with `LogsUnread` before
   * the first line when it needs the hub and can't read it.
   */
  Rpc.make("logs", {
    payload: {
      runId: Schema.String,
      step: Schema.optional(Schema.String),
      follow: Schema.optional(Schema.Boolean),
      limit: Schema.optional(Schema.Number),
      before: Schema.optional(Schema.Number),
    },
    success: LogEntry,
    error: Schema.Union([NotFound, LogsUnread]),
    stream: true,
  }),
  /** The run's trace from vitals' hub: steps, Nix builds, HTTP calls of deploys. */
  Rpc.make("trace", {
    payload: { runId: Schema.String },
    success: Schema.Array(Span),
    error: NotFound,
  }),
  Rpc.make("stepStats", {
    payload: { project: Schema.String, step: Schema.String },
    success: StepStats,
  }),
  /** Deploys Calder made, newest first. */
  Rpc.make("deployments", {
    payload: {
      project: Schema.String,
      host: Schema.optional(Schema.String),
      limit: Schema.optional(Schema.Number),
    },
    success: Schema.Array(DeploymentRecord),
  }),
  Rpc.make("stepMetrics", {
    payload: { runId: Schema.String, step: Schema.String },
    success: Metrics,
    error: NotFound,
  }),
  Rpc.make("testHistory", {
    payload: { project: Schema.String, suite: Schema.String, name: Schema.String },
    success: Schema.Array(TestResult),
  }),
  /**
   * Starts a run of the default branch head, or of a branch, with manual inputs; or, with `schedule`,
   * the run one of the project's schedules starts.
   */
  Rpc.make("trigger", {
    payload: {
      project: Schema.String,
      branch: Schema.optional(Schema.String),
      inputs: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      schedule: Schema.optional(Schema.String),
    },
    success: Run,
    error: Schema.Union([NotFound, Refused]),
  }).middleware(Operator),
  /**
   * Evaluates the project's default branch head afresh and drops the footprint records that disagree,
   * as the nightly audit does.
   */
  Rpc.make("audit", {
    payload: {
      project: Schema.String,
      /**
       * Names one `calder audit`, which asks again under it after a dropped connection: it then gets the
       * audit it started, also one that ended meanwhile, instead of starting another.
       */
      request: Schema.optional(Schema.String),
    },
    success: Schema.Array(AuditMismatch),
    error: NotFound,
  }).middleware(Operator),
  /**
   * Runs a working copy that `calder check` pushed as `ref` (under `calder/check/`) the way a pull request
   * would. A newer check of the same ref replaces an older one; a background check only takes slots
   * nothing else wants.
   */
  Rpc.make("check", {
    payload: {
      repo: Schema.String,
      ref: Schema.String,
      sha: Schema.String,
      background: Schema.optional(Schema.Boolean),
    },
    success: Run,
    error: Schema.Union([NotFound, Refused]),
  }).middleware(Operator),
  Rpc.make("cancel", {
    payload: { runId: Schema.String },
    error: Schema.Union([NotFound, Refused]),
  }).middleware(Operator),
  /** Merges a pull request once it is green, bringing it up to date with its base first when it falls behind. */
  Rpc.make("merge", {
    payload: { project: Schema.String, pr: Schema.Number },
    success: MergeRequested,
    error: Refused,
  }).middleware(Operator),
  /** Takes a merge request back. The pull request's own run goes on. */
  Rpc.make("cancelMerge", {
    payload: { project: Schema.String, pr: Schema.Number },
    success: MergeRequest,
    error: Refused,
  }).middleware(Operator),
  Rpc.make("merges", { payload: { project: Schema.String }, success: Schema.Array(MergeRequest) }),
  /** The open merge requests, what each base waits for, and each request's newest run. */
  Rpc.make("mergeQueue", { payload: { project: Schema.String }, success: MergeQueue }),
  /** Runs a run's revision and event again, taking the steps that passed in it unless `force`. */
  Rpc.make("rerun", {
    payload: { runId: Schema.String, force: Schema.optional(Schema.Boolean) },
    success: Run,
    error: Schema.Union([NotFound, Refused]),
  }).middleware(Operator),
) {}
