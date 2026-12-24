import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What a job's cgroup says the job needs once it ended (`of`). */
export interface Need {
  /** The most its cgroup held (memory.peak), page cache included. */
  readonly peak: number;
  /**
   * What its step's next jobs are sized by: the most it held that the kernel can't reclaim (`held`), read
   * while it ran, where those reads saw it near its peak, else the peak; for a starved job more than the
   * limit it ran into.
   */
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

/** What a job's cgroup was read to hold (`reading`), or the most of each over its run (`add`). */
export interface Samples {
  /** memory.current. */
  readonly current: number;
  /** What it holds that the kernel can't reclaim without swapping. */
  readonly held: number;
}

/**
 * memory.current of the cgroup in directory `dir`, and what it holds that the kernel can't reclaim without
 * swapping (`held`): all it is charged less its page cache that isn't shared memory, and less the kernel's
 * reclaimable caches. A checkout, the store paths a shell copies and the files a job reads make its
 * memory.peak large while the kernel frees them at no cost: t3code's lint peaked at 5.4 GiB while it held
 * 0.5 on average. Null where the files can't be read, as without cgroup v2.
 */
export const reading = (dir: string): Samples | null => {
  const current = number(join(dir, "memory.current"));
  const stat = read(join(dir, "memory.stat"));

  if (current === undefined || stat === undefined) return null;

  return {
    current,
    held: Math.max(
      0,
      current - count(stat, "file") + count(stat, "shmem") - count(stat, "slab_reclaimable"),
    ),
  };
};

/**
 * What the cgroup in directory `dir` holds that MemAvailable doesn't count as free: all it is charged less
 * the pages on the kernel's file lists and its reclaimable slab. Unlike `reading`'s `held`, that leaves out
 * pages freed with MADV_FREE, which memory.stat's `anon` still counts and `file` doesn't. Null where any of
 * the counters can't be read, since the cgroup would seem to hold more than it does.
 */
export const taken = (dir: string): number | null => {
  const current = number(join(dir, "memory.current"));
  const stat = read(join(dir, "memory.stat")) ?? "";

  const free = ["inactive_file", "active_file", "slab_reclaimable"].map((key) =>
    Number(new RegExp(`^${key} (\\d+)$`, "m").exec(stat)?.[1] ?? Number.NaN),
  );

  const held = (current ?? Number.NaN) - free.reduce((sum, bytes) => sum + bytes, 0);

  return Number.isNaN(held) ? null : Math.max(0, held);
};

/** `samples` with a `reading` added, or as they were without one. */
export const add = (samples: Samples | null, now: Samples | null): Samples | null =>
  now === null
    ? samples
    : {
        current: Math.max(samples?.current ?? 0, now.current),
        held: Math.max(samples?.held ?? 0, now.held),
      };

/**
 * Samples that saw the job near its peak: at least this share of memory.peak. Below it they missed a spike
 * between two reads, or the job was shorter than one, and the peak stands. No kernel counter keeps the most
 * a cgroup held without its page cache, so a rise of `held` between two reads while the total stays flat,
 * as anonymous memory replaces cache at a limit, goes unseen; a job that stalls there still counts as
 * starved.
 */
const sawPeak = 0.9;

/**
 * What the job in cgroup `path` (as `/proc/<pid>/cgroup` names it) needs after running for `ranMs`. A job
 * throttled at a memory limit holds no more than the limit, however much it would take: t3code's lint
 * peaked at 4.5 GiB under the tower's 4.5 GiB while it needs 6.4, and that peak made the tower look large
 * enough for its next run. So a job the kernel killed for memory, or that held at least 90% of the smallest
 * memory.high or memory.max of its cgroup and the slices above it while all of it stalled on memory for a
 * tenth of its run (memory.pressure's `full`), counts as needing more than that limit. Stalls alone don't:
 * a job far below every limit stalls when the whole host is short of memory, which no other agent's size
 * would change. On dev-hauke, the lint without room stalled 33% of its run at its 1.5 GB limit; with room,
 * 8% at 2.4 GB of 31 GB. `samples` are what the job was read to hold while it ran (`add`). Null
 * without cgroup v2, as on macOS.
 */
export const of = (
  path: string,
  ranMs: number,
  root = "/sys/fs/cgroup",
  samples: Samples | null = null,
): Need | null => {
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
    bytes:
      starved !== null
        ? Math.ceil(Math.max(peak, starved.limit) * growth)
        : samples !== null && samples.current >= sawPeak * peak
          ? samples.held
          : peak,
    starved,
  };
};
