import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const Trust = Schema.Literals(["pr", "trusted"]);

export type Trust = typeof Trust.Type;

export const RunStatus = Schema.Literals([
  "queued",
  "planning",
  "running",
  "passed",
  "failed",
  "cancelled",
  "errored",
]);

export type RunStatus = typeof RunStatus.Type;

/** A run with one of these statuses has ended. */
export const ended: ReadonlySet<RunStatus> = new Set(["passed", "failed", "cancelled", "errored"]);

export const StepStatus = Schema.Literals([
  /** Waiting for the steps it depends on. */
  "pending",
  /** Ready, waiting for a slot. */
  "queued",
  "running",
  "passed",
  /** Passed earlier with the same key; this run reused the result. */
  "reused",
  "failed",
  /** Crashed or threw something that isn't a Calder.Failure. */
  "died",
  /** A step it depends on didn't pass. */
  "blocked",
  "cancelled",
  /**
   * Ended without doing its work, and its `error` says why: a newer run's same step took the deploy
   * lease, the task exited with its `skipCode`, or a step it depends on was skipped.
   */
  "skipped",
]);

export type StepStatus = typeof StepStatus.Type;

export const StepKind = Schema.Literals(["build", "setup", "task", "action", "output", "deploy"]);

export type StepKind = typeof StepKind.Type;

export const Event = Schema.Union([
  Schema.TaggedStruct("PullRequest", {
    number: Schema.Number,
    base: Schema.String,
    head: Schema.String,
    fork: Schema.optional(Schema.Boolean),
  }),
  Schema.TaggedStruct("PullRequestClosed", {
    number: Schema.Number,
    base: Schema.String,
    head: Schema.String,
  }),
  Schema.TaggedStruct("Push", { branch: Schema.String }),
  Schema.TaggedStruct("Schedule", { cron: Schema.String }),
  /** A run of `branch`'s head started by hand. Older runs lack `branch` and count as the default branch's. */
  Schema.TaggedStruct("Manual", {
    inputs: Schema.Record(Schema.String, Schema.Unknown),
    branch: Schema.optional(Schema.String),
  }),
  /** A working copy checked before it is pushed (`calder check`), pushed as `ref`. It runs what a pull request would. */
  Schema.TaggedStruct("Check", {
    ref: Schema.String,
    base: Schema.String,
    background: Schema.optional(Schema.Boolean),
  }),
]);

export type Event = typeof Event.Type;

/** What `calder check --release` pushes its working copy as, so a project has one release check at a time. */
export const releaseRef = "calder/check/release";

/** Whether the run is the full check of a release, which goes before other work (Slots `foremost`). */
export const isRelease = (event: Event) =>
  event._tag === "Check" && event.ref === releaseRef && event.background !== true;

export const Commit = Schema.Struct({
  sha: Schema.String,
  /** jj change id from the commit's `change-id` header, when jj wrote it. */
  changeId: Schema.NullOr(Schema.String),
  title: Schema.String,
  author: Schema.String,
  timestamp: Schema.Number,
});

export type Commit = typeof Commit.Type;

/** A pull request Calder merges once it is green and up to date with its base. */
export const MergeRequest = Schema.Struct({
  project: Schema.String,
  pr: Schema.Number,
  status: Schema.Literals([
    "waiting",
    "updating",
    "dropped",
    "merged",
    "failed",
    "closed",
    /** Taken back with `calder merge --cancel`. */
    "cancelled",
  ]),
  message: Schema.NullOr(Schema.String),
  requestedAt: Schema.Number,
});

export type MergeRequest = typeof MergeRequest.Type;

/**
 * A request as asking for it left it, with what Calder said when it last dropped, set aside or refused the
 * pull request, which asking again cleared.
 */
export const MergeRequested = Schema.Struct({
  ...MergeRequest.fields,
  refused: Schema.optional(Schema.String),
});

export type MergeRequested = typeof MergeRequested.Type;

/** A run as the merge queue names it, with its first step that waits and what for, while it is pending. */
export const QueueRun = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  waiting: Schema.NullOr(Schema.Struct({ step: Schema.String, reason: Schema.String })),
});

export type QueueRun = typeof QueueRun.Type;

/**
 * What keeps a base's other merge requests waiting at the queue's last tick: Calder making a train or an
 * update, a train whose run is pending, or a request whose update's run is pending.
 */
export const MergeHold = Schema.Union([
  /** Absent from controllers before they were added, except the tag. */
  Schema.TaggedStruct("Making", {
    since: Schema.optional(Schema.Number),
    /** The pull requests it merges. */
    prs: Schema.optional(Schema.Array(Schema.Number)),
    /** Whether it merges the base into the one pull request's branch rather than making a train. */
    update: Schema.optional(Schema.Boolean),
    /** The generated files it makes now, such as `building packages.generated`. */
    step: Schema.optional(Schema.String),
  }),
  Schema.TaggedStruct("Train", { run: Schema.NullOr(QueueRun), prs: Schema.Array(Schema.Number) }),
  Schema.TaggedStruct("Update", { pr: Schema.Number, run: Schema.NullOr(QueueRun) }),
]);

export type MergeHold = typeof MergeHold.Type;

/** A project's open merge requests by base, each base's in the order Calder takes them. */
export const MergeQueue = Schema.Array(
  Schema.Struct({
    base: Schema.String,
    hold: Schema.NullOr(MergeHold),
    requests: Schema.Array(Schema.Struct({ ...MergeRequest.fields, run: Schema.NullOr(QueueRun) })),
  }),
);

export type MergeQueue = typeof MergeQueue.Type;

/** A deploy whose host's agent is away, as a sleeping laptop's is: since when, and whether it was seen leaving. */
export const AwayDeploy = Schema.Struct({
  step: Schema.String,
  host: Schema.String,
  /** When the agent left, or with `left` false the controller's start, which it hasn't connected since. */
  since: Schema.Number,
  left: Schema.Boolean,
});

export type AwayDeploy = typeof AwayDeploy.Type;

export const Run = Schema.Struct({
  id: Schema.String,
  project: Schema.String,
  /** Increments per project, for humans: "studienbuch #412". */
  number: Schema.Number,
  event: Event,
  commit: Commit,
  /** Pull request title, when the run is for one. */
  title: Schema.NullOr(Schema.String),
  trust: Trust,
  status: RunStatus,
  createdAt: Schema.Number,
  startedAt: Schema.NullOr(Schema.Number),
  /** When its plan was ready and its steps could start. Absent from controllers before it was added. */
  plannedAt: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /**
   * Why its first plan job's worker ended without a result, such as killed for memory, so the run planned a
   * second time. Null for a run that planned once, absent from controllers before it was added.
   */
  planDied: Schema.optionalKey(Schema.NullOr(Schema.String)),
  finishedAt: Schema.NullOr(Schema.Number),
  /** Why the run errored before its steps could run, such as a plan error. */
  error: Schema.NullOr(Schema.String),
  traceId: Schema.NullOr(Schema.String),
  /** Counts by status, for lists, where a task whose `each` matched no file counts as `no-files`. */
  counts: Schema.Record(Schema.String, Schema.Number),
  /**
   * The deploys a running run waits for when they are all it waits for, and their hosts' agents are away.
   * It holds nothing else, and runs them once the agents are back. Absent otherwise, and from older
   * controllers.
   */
  away: Schema.optionalKey(Schema.Array(AwayDeploy)),
});

export type Run = typeof Run.Type;

/** A value a step produced, ready to show. */
export const Value = Schema.Struct({
  /** `Calder.Result` class id such as `@calder-ci/std/Release/Live`, or null for plain data. */
  type: Schema.NullOr(Schema.String),
  render: Schema.NullOr(Schema.Literals(["link", "text"])),
  label: Schema.NullOr(Schema.String),
  /** Short text for the UI: a store path, a URL, a tag and its fields. */
  text: Schema.String,
  json: Schema.Unknown,
});

export type Value = typeof Value.Type;

export const StepError = Schema.Struct({
  tag: Schema.String,
  message: Schema.String,
  /** The last lines of output before the failure. */
  excerpt: Schema.String,
});

export type StepError = typeof StepError.Type;

/** A worker that runs one of a step's jobs right now. */
export const Worker = Schema.Struct({
  job: Schema.String,
  /** Whether an agent runs it rather than the controller's host. */
  agent: Schema.Boolean,
  /** The agent's name, or the controller's host name. */
  on: Schema.String,
  /** The systemd unit of a worker on the controller's host, such as `calder-job-pr@dd11110ebd63d712.service`. */
  unit: Schema.NullOr(Schema.String),
  shard: Schema.NullOr(Schema.Number),
  /** When the worker wrote the latest log line it sent; null before its first. */
  said: Schema.NullOr(Schema.Number),
});

export type Worker = typeof Worker.Type;

export const StepRun = Schema.Struct({
  runId: Schema.String,
  name: Schema.String,
  kind: StepKind,
  status: StepStatus,
  /** Content key: same key means same inputs, so same color in the UI. Builds use the derivation. */
  key: Schema.NullOr(Schema.String),
  /** The run whose result was reused; null for a build whose output already existed. */
  reusedFrom: Schema.NullOr(Schema.Struct({ id: Schema.String, number: Schema.Number })),
  /**
   * For a task that ran: the latest earlier run in which its key had the other outcome. Either the key
   * misses an input, or the task is flaky.
   */
  contradicts: Schema.NullOr(Schema.Struct({ id: Schema.String, number: Schema.Number })),
  needs: Schema.Array(Schema.String),
  exits: Schema.Array(Schema.String),
  after: Schema.Array(Schema.String),
  /** Always empty: a `calder` CLI from before Calder dropped branch protection's required checks decodes it. */
  required: Schema.Array(Schema.String),
  target: Schema.Boolean,
  /** An action with `grants: { deploy: true }`: the step behind a rollout. */
  deploys: Schema.Boolean,
  /** What it runs: the flake attribute, the command, or the action name. */
  detail: Schema.String,
  queuedAt: Schema.NullOr(Schema.Number),
  startedAt: Schema.NullOr(Schema.Number),
  finishedAt: Schema.NullOr(Schema.Number),
  /** Median duration of the step's last ten executions, for progress and scheduling. */
  expectedMs: Schema.NullOr(Schema.Number),
  /** The platform a task asked for; one other than the controller's runs on an agent of it. */
  platform: Schema.NullOr(Schema.String),
  attempts: Schema.Number,
  shards: Schema.NullOr(Schema.Number),
  value: Schema.NullOr(Value),
  /** Why the step failed, died or, with the tag `Skipped` or `SkippedByTask`, was skipped. */
  error: Schema.NullOr(StepError),
  /**
   * Why a build's output could not go to the binary cache. The run goes on without it, and hosts that
   * would have fetched the output build it themselves.
   */
  publishError: Schema.NullOr(Schema.String),
  cpuSeconds: Schema.NullOr(Schema.Number),
  memoryPeakBytes: Schema.NullOr(Schema.Number),
  spanId: Schema.NullOr(Schema.String),
  /** Each test once, with its last outcome. `flaky` of the passed ones failed first and passed on a retry. */
  tests: Schema.NullOr(
    Schema.Struct({
      passed: Schema.Number,
      failed: Schema.Number,
      skipped: Schema.Number,
      flaky: Schema.Number,
    }),
  ),
  /** For a task with `each`: its files, how many ran rather than being reused, and how many passed only on retry. */
  files: Schema.NullOr(
    Schema.Struct({ total: Schema.Number, ran: Schema.Number, flaky: Schema.Number }),
  ),
  /** A task's outputs, also those a failed task wrote, at the store path the controller serves at `outputPath`. */
  outputs: Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String })),
  /**
   * What a step that hasn't started waits for: steps it depends on, a slot and who holds them, a setup,
   * an agent or the deploy lease. Absent from controllers before it was added.
   */
  waiting: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The workers of a step that hasn't ended, in a run's detail. Absent from controllers before it was added. */
  workers: Schema.optionalKey(Schema.Array(Worker)),
  /** On a deploy's or a preview's critical path, so it takes the latency lane. */
  critical: Schema.optionalKey(Schema.Boolean),
});

export type StepRun = typeof StepRun.Type;

/** A task whose `each` matched no file: it counts as reused, though nothing was there to reuse. */
export const noFiles = (step: Pick<StepRun, "status" | "files">) =>
  step.status === "reused" && step.files?.total === 0;

/**
 * A setup that never ran because no task of its run that starts from it ran. It counts as reused and
 * never queued, which a setup that was asked for always did.
 */
export const unneeded = (step: Pick<StepRun, "kind" | "status" | "queuedAt">) =>
  step.kind === "setup" && step.status === "reused" && step.queuedAt === null;

/**
 * Where the controller serves a step's output, relative to the UI's page: a file as it is, a directory
 * as a list of links.
 */
export const outputPath = (runId: string, step: string, output: string) =>
  `outputs/${[runId, step, output].map(encodeURIComponent).join("/")}`;

export const TestResult = Schema.Struct({
  runId: Schema.String,
  step: Schema.String,
  suite: Schema.String,
  name: Schema.String,
  file: Schema.NullOr(Schema.String),
  status: Schema.Literals(["passed", "failed", "skipped", "timeout"]),
  durationMs: Schema.Number,
  message: Schema.NullOr(Schema.String),
  /** Passed and failed on the same key in recent runs. */
  flaky: Schema.Boolean,
});

export type TestResult = typeof TestResult.Type;

/**
 * A file of an `each` task that failed in its job and passed when it ran again, with only the files that
 * failed or in a `Step.retry` of its job: flaky, or another file of its job left state behind that it depends on.
 */
export const RetriedFile = Schema.Struct({
  step: Schema.String,
  file: Schema.String,
  /** The job it failed in, null for results from before Calder recorded jobs, and the other files of that job. */
  job: Schema.NullOr(Schema.Number),
  companions: Schema.Array(Schema.String),
  /** Other runs in which it passed only on retry, newest first. */
  others: Schema.Array(Schema.Struct({ id: Schema.String, number: Schema.Number })),
  /** The files that shared its job every time; null until it passed only on retry in another run too. */
  suspects: Schema.NullOr(Schema.Array(Schema.String)),
});

export type RetriedFile = typeof RetriedFile.Type;

export const RunDetail = Schema.Struct({
  /** The last change included; apply only changes with a higher seq. */
  seq: Schema.Number,
  run: Run,
  steps: Schema.Array(StepRun),
  /** Failing tests of this run, with flakiness from history. */
  failingTests: Schema.Array(TestResult),
  retried: Schema.Array(RetriedFile),
  /** Other runs of the same change or pull request, newest first. */
  siblings: Schema.Array(Run),
});

export type RunDetail = typeof RunDetail.Type;

export const LogLine = Schema.Struct({
  step: Schema.String,
  /** Shard number for sharded tasks. */
  shard: Schema.NullOr(Schema.Number),
  stream: Schema.Literals(["stdout", "stderr", "calder"]),
  level: Schema.Literals(["debug", "info", "warn", "error"]),
  timestamp: Schema.Number,
  text: Schema.String,
});

export type LogLine = typeof LogLine.Type;

/** A line as the `logs` RPC serves it. */
export const LogEntry = Schema.Struct({
  ...LogLine.fields,
  /** Position in the log as the controller serves it; `before` pages back by it. */
  index: Schema.Number,
});

export type LogEntry = typeof LogEntry.Type;

/**
 * A span of a run's trace. Calder's own spans carry `calder.project`, `calder.run`, `calder.step`, `calder.kind`,
 * `calder.status` and `calder.key`; Nix activities carry `nix.activity` and `nix.drv`; deploy calls carry
 * `http.url`, `http.status` and `calder.fence`.
 */
export const Span = Schema.Struct({
  spanId: Schema.String,
  parentId: Schema.NullOr(Schema.String),
  name: Schema.String,
  /** Unix ms. */
  start: Schema.Number,
  end: Schema.Number,
  status: Schema.Literals(["ok", "error", "unset"]),
  attributes: Schema.Record(Schema.String, Schema.String),
});

export type Span = typeof Span.Type;

export const Deployment = Schema.Struct({
  project: Schema.String,
  host: Schema.String,
  revision: Schema.NullOr(Schema.String),
  storePath: Schema.NullOr(Schema.String),
  /** The revision the host was asked for but hasn't activated, such as an incompatible release. */
  pending: Schema.NullOr(Schema.String),
  previous: Schema.NullOr(Schema.String),
  since: Schema.NullOr(Schema.Number),
  healthy: Schema.NullOr(Schema.Boolean),
  url: Schema.NullOr(Schema.String),
  /** The run deploying here right now. */
  deployingRun: Schema.NullOr(Schema.String),
});

export type Deployment = typeof Deployment.Type;

/** A footprint record an audit found wrong (see the controller's `audit`). */
export const AuditMismatch = Schema.Struct({
  attr: Schema.String,
  revision: Schema.String,
  at: Schema.Number,
  /** The derivation the record said, and what a fresh evaluation gave. */
  recorded: Schema.NullOr(Schema.String),
  evaluated: Schema.NullOr(Schema.String),
  /** What the fresh evaluation read that the record didn't. */
  missed: Schema.Array(Schema.String),
});

export type AuditMismatch = typeof AuditMismatch.Type;

/** Where a deploying project's default branch stands: what is deployed, how far the head is ahead, and the next retry. */
export const Delivery = Schema.Struct({
  /** The default branch's head. */
  head: Schema.String,
  /** The newest revision of the default branch whose deploying run passed; null without one in retention. */
  revision: Schema.NullOr(Schema.String),
  /** First-parent commits from it to the head, and when the oldest of them was made. Null at the head, or when unknown. */
  behind: Schema.NullOr(Schema.Struct({ commits: Schema.Number, since: Schema.Number })),
  /** The head's newest push run ended without deploying it, rather than still running toward it. */
  stalled: Schema.Boolean,
  /** The head's failed run Calder reruns at `at`, which is the head's `attempt`th failed run. Null when nothing is due. */
  retry: Schema.NullOr(
    Schema.Struct({ runId: Schema.String, at: Schema.Number, attempt: Schema.Number }),
  ),
});

export type Delivery = typeof Delivery.Type;

export const Project = Schema.Struct({
  name: Schema.String,
  repo: Schema.String,
  /**
   * The `owner/name` that the URLs of a repository on Tangled end in, where `repo` is its DID. Absent while the
   * controller doesn't know it. Older controllers send none.
   */
  address: Schema.optional(Schema.String),
  defaultBranch: Schema.String,
  /** Latest run on the default branch. */
  main: Schema.NullOr(Run),
  deployments: Schema.Array(Deployment),
  /** The last 20 runs on the default branch, oldest first, for sparklines. */
  history: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: RunStatus,
      durationMs: Schema.NullOr(Schema.Number),
    }),
  ),
  /** Footprint records audits found wrong in the last two weeks. Older controllers send none. */
  audits: Schema.optional(Schema.Array(AuditMismatch)),
  /** For a project whose pushes deploy. Older controllers send none. */
  delivery: Schema.optional(Schema.NullOr(Delivery)),
});

export type Project = typeof Project.Type;

/** A switch a host's reconciler started: an apply of a promoted generation, or a trial (`Deploy.trial`). */
export const HostApply = Schema.Struct({
  kind: Schema.Literals(["apply", "trial"]),
  system: Schema.String,
  /** The generation it applied, or the fence a trial ran under. */
  generation: Schema.Number,
  status: Schema.Literals(["applying", "applied", "failed", "died"]),
  /** Why it failed or died, or "". */
  reason: Schema.String,
  /** The run and step whose log it writes: a trial's, or the promotion's of the generation it applied. */
  run: Schema.NullOr(Schema.String),
  step: Schema.NullOr(Schema.String),
  startedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
});

export type HostApply = typeof HostApply.Type;

/** A host agents deploy (`agents.deploys`), and what its deploying agent last reported it runs. */
export const HostState = Schema.Struct({
  host: Schema.String,
  /** The agent that deploys it. */
  agent: Schema.String,
  connected: Schema.Boolean,
  /** When its agent disconnected, while it is away and the controller saw it leave. */
  leftAt: Schema.NullOr(Schema.Number),
  /** The system it runs, or null: never reported, or its agent sent none (older agents). */
  running: Schema.NullOr(Schema.String),
  /** The system it boots, null as `running` is. */
  profile: Schema.NullOr(Schema.String),
  /** When its agent last reported, or null if it never did. */
  reportedAt: Schema.NullOr(Schema.Number),
  /** The last switch its reconciler started, or null. Older controllers send none. */
  apply: Schema.optional(Schema.NullOr(HostApply)),
  /** What it should run: its newest promotion, or null before any. Older controllers send none. */
  desired: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        generation: Schema.Number,
        system: Schema.String,
        run: Schema.String,
        step: Schema.String,
        at: Schema.Number,
      }),
    ),
  ),
  /**
   * Since when it hasn't run what it should, or null while it does (Hosts `driftSince`). Older controllers
   * send none.
   */
  driftSince: Schema.optional(Schema.NullOr(Schema.Number)),
});

export type HostState = typeof HostState.Type;

export const Overview = Schema.Struct({
  /** The last change included; apply only changes with a higher seq. */
  seq: Schema.Number,
  /** The controller's host, as its deployments name it. */
  host: Schema.String,
  /** Where people sign in to the app, such as `https://calder.example/app`; null without the web app. */
  app: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  projects: Schema.Array(Project),
  /** Runs that are queued, planning or running. */
  active: Schema.Array(Run),
  /** Recent runs across projects, newest first. */
  recent: Schema.Array(Run),
  /** Slot use right now on the controller's host. */
  slots: Schema.Struct({
    tasks: Schema.Number,
    tasksMax: Schema.Number,
    builds: Schema.Number,
    buildsMax: Schema.Number,
  }),
  /** The controller's Calder build, which its agents switch to. Older controllers send none. */
  build: Schema.optional(Schema.String),
  /** Agents on other hosts seen since the controller started, and their slot use. */
  agents: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      platform: Schema.String,
      slots: Schema.Number,
      running: Schema.Number,
      connected: Schema.Boolean,
      build: Schema.String,
      compatibility: Schema.Number,
      /** Has the controller's compatibility version; other agents get no jobs. */
      current: Schema.Boolean,
      /** Takes no new jobs until its own have ended and it runs the controller's build. */
      switching: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      /** Takes evaluation jobs only, for any platform. */
      evaluator: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      /** Takes evaluation jobs beside its others (`calder agent --evaluation-store`). */
      evaluates: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      /** Takes little but other systems' tasks that may run on its own (`calder agent --portable-only`). */
      portableOnly: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      /** Why its host admits no job now (`calder agent --admission`), or null; it then takes only deploys. */
      refusing: Schema.NullOr(Schema.String).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed(null)),
      ),
      /** Why its host takes no new Nix builds now (`calder agent --build-min-free`), or null. */
      refusingBuilds: Schema.NullOr(Schema.String).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed(null)),
      ),
      /** When it disconnected, while it is away and the controller saw it leave. */
      leftAt: Schema.NullOr(Schema.Number).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed(null)),
      ),
    }),
  ),
  /**
   * What keeps each agent's memory from its next job: the bytes its host has free past its headroom (`live`,
   * null while unknown) or its jobs may fill, who reserved how much of them, and what waits for room it
   * keeps. Older controllers send none.
   */
  reservations: Schema.optional(
    Schema.Array(
      Schema.Struct({
        agent: Schema.String,
        live: Schema.Boolean,
        free: Schema.NullOr(Schema.Number),
        /**
         * What of `free` the next job may take, beside what running jobs reserved but don't hold yet and what is kept
         * for waiting ones. Null as `free` is, and while the agent runs nothing, since its first job may be of any size;
         * older controllers don't send it.
         */
        room: Schema.optional(Schema.NullOr(Schema.Number)),
        by: Schema.Array(Schema.Struct({ what: Schema.String, bytes: Schema.Number })),
        waiting: Schema.Array(Schema.Struct({ what: Schema.String, bytes: Schema.Number })),
        /** How many of its slots jobs take, and of its evaluations' own. Older controllers send neither. */
        slots: Schema.optional(Schema.Struct({ taken: Schema.Number, of: Schema.Number })),
        evaluations: Schema.optional(
          Schema.NullOr(Schema.Struct({ taken: Schema.Number, of: Schema.Number })),
        ),
        /** Whether its host stalls on memory, which keeps jobs from starting beside others. */
        stalls: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  /** The hosts agents deploy, by name. Older controllers send none. */
  hosts: Schema.optional(Schema.Array(HostState)),
});

export type Overview = typeof Overview.Type;

export const StepStats = Schema.Struct({
  project: Schema.String,
  step: Schema.String,
  /** Recent executions, oldest first. */
  samples: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      status: StepStatus,
      durationMs: Schema.NullOr(Schema.Number),
      queueMs: Schema.NullOr(Schema.Number),
      reused: Schema.Boolean,
      finishedAt: Schema.Number,
    }),
  ),
});

export type StepStats = typeof StepStats.Type;

export const Metrics = Schema.Struct({
  /** Samples of a running step's cgroup, oldest first. */
  samples: Schema.Array(
    Schema.Struct({
      timestamp: Schema.Number,
      cpuPercent: Schema.Number,
      memoryBytes: Schema.Number,
    }),
  ),
});

export type Metrics = typeof Metrics.Type;

/** A deploy Calder made: one promotion of one revision to one host. */
export const DeploymentRecord = Schema.Struct({
  project: Schema.String,
  host: Schema.String,
  revision: Schema.String,
  storePath: Schema.String,
  runId: Schema.String,
  runNumber: Schema.Number,
  at: Schema.Number,
});

export type DeploymentRecord = typeof DeploymentRecord.Type;

/**
 * Pushed to UI subscribers whenever something changes. `seq` rises by one per change, so a client can
 * tell whether it missed one and reload.
 */
export const Change = Schema.Union([
  Schema.TaggedStruct("RunChanged", { seq: Schema.Number, run: Run }),
  Schema.TaggedStruct("StepChanged", {
    seq: Schema.Number,
    step: StepRun,
    /** Failing tests of the step, when it just failed. */
    failingTests: Schema.Array(TestResult),
  }),
  Schema.TaggedStruct("DeploymentChanged", { seq: Schema.Number, deployment: Deployment }),
  Schema.TaggedStruct("DeploymentRecorded", { seq: Schema.Number, record: DeploymentRecord }),
]);

export type Change = typeof Change.Type;
