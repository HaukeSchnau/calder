/**
 * What the controller and its workers say to each other. Workers run user code (planning, tasks,
 * actions) as unprivileged users in systemd units; they call the controller over a unix socket and
 * authenticate every call with their job's token. Agents on other hosts (`calder agent`) start workers
 * for their platform, and those call the same RPCs over a WebSocket.
 */
import { Domain } from "@calder-ci/api";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

export const Reuse = Schema.Literals(["all", "builds", "none"]);

/** What a host must show after its switch (`Deploy.host`'s probes). */
export const Probes = Schema.Struct({
  units: Schema.Array(Schema.String),
  urls: Schema.Array(Schema.String),
  withinMs: Schema.Number,
});

export type Probes = typeof Probes.Type;

export const DeploySpec = Schema.Struct({
  host: Schema.String,
  /** The step whose value is the system's store path. */
  system: Schema.String,
  probes: Probes,
  /** A trial (`Deploy.trial`), which the host's reconciler runs. Older plans lack it. */
  trial: Schema.optional(Schema.Boolean),
  /** A promotion that passes without waiting for its apply (`Deploy.promote`). Older plans lack it. */
  promote: Schema.optional(Schema.Boolean),
});

export const PlannedStep = Schema.Struct({
  name: Schema.String,
  kind: Domain.StepKind,
  needs: Schema.Array(Schema.String),
  exits: Schema.Array(Schema.String),
  after: Schema.Array(Schema.String),
  /**
   * The steps among `after` on this one's critical path (a task's `gate`). Older plans lack it, and
   * older controllers order by `after` alone.
   */
  gates: Schema.optional(Schema.Array(Schema.String)),
  target: Schema.Boolean,
  neverReuse: Schema.Boolean,
  /**
   * On the critical path of a deploy or a preview: the step deploys, or one that does depends on it. Such
   * steps take the latency lane, ahead of checks nobody waits on. Older plans lack it.
   */
  critical: Schema.optional(Schema.Boolean),
  /**
   * Waits for a deploy of its run without being on a critical path, such as the upload of a release its
   * promotion deployed. In a default-branch run, such a task counts an hour more of waiting for a slot
   * (Slots `follows`). Older plans lack it.
   */
  afterDeploy: Schema.optional(Schema.Boolean),
  /** What it runs, for people: the attribute, the command or the action. */
  detail: Schema.String,
  /**
   * How long one of its jobs may run, in ms, by its `Step.timeout` and `Step.retry` (worker/Steps.ts
   * `limit`), which the controller enforces as well. Absent where nothing bounds it, and in older plans.
   */
  timeout: Schema.optional(Schema.Number),
  /** The derivation, its output and the system it builds for, when the plan could evaluate them. */
  build: Schema.NullOr(
    Schema.Struct({
      attr: Schema.String,
      drv: Schema.NullOr(Schema.String),
      out: Schema.NullOr(Schema.String),
      system: Schema.NullOr(Schema.String),
      /** Memory it holds of an agent's while it runs (`Nix.build`'s `reserve`). Older plans lack it. */
      reserve: Schema.optional(
        Schema.Struct({ agent: Schema.String, memory: Schema.Int.check(Schema.isGreaterThan(0)) }),
      ),
      /** The agent that should build it (`Nix.build`'s `prefer`). Older plans lack it. */
      prefer: Schema.optional(Schema.String),
    }),
  ),
  /** A setup: the key its prepared workspace is kept under, and where it runs. */
  setup: Schema.NullOr(
    Schema.Struct({
      deps: Schema.String,
      platform: Schema.NullOr(Schema.String),
      /** Other systems whose agents may run it: those its tasks may run on (`task.systems`). Older plans lack it. */
      systems: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  task: Schema.NullOr(
    Schema.Struct({
      /** The dev shell's attribute path, or null for the host's PATH. */
      shell: Schema.NullOr(Schema.String),
      /** Hash of everything but the values the command interpolates. */
      keyBase: Schema.String,
      inputs: Schema.Array(Schema.String),
      interpolates: Schema.Array(Schema.String),
      shards: Schema.NullOr(Schema.Number),
      /**
       * For a task with `each`: every file with its own key, whether it runs even when that key passed, and
       * whether it may call the host's Nix, whose version then counts too. Older plans lack `nix`.
       */
      each: Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            file: Schema.String,
            key: Schema.String,
            always: Schema.Boolean,
            nix: Schema.optional(Schema.Boolean),
          }),
        ),
      ),
      /** The key of the prepared workspace the task starts from: its setup's, or (without one) a hash of manifests, lockfiles, patches, `.ci/`, `flake.lock` and the dev shell. */
      deps: Schema.String,
      outputs: Schema.Array(Schema.String),
      secrets: Schema.Array(Schema.String),
      platform: Schema.NullOr(Schema.String),
      /** False when the task must run on the controller's host; plans from before it was added lack it. */
      offload: Schema.optional(Schema.Boolean),
      /** True when the task runs on agents only (Task `offload: "always"`). Older plans lack it. */
      agentsOnly: Schema.optional(Schema.Boolean),
      /**
       * Other systems whose agents may run the task when it offloads: the Linux systems whose dev shells of
       * the task and its setup evaluated. Its result counts under its key, as if it ran on the run's system.
       * Older plans lack it.
       */
      systems: Schema.optional(Schema.Array(Schema.String)),
      /** A preview rule's task that reads secrets; same-repo pull requests grant them. Older plans lack it. */
      preview: Schema.optional(Schema.Boolean),
      /**
       * Holds a deploy lease while it runs: `true` the project's, a name the project's lease of that name.
       * Older plans lack it.
       */
      lease: Schema.optional(Schema.Union([Schema.Boolean, Schema.String])),
      /** Hosts a pull request's task reaches on private addresses (Task `reach`). Older plans lack it. */
      reach: Schema.optional(Schema.Array(Schema.String)),
      /** The task's `noRetryCode`, which the controller compares with a failure's exit code. Older plans lack it. */
      noRetryCode: Schema.optional(Schema.Number),
      /** The task's `keepOutputs` in ms. Older plans lack it. */
      keepOutputs: Schema.optional(Schema.Number),
    }),
  ),
  action: Schema.NullOr(
    Schema.Struct({
      deploy: Schema.Boolean,
      secrets: Schema.Array(Schema.String),
      /** A preview rule's action, which same-repo pull requests run as a trusted job. Older plans lack it. */
      preview: Schema.optional(Schema.Boolean),
    }),
  ),
  output: Schema.NullOr(Schema.Struct({ task: Schema.String, output: Schema.String })),
  /** A host deploy (`Deploy.host`): the host, the build whose output it switches to, and its probes. Older plans lack it. */
  deploy: Schema.optional(Schema.NullOr(DeploySpec)),
});

export type PlannedStep = typeof PlannedStep.Type;

const Derivation = Schema.Struct({ drv: Schema.String, out: Schema.String, system: Schema.String });

/**
 * Footprint records (worker/Footprint.ts): what evaluations read of the source, and the derivation each
 * attribute evaluated to. A footprint's entries are shared by the attributes of one evaluator, each a
 * prefix of them, and `digest` covers their identities at the revision it was recorded at.
 */
export const Records = Schema.Struct({
  footprints: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      revision: Schema.String,
      entries: Schema.Array(
        Schema.Tuple([Schema.String, Schema.Literals(["read", "list", "lookup"])]),
      ),
    }),
  ),
  evaluations: Schema.Array(
    Schema.Struct({
      attr: Schema.String,
      footprint: Schema.String,
      count: Schema.Number,
      digest: Schema.String,
      derivation: Schema.NullOr(Derivation),
      /** The app's name, for the record of `lib.project.project`. */
      app: Schema.optional(Schema.NullOr(Schema.String)),
      /** The journal's id of the record, when the controller hands it to a plan. */
      id: Schema.optional(Schema.Number),
    }),
  ),
});

export type Records = typeof Records.Type;

/** An attribute whose record held at the audited revision but whose fresh evaluation differs. */
export const Mismatch = Schema.Struct({
  attr: Schema.String,
  recorded: Schema.NullOr(Derivation),
  evaluated: Schema.NullOr(Derivation),
  /** What the fresh evaluation read that the record didn't. */
  missed: Schema.Array(Schema.String),
  /** The record's id in the journal. */
  record: Schema.optional(Schema.Number),
});

export type Mismatch = typeof Mismatch.Type;

/** The attribute a plan reads the app's name from, which records and reused plans name like a derivation's. */
export const appAttr = "lib.project.project";

/** A host's Nix version, import-from-derivation setting and `NIX_CONFIG` hash (NixSettings.ts `nixSettings`). */
const NixSettings = Schema.Struct({
  nix: Schema.String,
  ifd: Schema.String,
  config: Schema.String,
  /** The experimental features and plugins that change evaluations. Older controllers send none. */
  features: Schema.optional(Schema.String),
});

/** A pipeline's `regenerated` entry (core `Calder.Regenerated`). */
export const Regenerated = Schema.Struct({
  files: Schema.Array(Schema.String),
  run: Schema.String,
});

export type Regenerated = typeof Regenerated.Type;

export const PlanSpec = Schema.Struct({
  version: Schema.Literal(1),
  /** The app the release deploys as (`lib.project.project`), when the flake declares one. */
  app: Schema.NullOr(Schema.String),
  trust: Domain.Trust,
  reuse: Reuse,
  schedules: Schema.Array(Schema.String),
  /** The branch patterns of the pipeline's push rules. Older plans lack it. */
  pushes: Schema.optional(Schema.Array(Schema.String)),
  /** Whether a rule of the pipeline is for closed pull requests. Older plans lack it. */
  closes: Schema.optional(Schema.Boolean),
  /**
   * The attribute paths of the pipeline's `generated` outputs for the run's system, which the merge queue
   * builds for each merge it makes. Older plans lack it.
   */
  generated: Schema.optional(Schema.Array(Schema.String)),
  /** The pipeline's `regenerated` files and their commands, which the merge queue runs on a conflict in them. Older plans lack it. */
  regenerated: Schema.optional(Schema.Array(Regenerated)),
  /** A pull request or check whose rules `notInto` all left out still needs a result for the merge queue. */
  filtered: Schema.optional(Schema.Boolean),
  steps: Schema.Array(PlannedStep),
  /**
   * What the plan evaluated, by attribute: the builds' and dev shells' derivations, which a later plan
   * of the same tree may reuse. Older plans lack it.
   */
  derivations: Schema.optional(Schema.Record(Schema.String, Schema.NullOr(Derivation))),
  /** Footprints this plan's evaluations recorded, which the controller keeps apart from the plan. */
  recorded: Schema.optional(Records),
  /**
   * An audit's plan (PlanJob `audit`): the record of each attribute that a plan of this revision would take,
   * the app's name's included, which the audit then checks against a fresh evaluation, and the Nix settings
   * the plan's worker found them under.
   */
  held: Schema.optional(Schema.Struct({ records: Records, settings: NixSettings })),
  /** The record each attribute the plan took from records came from, by attribute. */
  fromRecords: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  /** The builds the plan left unevaluated, by attribute, in the order to evaluate them. */
  deferred: Schema.optional(Schema.Array(Schema.String)),
  /**
   * The earlier plan of the same tree the plan took derivations from: its revision and the attributes it
   * took, `appAttr` among them when it took the app's name too.
   */
  reused: Schema.optional(
    Schema.Struct({ revision: Schema.String, attrs: Schema.Array(Schema.String) }),
  ),
  /**
   * Set by the controller on a same-repo pull request's plan: the attributes a trusted run of its tree may
   * take from it, `appAttr` among them when it may take the app's name (Rows.ts `trustedAttrs`).
   */
  trusted: Schema.optional(Schema.Array(Schema.String)),
});

export type PlanSpec = typeof PlanSpec.Type;

export const RunInfo = Schema.Struct({
  id: Schema.String,
  project: Schema.String,
  number: Schema.Number,
  revision: Schema.String,
  branch: Schema.NullOr(Schema.String),
  trust: Domain.Trust,
  event: Domain.Event,
  /** `git+file:` URL of the revision in the controller's mirror. Empty for agents' workers, which use their checkout. */
  flake: Schema.String,
  /** The bare mirror, for tree ids and file listings. For agents' workers, its URL on the controller. */
  mirror: Schema.String,
  /**
   * Every project's mirror by the URLs a flake input may name its repository with, so the job fetches
   * private inputs from the forge without credentials, also in a pull request's sandbox. Empty for
   * agents' workers, which fetch inputs themselves.
   */
  mirrors: Schema.Record(Schema.String, Schema.String),
  /** The revision's `.calder/` directory, extracted, with `node_modules` linked to Calder's SDK. Empty for agents' workers. */
  pipelineDir: Schema.String,
  system: Schema.String,
});

export type RunInfo = typeof RunInfo.Type;

/** An earlier step's outcome as JSON. Values of `Calder.Result` classes carry their class id in `$calder`. */
export const Outcome = Schema.Union([
  Schema.TaggedStruct("Passed", { value: Schema.Unknown }),
  Schema.TaggedStruct("Failed", { error: Schema.Unknown }),
  Schema.TaggedStruct("Died", { message: Schema.String }),
  Schema.TaggedStruct("Blocked", {}),
]);

export type Outcome = typeof Outcome.Type;

export const PlanJob = Schema.TaggedStruct("Plan", {
  run: RunInfo,
  /**
   * The newest plan of another commit with the same root tree, from a run this one may reuse (Rows.ts
   * `earlierPlan`), whose derivations the plan takes unless they mention that commit.
   */
  earlier: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        revision: Schema.String,
        derivations: Schema.Record(Schema.String, Schema.NullOr(Derivation)),
        /** Absent when the run may not take that plan's app name, which the plan then evaluates. */
        app: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  /** The newest footprint records per attribute this run may trust. Older controllers send none. */
  records: Schema.optional(Records),
  /**
   * Evaluates nothing, and answers with the records a plan of the revision would take (PlanSpec `held`),
   * which the audit checks in an evaluation job (StepJob `evaluate.audit`).
   */
  audit: Schema.optional(Schema.Boolean),
  /**
   * Only reads ci.ts: answers with a plan without steps that says which branches the push rules name,
   * evaluating nothing, so the controller runs it without a plan slot.
   */
  rules: Schema.optional(Schema.Boolean),
});

export const StepJob = Schema.TaggedStruct("Step", {
  run: RunInfo,
  step: Schema.String,
  shard: Schema.NullOr(Schema.Struct({ index: Schema.Number, count: Schema.Number })),
  attempt: Schema.Number,
  /** Persistent checkout for tasks. */
  workspace: Schema.NullOr(Schema.String),
  /** Outcomes of the steps the step depends on, by name. */
  inputs: Schema.Record(Schema.String, Outcome),
  /** Granted secrets: name to value. Only trusted runs get any. */
  secrets: Schema.Record(Schema.String, Schema.String),
  /** For builds the plan evaluated: the derivation to realise without evaluating again. */
  derivation: Schema.NullOr(Schema.String),
  /**
   * For tasks and setups: the dev shells' derivations the plan evaluated, by attribute, which the worker
   * enters without evaluating the flake again. Older controllers send none.
   */
  shells: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** For tasks: the dependency key, so slots set up for it can be cloned. */
  deps: Schema.NullOr(Schema.String),
  /** For a task with `each`: the files this job checks. */
  files: Schema.NullOr(Schema.Array(Schema.String)),
  /**
   * A host deploy's host, system and probes, as controllers before promotions placed it on the agent that
   * deploys the host. Read only from the jobs such a controller journaled, which switch their host until
   * they end (Hosts `deploying`).
   */
  deploy: Schema.optional(
    Schema.Struct({ host: Schema.String, system: Schema.String, probes: Probes }),
  ),
  /**
   * For the first build the plan left unevaluated: instead of building, evaluates every such build of the
   * run together, and finds which builds use which, among them and the `planned` ones.
   */
  evaluate: Schema.optional(
    Schema.Struct({
      builds: Schema.Array(Schema.Struct({ name: Schema.String, attr: Schema.String })),
      planned: Schema.Array(Schema.Struct({ name: Schema.String, drv: Schema.String })),
      /**
       * For an agent's evaluation: the controller's Nix version, import-from-derivation setting and hash of
       * `NIX_CONFIG` (`nixSettings`), which its
       * plans' footprint records count under. An agent whose own differ says so.
       */
      controller: Schema.optional(NixSettings),
      /**
       * For the audit, with no `builds`: the records to check (PlanSpec `held`). Their attributes are
       * evaluated afresh, through the mirror and without recording, caching or pushing what they evaluate
       * to, and the result says which records that contradicts (`mismatches`). An agent whose Nix
       * settings differ from `controller`, the settings the records were picked under, checks none.
       */
      audit: Schema.optional(Records),
      /**
       * For an agent's evaluation: bytes of job memory it was given there (Agents `evaluatorsOn`), which its
       * evaluators share. Absent, its unit's own limit counts, as on the controller.
       */
      memory: Schema.optional(Schema.Number),
    }),
  ),
});

/**
 * Builds one of a pipeline's `generated` outputs for a merge the merge queue made, whose flake is the pull
 * request's code, so it runs in the pull-request sandbox and only reports the output's store path.
 */
export const GenerateJob = Schema.TaggedStruct("Generate", { run: RunInfo, attr: Schema.String });

/**
 * Runs a pipeline's `regenerated` command on a merge the merge queue made, in an export of its tree, and
 * reports the files it names. The command and the tree are the pull request's code, so it runs in the
 * pull-request sandbox.
 */
export const RegenerateJob = Schema.TaggedStruct("Regenerate", {
  run: RunInfo,
  regenerated: Regenerated,
});

/**
 * Switches a host to `system` and probes it, going back to what it ran when the switch or a probe fails
 * (worker/Deploy.ts `apply`): the job the host's reconciler starts on the agent that deploys it (Hosts.ts).
 * The host refuses it once it deployed with a fence newer than `fence`.
 */
export const ApplyJob = Schema.TaggedStruct("Apply", {
  host: Schema.String,
  fence: Schema.Number,
  system: Schema.String,
  probes: Probes,
  /** A trial's run and step (`Deploy.trial`), which wait for its outcome. */
  trial: Schema.NullOr(Schema.Struct({ run: Schema.String, step: Schema.String })),
});

export type ApplyJob = typeof ApplyJob.Type;

/** How long an Apply job's worker may take to realise its system from the binary cache (worker/Deploy.ts). */
export const realiseWithin = Duration.hours(1);

export const Job = Schema.Union([PlanJob, StepJob, GenerateJob, RegenerateJob, ApplyJob]);

export type Job = typeof Job.Type;

export const NixActivity = Schema.Struct({
  id: Schema.Number,
  parent: Schema.Number,
  /** build, substitute, copy, download, eval, other. */
  type: Schema.String,
  text: Schema.String,
  drv: Schema.NullOr(Schema.String),
  start: Schema.Number,
  end: Schema.NullOr(Schema.Number),
  failed: Schema.Boolean,
});

export type NixActivity = typeof NixActivity.Type;

export const TestResult = Schema.Struct({
  suite: Schema.String,
  name: Schema.String,
  file: Schema.NullOr(Schema.String),
  status: Schema.Literals(["passed", "failed", "skipped", "timeout", "unfinished"]),
  durationMs: Schema.Number,
  message: Schema.NullOr(Schema.String),
});

export const JobEvent = Schema.Union([
  Schema.TaggedStruct("Log", {
    stream: Schema.Literals(["stdout", "stderr", "calder"]),
    text: Schema.String,
    timestamp: Schema.Number,
  }),
  Schema.TaggedStruct("Activity", { activity: NixActivity }),
  Schema.TaggedStruct("Tests", { results: Schema.Array(TestResult) }),
  /** The task's final key, once interpolated values are known. */
  Schema.TaggedStruct("Key", { key: Schema.String }),
  Schema.TaggedStruct("Attempt", { attempt: Schema.Number, reason: Schema.String }),
  /** What `nix --version` says where a task runs, before its command starts. */
  Schema.TaggedStruct("Nix", { version: Schema.String }),
]);

export type JobEvent = typeof JobEvent.Type;

export const JobResult = Schema.Union([
  Schema.TaggedStruct("Planned", { plan: PlanSpec }),
  Schema.TaggedStruct("PlanFailed", { message: Schema.String }),
  Schema.TaggedStruct("Passed", {
    value: Schema.Unknown,
    /** For tasks with outputs: output name to store path. */
    outputs: Schema.Record(Schema.String, Schema.String),
    /** Builds: the derivation, the step's key. */
    key: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("Failed", {
    error: Schema.Unknown,
    tag: Schema.String,
    message: Schema.String,
    key: Schema.NullOr(Schema.String),
    /**
     * What a failed task wrote to its outputs. Optional because workers that ran on across the upgrade
     * finish without it; required once every worker is newer than this field.
     */
    outputs: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
  /** A step job's `evaluate`: the builds' derivations by step, null for one that threw or failed. */
  Schema.TaggedStruct("Evaluated", {
    derivations: Schema.Record(Schema.String, Schema.NullOr(Derivation)),
    /** Builds whose attribute outgrew the job's memory alone, with why. */
    tooLarge: Schema.Record(Schema.String, Schema.String),
    /** The builds each build uses, as the plan's `needs` has them. */
    uses: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    /** Nix's reason for builds that didn't evaluate, where Nix gave one. */
    errors: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    recorded: Schema.optional(Records),
    /** An audit's evaluation (`evaluate.audit`): the records it contradicts. Always present on one. */
    mismatches: Schema.optional(Schema.Array(Mismatch)),
    /** An audit's evaluation: the attributes whose records it couldn't check, since Nix gave no answer. */
    unchecked: Schema.optional(Schema.Array(Schema.String)),
    /**
     * The most bytes one of its evaluators held, plus the worker's own, however many ran at once. The
     * project's later evaluations reserve it for each evaluator they run (Estimates `evaluations`).
     */
    peak: Schema.optional(Schema.Number),
  }),
  /** A generate job's output. */
  Schema.TaggedStruct("Generated", { output: Schema.String }),
  /** A regenerate job's files, by path, base64-encoded, and whether each is executable. */
  Schema.TaggedStruct("Regenerated", {
    files: Schema.Record(
      Schema.String,
      Schema.Struct({ content: Schema.String, executable: Schema.Boolean }),
    ),
  }),
  Schema.TaggedStruct("Died", {
    message: Schema.String,
    /**
     * The worker exited without a result rather than report why it died (Jobs), so it may run again: set
     * only once its process or unit is known to have ended, since its retry takes its slot.
     */
    exited: Schema.optional(Schema.Boolean),
    /** The kernel killed the worker for memory, set only once its unit is known to have ended (Jobs). */
    killed: Schema.optional(Schema.Boolean),
  }),
  /** A task that didn't do its work: a newer run's same step took the deploy lease, or it exited with its `skipCode`. */
  Schema.TaggedStruct("Skipped", {
    reason: Schema.String,
    /** It exited with its `skipCode`, so it looked and says that's no failure. A stale deploy never looked. */
    byTask: Schema.optional(Schema.Boolean),
  }),
  /** The controller's own: an agent lost the job or none took it, so it may run again elsewhere. */
  Schema.TaggedStruct("Lost", { message: Schema.String }),
]);

export type JobResult = typeof JobResult.Type;

/**
 * Builds a step job's `evaluate` got before it ended: their derivations, and, once it got every build's,
 * the builds each uses, by step.
 */
export const EvaluatedBuilds = Schema.Struct({
  derivations: Schema.Record(Schema.String, Derivation),
  uses: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});

export type EvaluatedBuilds = typeof EvaluatedBuilds.Type;

export class Unauthorized extends Schema.TaggedError<Unauthorized>("calder/Unauthorized")(
  "Unauthorized",
  {
    reason: Schema.String,
  },
) {
  /** A step it fails shows the message in its log. */
  override get message() {
    return this.reason;
  }
}

export class FleetBusy extends Schema.TaggedError<FleetBusy>("calder/FleetBusy")("FleetBusy", {
  target: Schema.String,
}) {}

export class FleetRejected extends Schema.TaggedError<FleetRejected>("calder/FleetRejected")(
  "FleetRejected",
  {
    target: Schema.String,
    status: Schema.Number,
    reason: Schema.String,
  },
) {}

const auth = { job: Schema.String, token: Schema.String };

/** A host's status of a project, as core's `HostStatus` has it. */
const HostStatus = Schema.Struct({
  revision: Schema.NullOr(Schema.String),
  pending: Schema.NullOr(Schema.String),
  deferred: Schema.NullOr(Schema.Struct({ task: Schema.String })),
  healthy: Schema.NullOr(Schema.Boolean),
  updating: Schema.Boolean,
  lastFailure: Schema.NullOr(Schema.Struct({ revision: Schema.String, exitCode: Schema.Number })),
});

export class WorkerRpcs extends RpcGroup.make(
  Rpc.make("job", { payload: auth, success: Job, error: Unauthorized }),
  Rpc.make("events", {
    // Numbered from 1 per job, so the controller logs a batch the worker sent again only once. Older workers send none.
    payload: { ...auth, events: Schema.Array(JobEvent), batch: Schema.optional(Schema.Number) },
    error: Unauthorized,
  }),
  Rpc.make("finish", {
    payload: {
      ...auth,
      result: JobResult,
      /** The most memory the job's cgroup held, where the worker can read it; agents' jobs have no other measure. Older workers send none. */
      memoryPeakBytes: Schema.optional(Schema.Number),
    },
    error: Unauthorized,
  }),
  /**
   * A task with a `pointOfNoReturn` says, as it starts, that it asks before passing it (`pass`): until
   * then a superseded run's deploy stops like any task. Older controllers don't know it, and their
   * deploys finish.
   */
  Rpc.make("stoppable", { payload: auth, error: Unauthorized }),
  /**
   * Whether the task may pass its point of no return, such as start an upload: no once a supersede withdrew
   * it, and from a yes on a supersede waits for it. A job the controller no longer knows is refused.
   */
  Rpc.make("pass", { payload: auth, success: Schema.Boolean, error: Unauthorized }),
  Rpc.make("gitHead", {
    payload: { ...auth, branch: Schema.String },
    success: Schema.String,
    error: Unauthorized,
  }),
  Rpc.make("cachePublish", {
    payload: {
      ...auth,
      path: Schema.String,
      /** The task's artifact the path is, by its environment variable: the deploy keeps it as that artifact's release. */
      artifact: Schema.optional(Schema.String),
      /** The system of the hosts a promotion's release is for, when it isn't the controller's. */
      system: Schema.optional(Schema.String),
    },
    error: Unauthorized,
  }),
  /**
   * For a build on an agent whose store lacks the job's derivation: the controller copies the derivation
   * with its closure into the binary cache, from which the agent's Nix then substitutes it.
   */
  Rpc.make("cacheDerivation", { payload: auth, error: Unauthorized }),
  /**
   * For a build evaluation: builds whose derivations it got and pushed to the controller's store, before
   * it ends, so their steps go on. Its result still names every build. Answers with the derivations the
   * controller holds roots of now, which the push at the end leaves out. Older controllers don't know it,
   * and their builds wait for the result.
   */
  Rpc.make("evaluated", {
    payload: { ...auth, ...EvaluatedBuilds.fields },
    success: Schema.Array(Schema.String),
    error: Unauthorized,
  }),
  Rpc.make("pullRequestComment", {
    payload: { ...auth, markdown: Schema.String },
    error: Unauthorized,
  }),
  Rpc.make("fleetAcquire", {
    payload: { ...auth, project: Schema.String },
    success: Schema.Union([
      Schema.TaggedStruct("Held", {
        fence: Schema.Number,
        targets: Schema.Array(Schema.Struct({ host: Schema.String, system: Schema.String })),
        unreachable: Schema.Array(Schema.String),
      }),
      /** `by`: the newer run whose same step took the lease. */
      Schema.TaggedStruct("Replaced", { by: Schema.Number }),
      /** The run no longer deploys what it was for, such as its branch's head, as `reason` says. Only tasks get it. */
      Schema.TaggedStruct("Stale", { reason: Schema.String }),
    ]),
    error: Unauthorized,
  }),
  Rpc.make("fleetRelease", { payload: auth, error: Unauthorized }),
  Rpc.make("fleetPreflight", {
    payload: { ...auth, target: Schema.String, descriptor: Schema.Unknown },
    error: Schema.Union([Unauthorized, FleetRejected]),
  }),
  Rpc.make("fleetDeploy", {
    payload: { ...auth, target: Schema.String, revision: Schema.String, storePath: Schema.String },
    error: Schema.Union([Unauthorized, FleetBusy, FleetRejected]),
  }),
  /** Null when the host doesn't answer. */
  Rpc.make("fleetStatus", {
    payload: { ...auth, target: Schema.String },
    success: Schema.NullOr(HostStatus),
    error: Schema.Union([Unauthorized, FleetRejected]),
  }),
) {}

/**
 * An agent takes the controller's jobs only while both have this version; their Calder builds may differ.
 * Bump it when an agent of the previous version would get a job wrong: when the messages here or the
 * `/git`, `/store` and `/outputs` routes change, or when a worker would run the same job differently,
 * so that a result it passes no longer means what the controller files under the job's key. The
 * controller computes every key. Changes an older worker only fails on, such as a ci.ts that needs a
 * newer SDK, need no bump: failed steps are not reused.
 */
export const compatibility = 13;

/**
 * Who a job runs as. Forks' pull requests get a pool of their own, so nothing a fork's job leaves in its
 * home or workspaces reaches a same-repo pull request's job, whose plan the default branch may take. Runs
 * of the default branch, the only ones that get its secrets (Config's `defaultBranchSecrets`), get one too,
 * so nothing another branch's trusted job or a pull request's preview leaves reaches a step with them.
 */
export const Pool = Schema.Literals(["pr", "fork", "trusted", "default-branch"]);

export type Pool = typeof Pool.Type;

/** Pools whose workers reach the network only through an egress proxy with this allowlist (`Egress.admit`). */
export const sandboxed = (pool: Pool) => pool === "pr" || pool === "fork";

export const EgressPolicy = Schema.Struct({
  allow: Schema.Array(Schema.String),
  allowPrivate: Schema.Array(Schema.String),
  /**
   * Hosts the job's task reaches on any address, on port 443 only, and only for a TLS connection that asks
   * for that name (Task `reach`). Controllers from before it send none.
   */
  reach: Schema.optional(Schema.Array(Schema.String)),
});

export type EgressPolicy = typeof EgressPolicy.Type;

/**
 * What the controller tells an agent: start a worker for a job, or stop one. A job's `pool` is who runs
 * it, and a sandboxed pool's job carries the controller's `egress` allowlist; controllers from before
 * pools send neither, and only trusted jobs.
 */
export const AgentOrder = Schema.Union([
  Schema.TaggedStruct("Start", {
    job: Schema.String,
    token: Schema.String,
    pool: Schema.optional(Pool),
    egress: Schema.optional(EgressPolicy),
    /** A host deploy, whose worker the agent runs as its own user, the one its host lets switch. */
    deploy: Schema.optional(Schema.Boolean),
    /**
     * A build evaluation, whose worker, in a unit, asks the agent to push the derivations it got to the
     * controller's store (`calder agent --evaluation-store`), since the store's key stays with the agent.
     */
    evaluation: Schema.optional(Schema.Boolean),
    /**
     * A build of this derivation, which takes one of the agent's build slots (`builds`). Its worker asks the
     * agent to publish the derivation's outputs (`calder agent --publish`), the only paths the agent publishes.
     */
    build: Schema.optional(Schema.String),
  }),
  Schema.TaggedStruct("Stop", { job: Schema.String }),
]);

export type AgentOrder = typeof AgentOrder.Type;

const agentAuth = { token: Schema.String, name: Schema.String };

/**
 * The agent's host's memory now (`calder agent --headroom`, HostMemory `Live`): it takes a job beside its
 * others only while that has room for it. An agent with a headroom sends none while it can't read it;
 * older agents, and agents without a headroom, never send any. Agents from before `held` send none of it,
 * and controllers from before it drop it: both count each job's whole reservation.
 */
const room = Schema.NullOr(
  Schema.Struct({
    free: Schema.Number,
    pressure: Schema.Number,
    held: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  }),
).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null)));

/**
 * Why the agent's host admits no job now (`calder agent --admission`), or null; older agents send none. It
 * then offers no slots, and the controller gives it only its deploys.
 */
const refusing = Schema.NullOr(Schema.String).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed<string | null>(null)),
);

/**
 * Why the agent's host takes no new Nix builds now (`calder agent --build-min-free`), or null; older
 * agents send none. Other jobs, evaluations and deploys still run there.
 */
const refusingBuilds = Schema.NullOr(Schema.String).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed<string | null>(null)),
);

/**
 * True only while the agent refuses ordinary Nix builds below `--build-min-free` yet still
 * satisfies its explicitly configured lower `--reserved-build-min-free` floor and admits jobs.
 * Older agents send none (false, gating both under `refusingBuilds`); older controllers ignore it
 * and gate both.
 */
const allowsReservedBuilds = Schema.Boolean.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(false)),
);

/**
 * What a host runs (`running`) and boots (`profile`), as store paths, with its record of its deploys'
 * switches read just before them (Deploy `reading`): whether one is under way, and the jobs whose workers
 * ended last. Older agents send neither, and older controllers ignore them.
 */
export const HostSystem = Schema.Struct({
  running: Schema.String,
  profile: Schema.String,
  pending: Schema.optional(Schema.Boolean),
  settled: Schema.optional(Schema.Array(Schema.String)),
});

export type HostSystem = typeof HostSystem.Type;

/** A size in bytes an older agent doesn't send. */
const newer = Schema.NullOr(Schema.Number).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed<number | null>(null)),
);

export class AgentRpcs extends RpcGroup.make(
  /**
   * The agent's orders while it is connected. `running` lists the jobs whose workers it still runs, so
   * a reconnect doesn't lose them. `build` is the agent's Calder build (`Build.id`), shown to people;
   * `compatibility` decides whether it gets jobs.
   */
  Rpc.make("work", {
    payload: {
      ...agentAuth,
      platform: Schema.String,
      slots: Schema.Number,
      running: Schema.Array(Schema.String),
      build: Schema.String,
      // Agents built before compatibility versions send none.
      compatibility: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
      /** An evaluator agent (`calder agent --evaluator`) takes evaluation jobs only; older agents send none. */
      evaluator: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      /**
       * Takes evaluation jobs beside its others, of the pools it runs, while their memory fits
       * (`calder agent --evaluation-store`). Older agents send none.
       */
      evaluates: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      /**
       * Takes only tasks of other systems that may run on its own (`calder agent --portable-only`), and
       * of its platform's own jobs only those too large for its other agents. Older agents send none.
       */
      portableOnly: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      /**
       * Its jobs' egress proxies admit the hosts a job reaches (EgressPolicy `reach`). Older agents send
       * none and get no such job.
       */
      reachesHosts: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      /**
       * Whose jobs it runs: an agent that starts each job in its host's sandboxed unit of the job's pool
       * (`calder agent --units`) runs every pool's. Older agents send none and run trusted jobs only.
       */
      pools: Schema.Array(Pool).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<Pool>>(["trusted"])),
      ),
      /**
       * The host whose deploys it runs (`calder agent --deploys`), which no other agent gets, whatever its
       * slots. Older agents send none and deploy nothing.
       */
      deploys: Schema.NullOr(Schema.String).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed<string | null>(null)),
      ),
      /**
       * With `deploys`, the system its host runs and the one it boots: the store paths `/run/current-system`
       * and `/nix/var/nix/profiles/system` resolve to as it connects. Null while it can't read them; older
       * agents send none.
       */
      system: Schema.NullOr(HostSystem).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed<HostSystem | null>(null)),
      ),
      /** Its deploy workers write the host's record of switches (Deploy `reading`). Older agents send none. */
      records: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      /**
       * Bytes its jobs may hold together (`calder agent --memory`): it takes a job only while the job's
       * expected peak fits beside what its running jobs reserved. Without it, only `slots` count.
       */
      memory: Schema.NullOr(Schema.Number).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed<number | null>(null)),
      ),
      /** Bytes a job reserves whose step has no recorded peak (`calder agent --each`); `memory / slots` without it. */
      each: Schema.NullOr(Schema.Number).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed<number | null>(null)),
      ),
      /**
       * Its host's name: a hold on an agent keeps the agents of its host that evaluate from starting
       * evaluations (Agents `hold`). Older agents send none.
       */
      host: Schema.NullOr(Schema.String).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed<string | null>(null)),
      ),
      /**
       * Bytes of its host's available memory it leaves to the host's other work (`calder agent
       * --headroom`): the controller then gives it a job beside its others only while its last `room`,
       * recent enough, has room for it, and `memory` bounds nothing. Older agents send none.
       */
      headroom: newer,
      /**
       * With `headroom`, the most its jobs could hold on its host (`calder agent --reach`), which the
       * controller places jobs by (Agents `holdsWhole`) instead of `memory`. `memory` stays what an older
       * controller, which knows neither, fills by jobs' expected peaks.
       */
      reach: newer,
      room,
      /**
       * How many builds of its platform it runs at once (`calder agent --builds`), beside its `slots`: Nix's
       * daemon builds them, outside its jobs' units and memory, and the agent publishes their outputs to the
       * binary cache. Older agents send none and build nothing.
       */
      builds: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
      /** The bytes its host needs free for each build beyond `builds`. Older agents send none, older controllers ignore it. */
      extraBuilds: Schema.Array(Schema.Number).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed([])),
      ),
      /**
       * How many build evaluations it runs at once beside its `slots` (`calder agent --evaluations`). With 0, as from
       * older agents, they take its slots.
       */
      evaluations: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
      refusing,
      refusingBuilds,
      allowsReservedBuilds,
    },
    success: AgentOrder,
    error: Unauthorized,
    stream: true,
  }),
  Rpc.make("exited", {
    payload: { ...agentAuth, job: Schema.String, code: Schema.Number },
    error: Unauthorized,
  }),
  /**
   * What the host an agent deploys runs and boots now, as `work`'s `system` says on connecting, sent every
   * `systemEvery` (Agent.ts). Older controllers don't know it, and the agent ignores their refusal.
   */
  Rpc.make("system", {
    payload: { ...agentAuth, system: Schema.NullOr(HostSystem) },
    error: Unauthorized,
  }),
  /**
   * How many jobs the agent takes from now on, its host's memory now, and why its host admits none or
   * skips new builds, if it doesn't; workers already running go on. An older controller ignores `room`,
   * `refusing`, `refusingBuilds` and `allowsReservedBuilds`.
   */
  Rpc.make("offer", {
    payload: {
      ...agentAuth,
      slots: Schema.Number,
      room,
      refusing,
      refusingBuilds,
      allowsReservedBuilds,
    },
    error: Unauthorized,
  }),
) {}
