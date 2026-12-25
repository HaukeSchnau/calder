import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A host's memory as an agent sees it now: what is free beyond the headroom it keeps for everything else,
 * and how much the host stalls on memory. The host's other work, such as interactive agents and Nix
 * builds, takes what it needs from the same memory, so nothing here is reserved for jobs.
 */
export interface Live {
  /** Bytes MemAvailable holds beyond the headroom; negative once the host is below the headroom. */
  readonly free: number;
  /**
   * The share of the last 10 and 60 seconds some task stalled on memory, the larger of the two, in percent; 0
   * while the host has `plenty` free.
   */
  readonly pressure: number;
  /**
   * What each running job held, by its id, that `free` counts none of (MemoryNeed `taken`), read around it.
   * A job the agent couldn't read is missing, as all are from older agents and in the controller's own
   * reading.
   */
  readonly held?: Readonly<Record<string, number>>;
}

/**
 * Memory pressure, in percent of the time some task stalled, at and above which no job starts beside
 * others. T3 places no new agent from 20 (fork's placement), so jobs stop first and the agents keep the
 * host: on 7 Dec srv-2 read 67 while its agents swapped at their ceiling.
 */
export const pressureLimit = 10;

/**
 * Bytes no one uses (MemFree) at and above which stalls aren't the host's: some of its processes ran into a limit
 * of their own, which jobs beside them don't tighten. On 25 Dec dev-hauke read 41 with over 20 GiB unused, and
 * started nothing for 60 waiting jobs. MemAvailable doesn't tell: that night srv-2 had 12 GiB of it and 39 MB
 * free, and killed a job.
 */
const plenty = 8 * 1024 ** 3;

/**
 * How long a host's memory as an agent last said it counts. Agents say it every 5 seconds; one that
 * stopped saying it gets no job beside its others until it says it again.
 */
export const freshFor = 30_000;

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

/**
 * The headroom an agent admits jobs by its host's memory with, or null where it doesn't: only bytes above
 * 0 make it one. The agent, which then starts uncapped units, and the controller, which then admits it by
 * its host's memory, both decide by this.
 */
export const headroomOf = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

/** A line of /proc/meminfo's text, in bytes. */
const parseMeminfo = (meminfo: string, name: "MemAvailable" | "MemFree"): number | undefined => {
  const kb = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(meminfo)?.[1];

  return kb === undefined ? undefined : Number(kb) * 1024;
};

/** The larger of `some`'s avg10 and avg60 from a PSI file's text, as /proc/pressure/memory has it. */
export const parsePressure = (text: string): number | undefined => {
  const match = /^some avg10=(\d+(?:\.\d+)?) avg60=(\d+(?:\.\d+)?) /m.exec(text);

  return match === null ? undefined : Math.max(Number(match[1]), Number(match[2]));
};

/** The host's memory now, keeping `headroom` bytes free. Null where /proc doesn't say, as on macOS. */
export const now = (headroom: number, proc = "/proc"): Live | null => {
  const meminfo = read(join(proc, "meminfo")) ?? "";
  const available = parseMeminfo(meminfo, "MemAvailable");
  const pressure = parsePressure(read(join(proc, "pressure/memory")) ?? "");

  return available === undefined || pressure === undefined
    ? null
    : {
        free: available - headroom,
        pressure: (parseMeminfo(meminfo, "MemFree") ?? 0) >= plenty ? 0 : pressure,
      };
};

/**
 * Bytes to keep for a running job that reserved `reserves`: all of it but what it held when `live` was
 * read. A job without a reading keeps all of it, since MemAvailable may still count what it holds, as it
 * does page cache. One that holds more than it reserved keeps no more room, though it can still grow, and
 * gives no other job's rest away.
 */
export const rest = (live: Live, job: string, reserves: number) =>
  Math.max(0, reserves - (live.held?.[job] ?? 0));

/**
 * Bytes free for new work beside running work that keeps `reserved` bytes: what its jobs may still take
 * (`rest`), and all of what holds and unmeasured jobs reserved. None while the host stalls on memory.
 */
export const room = (live: Live, reserved: number) =>
  live.pressure >= pressureLimit ? 0 : live.free - reserved;

/**
 * Whether work of `bytes` may start now beside work that keeps `reserved` (`room`). Callers let work
 * start whatever this says while none of theirs runs, so CI always moves, however much the host's other
 * work holds.
 */
export const admits = (live: Live, reserved: number, bytes: number) =>
  live.pressure < pressureLimit && reserved + bytes <= live.free;
