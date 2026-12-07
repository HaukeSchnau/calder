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
  /** The share of the last 10 and 60 seconds some task stalled on memory, the larger of the two, in percent. */
  readonly pressure: number;
}

/**
 * Memory pressure, in percent of the time some task stalled, at and above which no job starts beside
 * others. T3 places no new agent from 20 (fork's placement), so jobs stop first and the agents keep the
 * host: on 7 Dec srv-2 read 67 while its agents swapped at their ceiling.
 */
export const pressureLimit = 10;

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

/** MemAvailable from /proc/meminfo's text, in bytes. */
export const parseAvailable = (meminfo: string): number | undefined => {
  const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1];

  return kb === undefined ? undefined : Number(kb) * 1024;
};

/** The larger of `some`'s avg10 and avg60 from a PSI file's text, as /proc/pressure/memory has it. */
export const parsePressure = (text: string): number | undefined => {
  const match = /^some avg10=(\d+(?:\.\d+)?) avg60=(\d+(?:\.\d+)?) /m.exec(text);

  return match === null ? undefined : Math.max(Number(match[1]), Number(match[2]));
};

/** The host's memory now, keeping `headroom` bytes free. Null where /proc doesn't say, as on macOS. */
export const now = (headroom: number, proc = "/proc"): Live | null => {
  const available = parseAvailable(read(join(proc, "meminfo")) ?? "");
  const pressure = parsePressure(read(join(proc, "pressure/memory")) ?? "");

  return available === undefined || pressure === undefined
    ? null
    : { free: available - headroom, pressure };
};

/**
 * Bytes free for new work beside work that reserved `reserved` bytes: what is free less all of what the
 * running work reserved. What that work already holds counts twice, once in MemAvailable and once in its
 * reservation, since nothing says which of it MemAvailable still counts: a job's page cache does, and a
 * finished job's cgroup keeps its charge. None while the host stalls on memory.
 */
export const room = (live: Live, reserved: number) =>
  live.pressure >= pressureLimit ? 0 : live.free - reserved;

/**
 * Whether work of `bytes` may start now beside work that reserved `reserved` (`room`). Callers let work
 * start whatever this says while none of theirs runs, so CI always moves, however much the host's other
 * work holds.
 */
export const admits = (live: Live, reserved: number, bytes: number) =>
  live.pressure < pressureLimit && reserved + bytes <= live.free;
