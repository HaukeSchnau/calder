import type { Pool } from "#/Protocol.ts";

/** An agent as it connects (Agents `connect`), and how much of its host CI may use. */
export interface Agent {
  readonly name: string;
  readonly platform: string;
  readonly slots: number;
  /** Builds of its platform it runs at once (`calder agent --builds`). */
  readonly builds: number;
  /** Bytes its jobs may hold together, its class's reach where it admits by its host's memory. */
  readonly memory: number | null;
  /** Bytes a job without a measured peak reserves. */
  readonly each: number | null;
  /**
   * Bytes its host keeps free beside CI where it admits jobs by its host's memory (`calder agent
   * --headroom`), or null.
   */
  readonly headroom: number | null;
  readonly evaluates: boolean;
  readonly portableOnly: boolean;
  readonly pools: ReadonlyArray<Pool>;
  readonly host: string;
}

/** The controller's slots and the agents around it. */
export interface Fleet {
  /** The controller's own system. */
  readonly system: string;
  /** The controller's hostname, which an agent on the same host shares. */
  readonly host: string;
  readonly slots: {
    /** Plans, and as many build evaluations apart from them (Runs.ts `evaluations`). */
    readonly plans: number;
    /** As many as plans by default. */
    readonly evaluations?: number;
    readonly builds: number;
    readonly tasks: number;
    readonly actions: number;
  };
  /** Bytes one of the controller's jobs may hold (Config `jobs.memory`). */
  readonly jobMemory: number | null;
  /** How many hosts /etc/nix/machines lists for each other system, which its remote build slots scale by. */
  readonly builders: Readonly<Record<string, number>>;
  readonly agents: ReadonlyArray<Agent>;
}

const gib = 1024 ** 3;
const pools: ReadonlyArray<Pool> = ["trusted", "default-branch", "pr", "fork"];

/**
 * The fleet from 12 to 14 Dec, as fleet eb263f9 (11 Dec, 22:40) configured it: srv-2's controller slots
 * (services/calder/nixos.nix), its builders (fleet/hosts.ts srv-2 `nix.builders`), and each agent's slots,
 * reach, `each` and headroom from its host's ci and agents classes (fleet.json `slices`, which
 * realizers/nixos.nix hands the agent). The controller's job memory is srv-2's ci reach. m1 builds 2 at once
 * (services/apple-builder/operations/calder-agent.nix). srv-1's and srv-2's agents only deploy (`slots =
 * 0`), so they're left out. The tower sleeps when idle; here it never does.
 */
export const december: Fleet = {
  system: "aarch64-linux",
  host: "srv-2",
  slots: { plans: 2, builds: 2, tasks: 2, actions: 4 },
  jobMemory: 4_328_521_728,
  builders: { "x86_64-linux": 2, "aarch64-darwin": 2 },
  agents: [
    {
      name: "dev-hauke-tasks",
      platform: "x86_64-linux",
      slots: 4,
      builds: 2,
      memory: 33_856_421_888,
      each: 2.5 * gib,
      headroom: 8 * gib,
      evaluates: true,
      portableOnly: true,
      pools,
      host: "dev-hauke",
    },
    {
      name: "tower",
      platform: "x86_64-linux",
      slots: 3,
      builds: 2,
      memory: 5_939_134_464,
      each: 2.5 * gib,
      headroom: 4 * gib,
      evaluates: true,
      portableOnly: false,
      pools,
      host: "tower",
    },
    {
      name: "m1",
      platform: "aarch64-darwin",
      slots: 2,
      builds: 2,
      memory: null,
      each: null,
      headroom: null,
      evaluates: false,
      portableOnly: false,
      pools,
      host: "m1",
    },
  ],
};
