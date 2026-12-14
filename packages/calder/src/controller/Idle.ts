import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Agents } from "./Agents.ts";
import { type ActiveJob, Jobs } from "./Jobs.ts";

/**
 * What a restart of the controller would cut off right now, a line per job. The next controller adopts the
 * workers of steps and plans, on this host and on agents, so they count only while they hold a deploy
 * lease: srv-2's deploy checks right after its switch that Calder answers. Jobs nobody adopts start over,
 * such as a plan that only reads ci.ts or the nightly audit, though a job that still waits for an agent
 * only waits again. A job on an agent that is `away` doesn't count.
 */
export const busy = (
  jobs: ReadonlyArray<ActiveJob>,
  away: (job: ActiveJob) => boolean,
): ReadonlyArray<string> =>
  jobs.flatMap((job) => {
    if (job.remote && away(job)) return [];

    const what =
      job.spec._tag === "Step"
        ? `${job.spec.run.id} ${job.spec.step}`
        : job.spec._tag === "Plan"
          ? `${job.spec.run.id} plan`
          : job.spec._tag === "Generate"
            ? `${job.spec.run.project}'s merge generating ${job.spec.attr}`
            : job.spec._tag === "Regenerate"
              ? `${job.spec.run.project}'s merge regenerating ${job.spec.regenerated.files.join(", ")}`
              : `${job.spec.host}'s ${job.spec.trial === null ? "apply" : "trial"} of ${job.spec.system}`;

    if (job.lease !== undefined) return [`${what} holds the deploy lease ${job.lease.project}`];

    if (job.persisted || !job.running) return [];

    return [`${what}${job.remote ? " on an agent" : ""} starts over`];
  });

/**
 * Whether a job's agent has been away for longer than agents drop out under load: neither connected nor
 * `graced`. A sleeping laptop must not hold Calder up: mbp, which wakes for two minutes every quarter hour,
 * kept a deploy and its lease placed through whole nights, and `/idle` busy with them. The next controller
 * adopts such a deploy, which goes on with its lease once the agent is back, unless the agent stays away for
 * 30 minutes from the restart (Agents `deployGrace`). Then the deploy is lost, in its switch too: once the
 * agent is back, the controller stops the worker, and the host stays as the switch left it, unprobed.
 * Another deploy of the host is expected, since the newer run that superseded the lost one waits for the
 * host already, and a run that wasn't superseded starts the step over. One that gets as far as the switch
 * reads the host's pending record (worker/Deploy.ts) and goes back or on.
 */
export const away = (agents: Pick<Agents["Service"], "usage" | "agentOf">) => {
  const usage = agents.usage();

  return (job: ActiveJob): boolean => {
    const name = agents.agentOf(job.id);
    const agent = usage.find((a) => a.name === name);

    return agent !== undefined && !agent.connected && !agent.graced;
  };
};

/** `GET /idle`: 200 while a restart cuts nothing off, else 503 with what it would. */
export const handle = Effect.gen(function* () {
  const lines = busy((yield* Jobs).active(), away(yield* Agents));

  return lines.length === 0
    ? HttpServerResponse.text("idle\n")
    : HttpServerResponse.text(`${lines.join("\n")}\n`, { status: 503 });
});
