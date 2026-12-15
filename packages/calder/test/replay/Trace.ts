import { readFileSync } from "node:fs";
import type { Pool } from "#/Protocol.ts";

/**
 * Recorded traffic for the replay, cut from the controller's UI dump by cut.ts: every step that got a job
 * in a window, with what the controller knew of it when it queued and how long its job took. Times are
 * milliseconds since the epoch.
 */
export interface Trace {
  /** Runs created from here on count toward the report; earlier ones only fill the slots at the start. */
  readonly from: number;
  readonly to: number;
  readonly runs: ReadonlyArray<Run>;
}

export interface Run {
  readonly id: string;
  readonly project: string;
  /** The event's tag, such as `PullRequest`. */
  readonly event: string;
  readonly pool: Pool;
  /** A background check's run, whose jobs take only slots nothing else wants (Runs.ts `backgroundOf`). */
  readonly background: boolean;
  readonly createdAt: number;
  readonly plannedAt: number | null;
  /** How the run ended, or `running` where the dump caught it running. */
  readonly status: string;
  readonly steps: ReadonlyArray<Step>;
  /** Its builds' evaluation (Runs.ts `evaluation`), where the run's logs say one ran; the dump has none. */
  readonly evaluation: Evaluation | null;
}

/**
 * The job that evaluated a run's builds, which ran as the job of its first build: that build's recorded
 * start is the evaluation's, and its recorded running time holds the evaluation and the wait for its own
 * build job. The run's other builds take a slot only once it ended.
 */
export interface Evaluation {
  readonly step: string;
  readonly queuedAt: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  /** The most memory the project's last ten evaluations held before it (Estimates `evaluations`), or null. */
  readonly memory: number | null;
  /** The most memory it held itself, or null where its log doesn't say. */
  readonly peak: number | null;
  /** Whether a critical build waited for it. */
  readonly critical: boolean;
  /** When the evaluating build's own job began, or null where it built nothing after. */
  readonly build: number | null;
}

export type Kind = "build" | "task" | "setup" | "action" | "deploy";

export interface Step {
  readonly name: string;
  readonly kind: Kind;
  readonly status: string;
  readonly queuedAt: number;
  readonly startedAt: number;
  readonly finishedAt: number;
  /** What the controller expected the job to take (Estimates `of`), which orders its queue. */
  readonly expected: number;
  /** The most memory the step's last ten jobs held before it queued (Estimates `memory`), or null. */
  readonly memory: number | null;
  /** The most memory its own job held, or null where nothing measured it. */
  readonly peak: number | null;
  /** The system a build builds for or a task's platform; null for the controller's own. */
  readonly system: string | null;
  /** A task or setup that may run on an agent of the other Linux system (Resolve.ts `portable`). */
  readonly portable: boolean;
  readonly critical: boolean;
  /** Steps of the same run in the trace that it waits for. */
  readonly deps: ReadonlyArray<string>;
}

export const load = (path: string): Trace => JSON.parse(readFileSync(path, "utf8")) as Trace;

/** Whether the step's wait counts toward the recorded and simulated numbers. */
export const ended = (step: Pick<Step, "status">) =>
  step.status === "passed" || step.status === "failed" || step.status === "died";
