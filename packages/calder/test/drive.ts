// Drives one push run through the real workflow, with stub services around it.
import { Deploy } from "@calder-ci/core";
import type { Domain } from "@calder-ci/api";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as Duration from "effect/Duration";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AgentUsage, Agents, make as makeAgents } from "#/controller/Agents.ts";
import { Cache } from "#/controller/Cache.ts";
import { Comments } from "#/controller/Comments.ts";
import type { Config } from "#/controller/Config.ts";
import type { Gate } from "#/controller/Gate.ts";
import { Estimates } from "#/controller/Estimates.ts";
import type { Hosting, Pulls } from "#/controller/Forge.ts";
import * as HostsService from "#/controller/Hosts.ts";
import { Hosts } from "#/controller/Hosts.ts";
import { type Adopted, Jobs } from "#/controller/Jobs.ts";
import * as Live from "#/controller/Live.ts";
import { Mirror } from "#/controller/Mirror.ts";
import { type Project, Projects } from "#/controller/Projects.ts";
import * as Rows from "#/controller/Rows.ts";
import {
  HostLive,
  CacheLooks,
  InfrastructureRetries,
  layerCore,
  RefuseAfterStart,
  ReportLimit,
  RenewEvery,
  RouseAfterStart,
  type RunsCore,
  SpillEvery,
} from "#/controller/Runs.ts";
import type * as Slots from "#/controller/Slots.ts";
import * as Statuses from "#/controller/Statuses.ts";
import { Telemetry } from "#/controller/Telemetry.ts";
import { leaseOf, Reported } from "#/controller/WorkerServer.ts";
import * as Workflow from "#/controller/Workflow.ts";
import type * as HostMemory from "#/HostMemory.ts";
import { taskKey } from "#/Keys.ts";
import * as Roots from "#/Roots.ts";
import * as Values from "#/Values.ts";
import {
  type ApplyJob,
  compatibility,
  type Job,
  type JobEvent,
  type JobResult,
  type PlannedStep,
  type PlanSpec,
  type Pool,
  type RunInfo,
} from "#/Protocol.ts";
import { config } from "./config.ts";
import * as forge from "./forge.ts";
import { insertRun, insertStep, layer as sqlite } from "./sqlite.ts";

export const unused = () => Effect.die(new Error("not used by these tests"));

/** No step has an estimate yet. */
export const noEstimates: Layer.Layer<Estimates> = Layer.succeed(Estimates)({
  steps: () => Effect.succeed(new Map()),
} as unknown as Estimates["Service"]);

/** A controller whose runs take no builds an evaluation reports before it ends. */
export const noReports: Layer.Layer<Reported> = Layer.succeed(Reported)({
  reported: () => Effect.succeed([]),
});

/** Hosts nothing promotes or tries. */
/** A mirror no call of the test asks. */
export const noMirror: Layer.Layer<Mirror> = Layer.succeed(Mirror)(
  {} as unknown as Mirror["Service"],
);

export const noHosts: Layer.Layer<Hosts> = Layer.succeed(Hosts)({
  promote: unused,
  applied: unused,
  trial: unused,
  settled: () => Effect.undefined,
});

/** `app-2`'s commit. */
export const sha = "5".repeat(40);

/** The fields every planned step of these tests shares. */
export const step = {
  exits: [],
  after: [],
  target: true,
  neverReuse: false,
  build: null,
  setup: null,
  task: null,
  action: null,
  output: null,
} satisfies Partial<PlannedStep>;

export interface Drive {
  readonly steps: ReadonlyArray<PlannedStep>;
  /** Steps that passed with the same keys in `app-1`. */
  readonly passed?: ReadonlyArray<string>;
  /** The binary cache; its `keep` does nothing by default. */
  readonly cache?: Omit<Cache["Service"], "keep"> & Partial<Pick<Cache["Service"], "keep">>;
  /** The value a step's job passes with. */
  readonly value?: (step: string) => unknown;
  /**
   * What a step's job does once it started, before it passes, such as report Nix's activities. `gate` is
   * the point of no return its worker's calls reach, which an adopted job has none of (Jobs `gate`).
   */
  readonly work?: (
    step: string,
    emit: (event: JobEvent) => Effect.Effect<void>,
    gate: Gate | undefined,
    job: Extract<Job, { _tag: "Step" }>,
  ) => Effect.Effect<void>;
  /** How a step's job ends instead of passing with its `value`. */
  readonly result?: (step: string, job: Extract<Job, { _tag: "Step" }>) => JobResult | undefined;
  /** How a plan job ends instead of with the run's plan, such as an audit's (Runs.ts `audit`). */
  readonly plans?: (job: Extract<Job, { _tag: "Plan" }>) => Effect.Effect<JobResult | undefined>;
  /** Whether a step's job started, as when an agent took it; one that didn't comes back with `result` unstarted. */
  readonly placed?: (step: string, job: Extract<Job, { _tag: "Step" }>) => boolean;
  /** What a step's job asks for its place in the agents' queue, as it asks. */
  readonly ranked?: (rank: Partial<Slots.Rank>) => void;
  /** An agents' job that `placed` leaves waits until its placement takes it back, for good if it never does. */
  readonly queues?: boolean;
  /** What happens as a step's job got its slot, before its worker starts, such as reading the step's row. */
  readonly before?: (step: string) => Effect.Effect<void, unknown, SqlClient.SqlClient>;
  /** Keeps reading the steps after the run ended until this holds, for work the run doesn't wait for. */
  readonly settled?: (steps: ReadonlyMap<string, Domain.StepRun>) => boolean;
  /** The run's event, a push to main by default. */
  readonly event?: Domain.Event;
  /** `app-2`'s run number, 2 by default; a higher one stands for a later run. */
  readonly number?: number;
  /** What the run's plan says besides its steps. */
  readonly plan?: Partial<PlanSpec>;
  /** `app-2` is queued without its plan, which a plan job of `.calder/` tree `tree` returns. */
  readonly unplanned?: boolean;
  /** Fills the database before the workflow starts. */
  readonly seed?: Effect.Effect<void, unknown, SqlClient.SqlClient>;
  /** `app-2` is from a controller that didn't note whether it was of the branch's head. */
  readonly headUnknown?: boolean;
  /** Reads the database once the run's steps settled, returned as `read`. */
  readonly read?: Effect.Effect<unknown, unknown, SqlClient.SqlClient>;
  /** Changes `app-2`'s step rows before the workflow starts, such as to resume a step after a restart. */
  readonly resume?: Effect.Effect<void, unknown, SqlClient.SqlClient>;
  /** The project's configuration besides its name and repository. */
  readonly project?: Partial<Project>;
  /** The project is gone from Calder's projects, as Projects `moved` drops one, while its run is unfinished. */
  readonly gone?: boolean;
  /**
   * The default branch a trusted run's fresh plan job finds once it read the pipeline, before it waits for a
   * plan slot, as when the controller learned the project's anew meanwhile.
   */
  readonly defaultBranchLater?: string;
  /** What `nix-store --query --requisites` answers; any other query of the store finds nothing. */
  readonly requisites?: ReadonlyArray<string>;
  /**
   * Runs beside the run, such as a newer run that supersedes it or Gitea's webhook; the run's services stay
   * up until it ends.
   */
  readonly meanwhile?: Effect.Effect<
    void,
    never,
    | RunsCore
    | Reported
    | Live.Live
    | Workflow.Runs
    | SqlClient.SqlClient
    | Config
    | Mirror
    | Projects
    | Hosting
    | Pulls
  >;
  /**
   * Gitea's head of the default branch, with the commits it descends from as the mirror knows them once it
   * fetched (`ancestors`); `app-2`'s commit by default. Gitea fails the first `unanswered` asks for it.
   */
  readonly defaultBranch?: {
    readonly head: string;
    readonly ancestors?: ReadonlyArray<string>;
    readonly unanswered?: number;
  };
  /** Runs the trials the run's steps ask for instead of the hosts' reconcilers (Hosts `trial`). */
  readonly trials?: Hosts["Service"]["trial"];
  /**
   * What the Apply jobs of the hosts' reconcilers do once the host's agent took them, which ends them with
   * the result: by default, the host runs the system and passes. `applied` lists every one they got.
   */
  readonly applies?: (spec: ApplyJob) => Effect.Effect<JobResult>;
  /** The controller's `agents.deploys`: who deploys each host, and which projects may. None by default. */
  readonly deploys?: Readonly<
    Record<string, { readonly agent: string; readonly projects: ReadonlyArray<string> }>
  >;
  /** The controller's `untrustedBranches`, none by default. */
  readonly untrustedBranches?: ReadonlyArray<string>;
  /**
   * A run Calder doesn't trust whatever its event, as Workflow `create` makes a fork's rerun or a push to a
   * branch `untrustedBranches` lists: trust `pr`, run as a fork's.
   */
  readonly untrusted?: boolean;
  /** Whether the controller publishes to the binary cache (Config `cache.publish`), which agents' builds need. */
  readonly publishes?: boolean;
  /** How long Gitea takes to take a commit status, none by default. */
  readonly statusDelay?: (
    context: string,
    state: string,
    description: string,
  ) => number | undefined;
  /** The controller's placement key, none by default. */
  readonly placementKey?: string;
  /** The controller's state directory, private to this run by default. */
  readonly stateDir?: string;
  /** How many plan slots the controller has, one by default. */
  readonly planSlots?: number;
  /** How many evaluation slots the controller has, as many as plan slots by default. */
  readonly evaluationSlots?: number;
  /** How many build slots the controller has, one by default. */
  readonly buildSlots?: number;
  /** Bytes one of the controller's jobs may hold (Config `jobs.memory`), unlimited by default. */
  readonly jobMemory?: number;
  /**
   * This host's memory, which its jobs share (Config `jobs.headroom`, Runs `HostLive`): what it says
   * now, which a test may change as its jobs run. Without it, only slots count.
   */
  readonly hostMemory?: { readonly live: () => HostMemory.Live | null };
  /** Collects the `nix` commands Calder runs, which then succeed; without it they aren't found. */
  readonly nix?: Array<ReadonlyArray<string>>;
  /**
   * Evaluation workers this controller adopted from the one before its restart: local jobs of `app-2`'s
   * steps whose `evaluate` lists the steps given, which reattaching ends with `result`.
   */
  readonly adoptedEvaluations?: ReadonlyArray<string>;
  /** The agent whose workers `adoptedEvaluations` are, instead of this host's. */
  readonly adoptedOn?: string;
  /** A build's worker this controller adopted from the one before its restart, for the step given. */
  readonly adoptedBuild?: string;
  /** The bytes of this host's memory the adopted workers' slots reserved when they started. */
  readonly adoptedReserved?: number;
  /**
   * Other steps' workers this controller adopted from the one before its restart, on this host or on
   * `agent`, which reattaching ends with `result`.
   */
  readonly adoptedSteps?: ReadonlyArray<{
    readonly step: string;
    readonly agent?: string;
    /** A build on `agent`, in one of its build slots. */
    readonly build?: boolean;
    /** A shard of a task with `each`, with the files it checks. */
    readonly shard?: { readonly index: number; readonly count: number };
    readonly files?: ReadonlyArray<string>;
    /** Its result is journaled (Jobs `keepsResult`), as an action's, a host deploy's or a leased task's is. */
    readonly keeps?: boolean;
    /** A deploy of this host, as a controller before promotions placed one on its agent. */
    readonly deploys?: string;
  }>;
  /**
   * `app-2`'s plan job's worker, which this controller adopted, with the earlier plan it was handed (none by
   * default), the pool it ran in (the run's by default), when it started (now by default) and whether it ended
   * before the restart (Jobs `finished`); reattaching ends with what `plans` answers.
   */
  readonly adoptedPlan?:
    | boolean
    | {
        readonly earlier?: Extract<Job, { _tag: "Plan" }>["earlier"];
        readonly pool?: Pool;
        readonly startedAt?: number;
        readonly finished?: boolean;
      };
  /** An evaluator agent (`calder agent --evaluator`) is connected. */
  readonly evaluator?: boolean;
  /** The agents that take tasks, read anew whenever the controller looks; none by default. */
  readonly agents?: () => ReadonlyArray<AgentUsage>;
  /** The agent that takes each step's job that goes to one, always `agent` by default. */
  readonly agentOf?: (step: string) => string;
  /** How agents hold memory for a build's `reserve` (Agents `hold`); granted at once by default. */
  readonly hold?: Agents["Service"]["hold"];
  /**
   * Whether an agent takes a step's job that was offloaded to it. One it doesn't take ends `Lost` without
   * starting, as Jobs reports a job no agent had a free slot for. Every one is taken by default.
   */
  readonly takes?: (step: string) => Effect.Effect<boolean>;
  /** RenewEvery: the controller's own unless a test asks for less. */
  readonly renewEvery?: Duration.Input;
  /** RouseAfterStart: none, unless a test asks for the controller's hold. */
  readonly rouseAfterStart?: Duration.Input;
  /** RefuseAfterStart: none, unless a test asks for the controller's wait for agents. */
  readonly refuseAfterStart?: Duration.Input;
  /** ReportLimit: the controller's own unless a test asks for less. */
  readonly reportLimit?: Duration.Input;
  /**
   * What `nix-store --check-validity --print-invalid` finds valid, such as an evaluator agent's derivations, and
   * what `nix-store --realise` can make valid; without it, the store answers nothing.
   */
  readonly valid?: (path: string) => boolean;
  /** What each `nix-store --check-validity` waits for before it answers, nothing by default. */
  readonly beforeValidity?: Effect.Effect<void>;
  /**
   * What each `nix build --out-link <link>` of the derivations given waits for before it links, nothing by
   * default. It links once that ended, also when interrupted meanwhile, as a command stuck past SIGKILL may.
   */
  readonly beforeRooting?: (drvs: ReadonlyArray<string>, link: string) => Effect.Effect<void>;
  /**
   * Which derivations `nix build --out-link` roots. By default all except those `valid` rejects.
   */
  readonly roots?: (drv: string) => boolean;
  /**
   * Makes `app-2` a rerun of `app-1`, whose steps ended like this: `secrets` is the step's secrets
   * digest, `lease` the newest run number whose step held the project's lease.
   */
  readonly rerunOf?: ReadonlyArray<{
    readonly name: string;
    readonly status: string;
    readonly key?: string;
    readonly value?: unknown;
    readonly secrets?: string;
    readonly lease?: number;
  }>;
}

/**
 * Drives `app-2`, a push run of `steps`. Returns how it ended, the jobs that ran, in order, the commit
 * statuses Calder reported last for each context, and the steps.
 */
export const drive = ({
  steps: planned,
  passed = [],
  cache = { has: () => Effect.succeed(false), publish: unused, pin: () => Effect.succeed(true) },
  trials,
  value = () => null,
  work = () => Effect.void,
  result = () => undefined,
  plans = () => Effect.undefined,
  placed = () => true,
  ranked = () => {},
  queues = false,
  before = () => Effect.void,
  settled = () => true,
  event = { _tag: "Push", branch: "main" },
  number = 2,
  plan: extra = {},
  unplanned = false,
  seed = Effect.void,
  headUnknown = false,
  read = Effect.void,
  resume = Effect.void,
  project: configured = {},
  gone = false,
  defaultBranchLater,
  meanwhile = Effect.void,
  untrustedBranches,
  untrusted = false,
  publishes = false,
  deploys,
  defaultBranch,
  requisites,
  rerunOf,
  applies,
  placementKey,
  stateDir: suppliedStateDir,
  planSlots,
  evaluationSlots,
  buildSlots,
  jobMemory,
  hostMemory,
  nix,
  statusDelay = () => undefined,
  evaluator = false,
  agents: taskAgents = () => [],
  agentOf = () => "agent",
  hold,
  takes = () => Effect.succeed(true),
  rouseAfterStart = "0 millis",
  renewEvery = "1 hour",
  refuseAfterStart = "0 millis",
  reportLimit,
  adoptedEvaluations = [],
  adoptedOn,
  adoptedBuild,
  adoptedReserved,
  adoptedSteps = [],
  adoptedPlan = false,
  valid,
  beforeValidity = Effect.void,
  beforeRooting = () => Effect.void,
  roots = () => true,
}: Drive) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const trust =
      untrusted || event._tag === "PullRequest" || event._tag === "Check" ? "pr" : "trusted";

    const pr = event._tag === "PullRequest" ? event.number : null;

    const plan: PlanSpec = {
      version: 1,
      app: null,
      trust,
      reuse: "all",
      schedules: [],
      steps: [...planned],
      ...extra,
    };

    /** Records the lease a leased task's worker takes before its command runs, as Leases `held` does. */
    const tookLease = (
      run: Pick<RunInfo, "project" | "number" | "branch" | "event">,
      { name, task }: PlannedStep,
    ) =>
      Rows.leased(task)
        ? sql`insert into lease_steps (project, step, run)
            values (${leaseOf(run, task!.lease, "main").key}, ${name}, ${run.number})
            on conflict (project, step) do update set run = max(run, excluded.run)`
        : Effect.void;

    yield* seed;
    yield* insertRun("app-1", { at: 1 });

    for (const name of passed) {
      yield* sql`insert into results (key, run_id, step, trust, value, outputs, created_at, status, provenance)
        values (${taskKey(name, {}, null)}, 'app-1', ${name}, 'trusted', 'null', '{}', 1, 'passed', 'default-branch')`;
      yield* tookLease(
        { project: "app", number: 1, branch: "main", event },
        planned.find((s) => s.name === name)!,
      );
    }

    for (const s of rerunOf ?? []) {
      yield* insertStep("app-1", s.name, {
        status: s.status,
        ...(s.key === undefined ? {} : { key: s.key }),
      });
      yield* sql`update steps set value = ${JSON.stringify(s.value ?? null)}, secrets_digest = ${s.secrets ?? null}
        where run_id = 'app-1' and name = ${s.name}`;

      if (s.lease !== undefined)
        yield* sql`insert into lease_steps (project, step, run) values ('app', ${s.name}, ${s.lease})`;
    }

    const fork = untrusted || (event._tag === "PullRequest" && event.fork) ? 1 : 0;
    yield* sql`insert into runs (id, project, number, event, sha, branch, pr, commit_title, author, commit_time, trust, status, created_at,
        started_at, trace_id, span_id, rerun_of, fork, reuse, app, shells, head)
      values ('app-2', 'app', ${number}, ${JSON.stringify(event)}, ${sha}, 'main', ${pr}, 'title', 'hauke', 2, ${trust}, ${unplanned ? "queued" : "running"},
        2, 2, 't', 's', ${rerunOf === undefined ? null : "app-1"}, ${fork}, ${unplanned ? null : plan.reuse}, ${unplanned ? null : plan.app},
        ${unplanned ? null : JSON.stringify(Rows.shellsOf(plan))}, ${headUnknown ? null : 1})`;

    if (!unplanned)
      yield* sql`insert into run_plans (run_id, plan, provenance)
        values ('app-2', ${JSON.stringify(plan)}, ${Rows.provenanceOf({ trust, fork, event: JSON.stringify(event) }, "main")})`;

    for (const [position, s] of unplanned ? [] : plan.steps.entries()) {
      yield* sql`insert into steps (run_id, name, kind, status, spec, position, span_id)
        values ('app-2', ${s.name}, ${s.kind}, 'pending', ${JSON.stringify(s)}, ${position}, 's')`;
    }

    yield* resume;

    const jobs: Array<string> = [];
    /** The Apply jobs the hosts' reconcilers started, in order. */
    const applied: Array<ApplyJob> = [];
    /** The lines the hosts' reconcilers wrote into promotions' steps' logs, as `<run> <step>: <text>`. */
    const logs: Array<string> = [];
    /** What the steps' own logs say. */
    const lines: Array<string> = [];
    /** Every command Calder ran, with its arguments. */
    const commands: Array<ReadonlyArray<string>> = [];

    // Where this host's Nix registers roots (Roots `Registered`).
    const registry = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "calder-drive-roots-"))),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );

    const stateDir = suppliedStateDir ?? join(registry, "state");
    /** The plan job the controller ran, with the earlier plan it handed the worker. */
    let planJob: Extract<Job, { _tag: "Plan" }> | undefined;

    // The pool its jobs ran in before the restart, as now.
    const adoptedPool = Rows.provenanceOf({ trust, fork, event: JSON.stringify(event) }, "main");

    const on = (agent: string | undefined) =>
      agent === undefined
        ? null
        : {
            agent,
            at: 1,
            deploy: false,
            build: false,
            background: false,
            evaluation: false,
            reserves: 0,
          };

    const settles = new Map<string, Deferred.Deferred<void>>();

    const settledOf = (id: string) => {
      const settled = settles.get(id) ?? Deferred.makeUnsafe<void>();
      settles.set(id, settled);

      return settled;
    };

    const adopted: Array<Adopted> = [
      ...(adoptedEvaluations.length === 0
        ? []
        : [
            {
              id: "adopted",
              startedAt: 1,
              pool: adoptedPool,
              reserved: adoptedReserved ?? null,
              finished: false,
              placement: adoptedOn === undefined ? null : { ...on(adoptedOn)!, evaluation: true },
              keepsResult: false,
              spec: {
                _tag: "Step",
                run: { id: "app-2", project: "app", trust },
                step: adoptedEvaluations[0]!,
                shard: null,
                files: null,
                evaluate: {
                  builds: adoptedEvaluations.map((name) => ({ name, attr: name })),
                  planned: [],
                },
              } as unknown as Extract<Job, { _tag: "Step" }>,
            },
          ]),
      ...(adoptedBuild === undefined
        ? []
        : [
            {
              id: "adopted-build",
              startedAt: 1,
              pool: adoptedPool,
              reserved: adoptedReserved ?? null,
              finished: false,
              placement: null,
              keepsResult: false,
              spec: {
                _tag: "Step",
                run: { id: "app-2", project: "app", trust },
                step: adoptedBuild,
                shard: null,
                files: null,
                workspace: null,
              } as unknown as Extract<Job, { _tag: "Step" }>,
            },
          ]),
      ...adoptedSteps.map(({ step, agent, build, shard, files, keeps, deploys: host }) => ({
        id: `adopted-${step}-${shard?.index ?? 0}`,
        startedAt: 1,
        pool: adoptedPool,
        reserved: null,
        finished: false,
        placement: agent === undefined ? null : { ...on(agent)!, build: build === true },
        keepsResult: keeps === true,
        spec: {
          _tag: "Step",
          run: { id: "app-2", project: "app", trust },
          step,
          shard: shard ?? null,
          workspace: null,
          files: files ?? null,
          ...(host === undefined ? {} : { deploy: { host, system: "", probes: [] } }),
        } as unknown as Extract<Job, { _tag: "Step" }>,
      })),
      ...(adoptedPlan !== false
        ? [
            {
              id: "adopted-plan",
              startedAt: (adoptedPlan !== true && adoptedPlan.startedAt) || Date.now(),
              pool: (adoptedPlan !== true && adoptedPlan.pool) || adoptedPool,
              reserved: null,
              finished: adoptedPlan !== true && adoptedPlan.finished === true,
              placement: null,
              keepsResult: false,
              spec: {
                _tag: "Plan",
                run: { id: "app-2", project: "app", trust },
                ...(adoptedPlan === true || adoptedPlan.earlier === undefined
                  ? {}
                  : { earlier: adoptedPlan.earlier }),
              } as unknown as Extract<Job, { _tag: "Plan" }>,
            },
          ]
        : []),
    ];

    /** The pool each step's job ran in, and the plan's as `plan`. */
    const pools = new Map<string, string>();

    /** Every job the controller handed out, of any run, with its pool and the secrets a step's was handed. */
    const handed: Array<{
      readonly run: string;
      readonly job: string;
      readonly pool: string;
      readonly secrets?: Readonly<Record<string, string>>;
    }> = [];

    /** The jobs that ran in the larger pull-request unit. */
    const large: Array<string> = [];
    /** The jobs that went to an evaluator agent (Jobs `evaluation`). */
    const evaluations: Array<string> = [];
    /** The memory each of those was expected to hold (Jobs `memory`). */
    const evaluationMemory: Array<number | null | undefined> = [];
    /** The jobs nobody waits for (Jobs `background`), as `jobs` names them. */
    const background: Array<string> = [];

    /** The agents each step's last job preferred (Jobs `prefer`). */
    const prefers = new Map<string, ReadonlyArray<string>>();

    /** How each step's jobs rank in the queues (Jobs `rank`), in the order they were handed out. */
    const ranks: Array<{ readonly step: string } & Partial<Slots.Rank>> = [];

    /** The timeout the controller enforced on each step's last job (Jobs `timeout`). */
    const timeouts = new Map<string, number | undefined>();

    /**
     * Each step's last job's slot: the path its spec names, or for an agent's job the directory whose slot
     * its agent picks (Jobs `workspaces`).
     */
    const workspaces = new Map<
      string,
      { readonly workspace: string | null; readonly workspaces: string | undefined }
    >();

    /** Where each step's last job went: to an agent, and which other systems' agents could take it. */
    const placements = new Map<
      string,
      {
        readonly remote: boolean;
        readonly offload: boolean;
        readonly systems: ReadonlyArray<string>;
        /** The host whose agent a host deploy went to, and what it got. */
        readonly host?: string;
        readonly deploy?: Extract<Job, { _tag: "Step" }>["deploy"];
        /** The derivation a build that went to an agent that builds builds there. */
        readonly build?: string;
        /** The run the worker got, with what the agent's worker fetches instead of reading it here. */
        readonly run?: Extract<Job, { _tag: "Step" }>["run"];
        /** Hosts the job reaches through its agent's egress proxy. */
        readonly reach?: ReadonlyArray<string>;
      }
    >();

    const statuses = new Map<string, string>();
    /** The platforms of the jobs for which the controller woke sleeping agents' hosts (Agents `rouse`). */
    const roused: Array<string> = [];
    /** Every commit status Calder reported, in order, as `context: state: description`. */
    const history: Array<string> = [];

    const main = {
      // Read as it is asked: a test may move it.
      get head() {
        return defaultBranch?.head ?? sha;
      },
      ancestors: defaultBranch?.ancestors ?? [],
    };

    let unanswered = defaultBranch?.unanswered ?? 0;

    /** Whether the mirror fetched, which shows it the default branch's history. */
    let fetched = false;

    const project: { -readonly [K in keyof Project]: Project[K] } = {
      name: "app",
      repo: "schnau/app",
      defaultBranch: "main",
      targets: null,
      secrets: {},
      ...configured,
    };

    const services = Layer.mergeAll(
      config({
        ...(deploys === undefined ? {} : { agents: { wake: [], deploys } }),
        ...(placementKey === undefined ? {} : { placementKey }),
        ...(untrustedBranches === undefined ? {} : { untrustedBranches }),
        ...(publishes
          ? { cache: { url: "http://cache.test", publish: ["nix-cache-publish"] } }
          : {}),
        stateDir,
        ...(planSlots === undefined &&
        evaluationSlots === undefined &&
        buildSlots === undefined &&
        jobMemory === undefined &&
        hostMemory === undefined
          ? {}
          : {
              jobs: {
                mode: "process",
                slots: {
                  plans: planSlots ?? 1,
                  builds: buildSlots ?? 1,
                  tasks: 1,
                  actions: 1,
                  ...(evaluationSlots === undefined ? {} : { evaluations: evaluationSlots }),
                },
                ...(jobMemory === undefined ? {} : { memory: jobMemory }),
                ...(hostMemory === undefined ? {} : { headroom: 1 }),
              },
            }),
      }),
      Layer.succeed(Roots.Registered)(registry),
      Layer.succeed(InfrastructureRetries)(["5 millis", "5 millis"]),
      Layer.succeed(CacheLooks)(["0 millis", "5 millis"]),
      Layer.succeed(SpillEvery)("10 millis"),
      ...(hostMemory === undefined ? [] : [Layer.succeed(HostLive)(() => hostMemory.live())]),
      Layer.succeed(RouseAfterStart)(rouseAfterStart),
      Layer.succeed(RenewEvery)(renewEvery),
      Layer.succeed(RefuseAfterStart)(refuseAfterStart),
      ...(reportLimit === undefined ? [] : [Layer.succeed(ReportLimit)(reportLimit)]),
      Layer.succeed(Workflow.GiteaPatience)({ within: "1 second", again: "20 millis" }),
      Live.layer,
      Layer.succeed(Agents)({
        ...makeAgents(null),
        usage: () => [
          ...(evaluator
            ? [
                {
                  name: "dev-hauke",
                  platform: "x86_64-linux",
                  slots: 2,
                  running: 0,
                  connected: true,
                  graced: false,
                  switching: false,
                  build: "b",
                  compatibility,
                  current: true,
                  evaluator: true,
                  evaluates: false,
                  portableOnly: false,
                  pools: ["trusted" as const],
                  deploys: null,
                  free: 2,
                  builds: 0,
                  freeBuilds: 0,
                  memory: null,
                  each: null,
                  room: null,
                  first: false,
                  stale: false,
                  refusing: null,
                  refusingBuilds: null,
                  leftAt: null,
                  live: false,
                  host: null,
                },
              ]
            : []),
          ...taskAgents(),
        ],
        evaluating: () => Effect.succeed(evaluator),
        rouse: (kind) => Effect.sync(() => void roused.push(kind.platform, ...kind.also)),
        ...(hold === undefined ? {} : { hold }),
      }),
      Layer.succeed(Cache)({ keep: () => Effect.void, ...cache }),
      Layer.succeed(Comments)({ note: unused, touch: () => Effect.void }),
      // Only the store answers, holding nothing, so a build's output exists only where `cache` has it.
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
        ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command))
            commands.push([command.command, ...command.args]);

          const answers =
            ChildProcess.isStandardCommand(command) &&
            requisites !== undefined &&
            command.args[1] === "--requisites";

          const checks =
            ChildProcess.isStandardCommand(command) &&
            valid !== undefined &&
            command.args[0] === "--check-validity" &&
            command.args[1] === "--print-invalid";

          if (checks) {
            const invalid = (command as ChildProcess.StandardCommand).args.filter(
              (a) => a.startsWith("/nix/store/") && !valid!(a),
            );

            return Effect.as(
              beforeValidity,
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: Sink.drain,
                stdout: Stream.make(new TextEncoder().encode(invalid.join("\n"))),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              }),
            );
          }

          const collected =
            ChildProcess.isStandardCommand(command) &&
            command.command === "nix" &&
            nix !== undefined;

          if (collected) nix.push(command.args);

          // Nix links each derivation `nix build --out-link` names and registers each link as a root.
          const rooted =
            ChildProcess.isStandardCommand(command) &&
            command.command === "nix" &&
            command.args.includes("--out-link") &&
            command.args
              .slice(command.args.indexOf("--") + 1)
              .every((drv) => (valid?.(drv) ?? true) && roots(drv));

          // Nix makes the link's directory if it is gone.
          const linked = Effect.sync(() => {
            const { args } = command as ChildProcess.StandardCommand;
            const link = args[args.indexOf("--out-link") + 1]!;
            mkdirSync(dirname(link), { recursive: true });

            args.slice(args.indexOf("--") + 1).forEach((drv, i) => {
              const at = i === 0 ? link : `${link}-${i}`;
              symlinkSync(drv, at);
              symlinkSync(at, join(registry, Roots.registration(at)));
            });
          });

          const realises =
            ChildProcess.isStandardCommand(command) &&
            valid !== undefined &&
            command.args.includes("--realise") &&
            command.args.slice(command.args.indexOf("--realise") + 1).every((a) => valid(a));

          return ChildProcess.isStandardCommand(command) &&
            (command.command === "nix-store" || collected || rooted)
            ? Effect.as(
                rooted
                  ? Effect.uninterruptible(
                      Effect.andThen(
                        beforeRooting(
                          command.args.slice(command.args.indexOf("--") + 1),
                          command.args[command.args.indexOf("--out-link") + 1]!,
                        ),
                        linked,
                      ),
                    )
                  : Effect.void,
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Effect.succeed(
                    ChildProcessSpawner.ExitCode(
                      answers || collected || realises || rooted ? 0 : 1,
                    ),
                  ),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  stdout: answers
                    ? Stream.make(new TextEncoder().encode(requisites!.join("\n")))
                    : Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                }),
              )
            : Effect.fail(
                PlatformError.systemError({ _tag: "NotFound", module: "test", method: "spawn" }),
              );
        }),
      ),
      Layer.succeed(Projects)({
        get: () => (gone ? undefined : project),
        all: () => (gone ? [] : [project]),
        byRepo: () => Effect.succeed(project),
        moved: unused,
      }),
      Layer.succeed(Mirror)({
        path: () => "/mirror",
        fetch: () => Effect.sync(() => void (fetched = true)),
        hasPipeline: () => Effect.succeed(true),
        mergeBase: unused,
        branches: () => Effect.succeed(null),
        ref: unused,
        join: unused,
        pipelineTree: () =>
          Effect.sync(() => {
            if (defaultBranchLater !== undefined) project.defaultBranch = defaultBranchLater;

            return "tree";
          }),
        commit: (_project, sha) =>
          Effect.succeed({
            sha,
            title: "title",
            author: "hauke",
            changeId: null,
            timestamp: 2,
            tree: "tree",
            parents: [],
          }),
        between: unused,
        contains: (_project, revision, commit) =>
          Effect.succeed(
            revision === main.head &&
              (commit === revision || (fetched && main.ancestors.includes(commit))),
          ),
        pipelineDir: () => Effect.succeed("/calder"),
        flake: () => "git+file:///mirror",
        byUrl: () => ({ "ssh://git@gitea.test/schnau/lib.git": "/state/mirrors/lib.git" }),
        train: unused,
        merge: unused,
        conflicts: unused,
        trainOf: unused,
        push: unused,
      }),
      Layer.succeed(Telemetry)({
        exportSpan: () => Effect.void,
        log: (record) => Effect.sync(() => void lines.push(record.text)),
        gauge: () => Effect.void,
        histogram: () => Effect.void,
        span: (_parent, _name, _attributes, effect) => effect,
        logs: unused,
        trace: unused,
      }),
      forge.gitea({
        status: (_repo, _sha, status) => {
          const record = Effect.sync(() => {
            statuses.set(status.context, `${status.state}: ${status.description}`);
            history.push(`${status.context}: ${status.state}: ${status.description}`);
          });

          const delay = statusDelay(status.context, status.state, status.description);

          return delay === undefined ? record : Effect.sleep(delay).pipe(Effect.andThen(record));
        },
        head: () =>
          Effect.suspend(() =>
            unanswered-- > 0 ? Effect.die(new Error("Gitea is down")) : Effect.succeed(main.head),
          ),
        comment: unused,
        repos: unused,
        hasFile: unused,
        repo: unused,
        pull: (_repo, number) =>
          Effect.succeed({
            number,
            title: "title",
            state: "open",
            base: "main",
            head: "feature",
            sha: "head",
            fork: false,
            offered: true,
            draft: false,
          }),
        mergePull: unused,
        openPulls: unused,
        closedPulls: unused,
      }),
      Layer.effect(Hosts)(
        Effect.map(
          HostsService.make({
            run: (spec, options) =>
              Effect.gen(function* () {
                const id = `apply-${applied.length + 1}`;
                applied.push(spec);
                jobs.push(`apply ${spec.host}`);
                yield* options.onPlacing(id, true);

                const result = yield* (
                  applies?.(spec) ??
                  Effect.succeed<JobResult>({
                    _tag: "Passed",
                    value: Values.encode(
                      Deploy.Deployed.make({
                        host: spec.host,
                        previous: "",
                        current: spec.system,
                        healthy: true,
                        failedUnits: [],
                      }),
                    ),
                    outputs: {},
                    key: null,
                  })
                );

                return { result, id };
              }),
            adopted: () => [],
            reattach: unused,
            forget: () => Effect.void,
            abandon: () => Effect.void,
            pin: () => Effect.void,
            deploying: () =>
              adopted.flatMap((a) =>
                a.spec._tag === "Step" && a.spec.deploy !== undefined
                  ? [{ host: a.spec.deploy.host, done: Deferred.await(settledOf(a.id)) }]
                  : [],
              ),
            log: (run, step) => (event) =>
              Effect.sync(() => {
                if (event._tag === "Log") logs.push(`${run} ${step}: ${event.text}`);
              }),
            agentOf: (host) => deploys?.[host]?.agent,
          }),
          (hosts) => (trials === undefined ? hosts : { ...hosts, trial: trials }),
        ),
      ),
      Layer.succeed(Jobs)({
        run: (job, options) =>
          Effect.gen(function* () {
            if (job._tag === "Apply") return yield* unused();

            if (job._tag === "Step" && options.offload === true && !(yield* takes(job.step))) {
              return {
                result: { _tag: "Lost", message: "no agent had a free slot" },
                usage: { cpuSeconds: null, memoryPeakBytes: null },
                id: "job-refused",
              };
            }

            handed.push({
              run: job.run.id,
              job:
                job._tag === "Step"
                  ? job.step
                  : job._tag === "Generate"
                    ? "generate"
                    : job._tag === "Regenerate"
                      ? "regenerate"
                      : job.rules === true
                        ? "rules"
                        : "plan",
              pool: options.pool,
              ...(job._tag === "Step" ? { secrets: job.secrets } : {}),
            });

            if (job._tag === "Plan") {
              const name =
                job.rules === true ? "rules" : job.audit === true ? "audit plan" : "plan";

              jobs.push(name);
              pools.set(name, options.pool);

              if (options.background === true) background.push(name);

              if (name === "plan") planJob = job;

              return {
                result: (yield* plans(job)) ?? { _tag: "Planned", plan },
                usage: { cpuSeconds: null, memoryPeakBytes: null },
                id: "job-plan",
              };
            }

            if (job._tag === "Step")
              jobs.push(job.evaluate === undefined ? job.step : `${job.step} evaluates`);

            if (job._tag === "Step") pools.set(job.step, options.pool);

            if (job._tag === "Step" && job.evaluate === undefined) {
              placements.set(job.step, {
                remote: options.agent === true || options.build !== undefined,
                offload: options.offload === true,
                systems: options.systems ?? [],
                ...(options.host === undefined ? {} : { host: options.host, deploy: job.deploy }),
                ...(options.build === undefined ? {} : { build: options.build, run: job.run }),
                ...(options.reach === undefined ? {} : { reach: options.reach }),
              });
              prefers.set(job.step, options.prefer ?? []);
              ranks.push({ step: job.step, ...options.rank });
              ranked(options.rank ?? {});
              workspaces.set(job.step, {
                workspace: job.workspace,
                workspaces: options.workspaces,
              });
              timeouts.set(job.step, options.timeout);
              yield* before(job.step).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.orDie,
              );

              if (options.agent === true)
                yield* options.onAgent?.(agentOf(job.step)) ?? Effect.void;
            }

            if (options.large === true) large.push(jobs.at(-1) ?? "plan");

            if (options.evaluation === true) {
              evaluations.push(jobs.at(-1) ?? "plan");
              evaluationMemory.push(options.memory);
            }

            // An evaluator agent takes every evaluation that goes to one.
            if (job._tag === "Step" && options.evaluation === true && placed(job.step, job))
              yield* options.onAgent?.("dev-hauke") ?? Effect.void;

            if (job._tag === "Step" && options.background === true) background.push(jobs.at(-1)!);

            if (job._tag !== "Step" || placed(job.step, job)) yield* options.onStart ?? Effect.void;

            if (job._tag === "Step" && job.evaluate === undefined && placed(job.step, job)) {
              const row = yield* Rows.loadStep(job.run.id, job.step).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
              );

              if (row !== undefined) yield* tookLease(job.run, Rows.spec(row)).pipe(Effect.orDie);
            }

            if (queues && job._tag === "Step" && options.agent === true && !placed(job.step, job)) {
              yield* options.withdraw ?? Effect.never;

              return {
                result: { _tag: "Lost", message: "no agent had a free slot" },
                usage: { cpuSeconds: null, memoryPeakBytes: null },
                id: `job-${jobs.length}`,
              };
            }

            if (job._tag === "Step") yield* work(job.step, options.onEvent, options.gate, job);

            return {
              result: (job._tag === "Step" ? result(job.step, job) : undefined) ?? {
                _tag: "Passed",
                value: job._tag === "Step" ? value(job.step) : null,
                outputs: {},
                key: null,
              },
              usage: { cpuSeconds: null, memoryPeakBytes: null },
              id: `job-${jobs.length}`,
            };
          }),
        adopted: () => [...adopted],
        reattach: (id, onEvent) =>
          Effect.gen(function* () {
            const job = adopted.find((a) => a.id === id)!;
            adopted.splice(adopted.indexOf(job), 1);
            const spec = job.spec;

            if (spec._tag === "Apply") return yield* unused();
            const usage = { cpuSeconds: null, memoryPeakBytes: null };

            if (spec._tag === "Plan") {
              jobs.push("plan (adopted)");

              return { result: (yield* plans(spec)) ?? { _tag: "Planned", plan }, usage, id };
            }

            jobs.push(
              `${spec.step}${spec.evaluate === undefined ? "" : " evaluates"} (adopted${job.placement === null ? "" : ` on ${job.placement.agent}`})`,
            );
            yield* work(spec.step, onEvent, undefined, spec);

            return {
              result: result(spec.step, spec) ?? { _tag: "Died", message: "no result" },
              usage,
              id,
            };
          }).pipe(
            Effect.ensuring(Effect.suspend(() => Deferred.succeed(settledOf(id), undefined))),
          ),
        // Once its step reattached it and it ended, as Jobs `reattach` forgets it.
        settled: (id) => Deferred.await(settledOf(id)),
        released: (id) => Deferred.await(settledOf(id)),
        abandon: (id) =>
          Effect.gen(function* () {
            const job = adopted.find((a) => a.id === id);

            if (job === undefined) return;
            adopted.splice(adopted.indexOf(job), 1);
            jobs.push(`${job.spec._tag === "Step" ? job.spec.step : "plan"} (abandoned)`);
            yield* Deferred.succeed(settledOf(id), undefined);
          }),
        authorize: unused,
        get: () => undefined,
        active: () => [],
      }),
    );

    // The workflow drives unfinished runs as it starts.
    const ended = Effect.gen(function* () {
      const run = yield* Rows.loadRun("app-2");

      return run?.status ?? "missing";
    }).pipe(
      Effect.repeat({
        until: (status) => !["queued", "planning", "running"].includes(status),
        schedule: Schedule.spaced("10 millis"),
      }),
      Effect.timeout("5 seconds"),
    );

    const status = yield* Effect.gen(function* () {
      const beside = yield* Effect.forkChild(meanwhile);
      yield* ended;
      yield* Fiber.join(beside);

      // What runs beside may run the run again, such as a rerun once it ended.
      const final = yield* ended;
      // Gitea hears of the run after it ended (Statuses.ts).
      yield* Statuses.Statuses.use((s) => s.drained).pipe(Effect.timeout("5 seconds"));

      return final;
    }).pipe(
      Effect.provide(
        Workflow.layer.pipe(
          Layer.provideMerge(layerCore),
          Layer.provideMerge(Statuses.layer),
          Layer.provideMerge(services),
        ),
      ),
    );

    const load = Effect.map(
      Rows.loadSteps("app-2"),
      (rows) => new Map(rows.map((s) => [s.name, Rows.step(s)])),
    );

    const steps = yield* load.pipe(
      Effect.repeat({ until: settled, schedule: Schedule.spaced("10 millis") }),
      Effect.timeout("5 seconds"),
    );

    const stored = ((yield* Rows.loadPlan("app-2")) ?? null) as PlanSpec;

    const records = yield* sql<{
      attr: string;
      trust: string;
    }>`select attr, trust from evaluations order by id`;

    const trusted = yield* Rows.records({ project: "app" }, "default-branch");

    return {
      status,
      jobs,
      applied,
      logs,
      lines,
      handed,
      statuses,
      history,
      steps,
      pools,
      large,
      evaluations,
      evaluationMemory,
      peaks: yield* sql<{
        readonly project: string;
        readonly run_id: string;
        readonly peak: number;
      }>`select project, run_id, peak from evaluation_peaks order by finished_at`.pipe(
        Effect.orDie,
      ),
      background,
      placements,
      prefers,
      ranks,
      workspaces,
      stateDir,
      timeouts,
      roused,
      records,
      trusted,
      commands,
      plan: stored,
      planJob,
      read: yield* read,
    };
  }).pipe(Effect.provide(sqlite), Effect.scoped);
