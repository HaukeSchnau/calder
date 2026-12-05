import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What a job's cgroup says the job needs once it ended (`of`). */
export interface Need {
  /** The most its cgroup held (memory.peak). */
  readonly peak: number;
  /** What its step's next jobs are sized by: the peak, or for a starved job more than the limit it ran into. */
  readonly bytes: number;
  /** The memory.high or memory.max it ran into and the share of its run it stalled there, or null. */
  readonly starved: { readonly limit: number; readonly stalled: number } | null;
}

/**
 * A starved job counts as needing half again the limit it ran into: enough that its next job goes to an
 * agent with room for it to grow (Agents `holdsWhole`), whose run then records what it really holds.
 */
const growth = 1.5;

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

const number = (file: string) => {
  const text = read(file)?.trim();

  return text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined;
};

const count = (text: string | undefined, key: string) =>
  Number(new RegExp(`^${key} (\\d+)$`, "m").exec(text ?? "")?.[1] ?? 0);

/**
 * What the job in cgroup `path` (as `/proc/<pid>/cgroup` names it) needs after running for `ranMs`. A job
 * throttled at a memory limit holds no more than the limit, however much it would take: t3code's lint
 * peaked at 4.5 GiB under the tower's 4.5 GiB while it needs 6.4, and that peak made the tower look large
 * enough for its next run. So a job the kernel killed for memory, or that held at least 90% of the smallest
 * memory.high or memory.max of its cgroup and the slices above it while all of it stalled on memory for a
 * tenth of its run (memory.pressure's `full`), counts as needing more than that limit. Stalls alone don't:
 * a job far below every limit stalls when the whole host is short of memory, which no other agent's size
 * would change. On dev-hauke, the lint without room stalled 33% of its run at its 1.5 GB limit; with room,
 * 8% at 2.4 GB of 31 GB. Null without cgroup v2, as on macOS.
 */
export const of = (path: string, ranMs: number, root = "/sys/fs/cgroup"): Need | null => {
  const dir = join(root, path);
  const peak = number(join(dir, "memory.peak"));

  if (peak === undefined || peak <= 0) return null;
  let limit = Number.POSITIVE_INFINITY;

  for (let at = dir; at.startsWith(root) && at !== root; at = dirname(at))
    for (const kind of ["memory.high", "memory.max"])
      limit = Math.min(limit, number(join(at, kind)) ?? Number.POSITIVE_INFINITY);

  // Counts kills by a slice's memory.max above it too, since the killed process was the job's. Reaching a
  // memory.max alone (its `max` event) doesn't count: reclaiming page cache there is routine.
  const killed = count(read(join(dir, "memory.events")), "oom_kill") > 0;
  const full = Number(/^full .*total=(\d+)/m.exec(read(join(dir, "memory.pressure")) ?? "")?.[1]);
  const stalled = ranMs > 0 && Number.isFinite(full) ? full / 1000 / ranMs : 0;

  const starved =
    Number.isFinite(limit) && (killed || (peak >= 0.9 * limit && stalled >= 0.1))
      ? { limit, stalled }
      : null;

  return {
    peak,
    bytes: starved === null ? peak : Math.ceil(Math.max(peak, starved.limit) * growth),
    starved,
  };
};
