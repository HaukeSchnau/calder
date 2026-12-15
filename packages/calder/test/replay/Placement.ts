// Where the controller sends a step's job, as Runs.ts decides it today: `place` for tasks and setups,
// `builder` for builds, and the loop that hands agents' free slots to the tasks waiting for the
// controller's (`spill`). Runs.ts spreads these over its closure with the journal around them, so the
// replay copies them here; each names the lines it copies. Keep them in step with Runs.ts until placement
// is one function both call.
import * as Deferred from "effect/Deferred";
import { type AgentUsage, holdsWhole, reservation } from "#/controller/Agents.ts";
import type * as Slots from "#/controller/Slots.ts";
import type { Pool } from "#/Protocol.ts";
import type { Fleet } from "./Fleet.ts";

/** How long a portable task waits for agents before it may take the controller's slot (Runs.ts `agentsFirst`). */
export const agentsFirst = 20 * 60_000;

export type Placement = ReturnType<ReturnType<typeof make>["place"]>;

export const make = (
  fleet: Fleet,
  usage: () => ReadonlyArray<AgentUsage>,
  load: (project: string, ...platforms: ReadonlyArray<string>) => number,
  now: () => number,
) => {
  /** Runs.ts `helpers`. */
  const helpers = () => usage().filter((a) => a.connected && a.current && !a.evaluator);

  /** Runs.ts `kin`. */
  const kin = (a: AgentUsage, pool: Pool, to: ReadonlyArray<string>) =>
    a.current &&
    !a.evaluator &&
    a.pools.includes(pool) &&
    (a.portableOnly ? to.slice(1) : to).includes(a.platform);

  /** Runs.ts `holders`. */
  const holders = (memory: number | null, pool: Pool, to: ReadonlyArray<string>) =>
    usage().filter(
      (a) => (a.connected || a.graced) && kin(a, pool, to) && a.slots > 0 && holdsWhole(a, memory),
    );

  const heldWhole = (memory: number | null, pool: Pool, to: ReadonlyArray<string>) =>
    holders(memory, pool, to).length > 0;

  /** Runs.ts `fitsHere`. */
  const fitsHere = (memory: number | null) =>
    fleet.jobMemory === null || memory === null || memory <= fleet.jobMemory;

  /** Runs.ts `roomFor`. */
  const roomFor = (a: AgentUsage, memory: number | null) =>
    a.first || (!a.stale && (a.room === null || reservation(a, memory) <= a.room));

  /** Runs.ts `place` (1831-1898), without its `where`, which only a worker reads. */
  const place = (
    pool: Pool,
    platform: string | null,
    here: boolean,
    systems: ReadonlyArray<string>,
    offloads: boolean,
    memory: number | null,
    until: number,
  ) => {
    const foreign = platform !== null && platform !== fleet.system;
    const spills = !foreign && !here;
    const to = [fleet.system, ...systems];
    const able = helpers().filter((a) => kin(a, pool, to));
    const held = heldWhole(memory, pool, to);

    const offload =
      spills &&
      offloads &&
      able.some((a) => a.free > 0 && roomFor(a, memory) && (!held || holdsWhole(a, memory)));

    const away = spills && !offload && held && !fitsHere(memory);
    const remote = foreign || offload || away;
    const system = platform ?? fleet.system;

    return {
      remote,
      offload,
      platform: remote ? system : platform,
      systems: offload || away ? systems : [],
      memory,
      until,
      spill:
        spills && !offload && !away
          ? {
              to,
              pool,
              signal: Deferred.makeUnsafe<void>(),
              memory,
              elsewhere: () =>
                systems.length > 0 &&
                now() < until &&
                holders(memory, pool, to).some(
                  (a) => a.platform !== fleet.system && a.host !== fleet.host,
                ),
            }
          : undefined,
    };
  };

  /** Runs.ts `builder` (5050-5076), for a build that reserves nothing on a controller that publishes. */
  const builder = (pool: Pool, system: string | null): "wait" | "offload" | null => {
    const of = system ?? fleet.system;

    const builders = usage().filter(
      (a) =>
        (a.connected || a.graced) &&
        a.current &&
        !a.evaluator &&
        a.builds > 0 &&
        a.platform === of &&
        a.pools.includes(pool),
    );

    if (builders.length === 0) return null;

    if (of !== fleet.system) return "wait";

    return builders.some((a) => a.freeBuilds > 0) ? "offload" : null;
  };

  /** One round of Runs.ts's spill loop (6021-6077), without waking sleepers or this host's memory. */
  const spill = (tasks: Slots.Slots) => {
    const given = new Map<string, number>();

    for (const agent of helpers()) {
      let room = agent.room;
      let first = agent.first;

      for (let free = agent.free; free > 0; free--) {
        const took = tasks.spill(
          agent.platform,
          agent.portableOnly,
          agent.pools,
          (memory, spill) =>
            (first || (!agent.stale && (room === null || reservation(agent, memory) <= room))) &&
            (holdsWhole(agent, memory) || !heldWhole(memory, spill.pool, spill.to)),
          (claim) => {
            const platforms = claim.spill?.to ?? [agent.platform];

            return (
              load(claim.project, ...platforms) +
              platforms.reduce((sum, p) => sum + (given.get(`${p} ${claim.project}`) ?? 0), 0)
            );
          },
        );

        if (took === null) break;
        const at = `${agent.platform} ${took.project}`;
        given.set(at, (given.get(at) ?? 0) + 1);

        if (room !== null) room -= reservation(agent, took.memory);
        first = false;
      }
    }

    tasks.poke();
  };

  return { place, builder, spill };
};
