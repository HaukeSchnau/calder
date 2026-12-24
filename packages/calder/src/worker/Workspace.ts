import * as Effect from "effect/Effect";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import * as Exec from "#/Exec.ts";

const btrfsMagic = 0x9123683e;

/**
 * A task slot: a btrfs subvolume with the checkout (`src`) and the `.ci/` cache root (`cache`), so both
 * travel together when a slot is cloned. `deps` records the dependency key the slot was set up for.
 */
export interface Slot {
  readonly root: string;
  readonly src: string;
  readonly cache: string;
  /** Whether `.ci/setup` has to run for this key and the result should become a snapshot. */
  readonly fresh: boolean;
  readonly restored: boolean;
  readonly snapshots: boolean;
}

const isBtrfs = (dir: string) => {
  try {
    return statfsSync(dir).type === btrfsMagic;
  } catch {
    return false;
  }
};

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim() : null);

const btrfs = (args: ReadonlyArray<string>) => Exec.run(["btrfs", ...args]);

const isSubvolume = (path: string) => statSync(path, { throwIfNoEntry: false })?.ino === 256;

const remove = (path: string) =>
  isSubvolume(path)
    ? btrfs(["subvolume", "delete", path]).pipe(Effect.asVoid)
    : Effect.sync(() => rmSync(path, { recursive: true, force: true }));

const snapshotDir = (root: string) => join(dirname(root), ".deps");

/**
 * Removes what a job left at `path` in place of a directory, such as a link, which the checkout and the
 * cleanup would otherwise follow out of the slot, and says whether it did. Unlinking never follows a link.
 */
const unlinkOther = (path: string) => {
  const stat = lstatSync(path, { throwIfNoEntry: false });

  if (stat === undefined || stat.isDirectory()) return false;
  unlinkSync(path);

  return true;
};

/**
 * Marks a slot or a snapshot as just used, by its modification time: the host's retention removes
 * slots unused for some days (retention.nix, agent-retention.py), and the cleanup here keeps the most
 * recently used snapshots. A snapshot or a slot cloned from one starts with the modification time it
 * was taken with, which can be days old.
 */
const used = (path: string) =>
  Effect.sync(() => {
    const now = new Date();
    utimesSync(path, now, now);
  }).pipe(
    // Another slot's cleanup may have removed the snapshot.
    Effect.catchDefect((defect) =>
      (defect as NodeJS.ErrnoException).code === "ENOENT" ? Effect.void : Effect.die(defect),
    ),
  );

/**
 * Opens a slot for a dependency key. A slot set up for another key is replaced by a writable snapshot of
 * one that was set up for this key, which takes a second instead of an install. Otherwise the setup
 * installs over what the slot holds, so the slot loses its key until `remember` records the new one:
 * a setup that fails or is cancelled halfway leaves a slot no key may use as it is.
 */
export const open = (root: string, deps: string | null) =>
  Effect.gen(function* () {
    mkdirSync(dirname(root), { recursive: true });
    const marker = join(root, "deps");
    const snapshots = deps !== null && isBtrfs(dirname(root));
    const snapshot = deps === null ? null : join(snapshotDir(root), deps);
    let restored = false;
    unlinkOther(root);

    if (snapshots && snapshot !== null && read(marker) !== deps && existsSync(snapshot)) {
      // First, so that no other slot's cleanup takes it for an old one meanwhile.
      yield* used(snapshot);

      if (existsSync(root)) yield* remove(root);
      yield* btrfs(["subvolume", "snapshot", snapshot, root]);
      restored = true;
    } else if (!existsSync(root)) {
      if (snapshots) yield* btrfs(["subvolume", "create", root]);
      else mkdirSync(root, { recursive: true });
    }

    const src = join(root, "src");
    const cache = join(root, "cache");

    // What the setup installed went with them.
    if ([src, cache].map(unlinkOther).includes(true)) rmSync(marker, { force: true });
    mkdirSync(src, { recursive: true });
    mkdirSync(cache, { recursive: true });
    const fresh = deps !== null && read(marker) !== deps;

    if (fresh) rmSync(marker, { force: true });
    yield* used(root);

    return { root, src, cache, fresh, restored, snapshots } satisfies Slot;
  });

/** After `.ci/setup` succeeded for a new key: remember it and keep a snapshot for other slots to clone. */
export const remember = (slot: Slot, deps: string, keep = 3) =>
  Effect.gen(function* () {
    writeFileSync(join(slot.root, "deps"), `${deps}\n`);

    if (!slot.snapshots) return;
    const dir = snapshotDir(slot.root);
    mkdirSync(dir, { recursive: true });
    rmSync(join(slot.cache, "tmp"), { recursive: true, force: true });
    const target = join(dir, deps);

    // Slots set up for the same key at once race for the snapshot: each takes its own, and only the
    // first rename wins.
    if (!existsSync(target)) {
      // Not the process id, which jobs in other units share.
      const own = `${target}.${randomBytes(8).toString("hex")}`;
      yield* btrfs(["subvolume", "snapshot", slot.root, own]);

      const won = yield* Effect.sync(() => {
        try {
          renameSync(own, target);

          return true;
        } catch {
          return false;
        }
      });

      if (!won) yield* remove(own);
    }

    yield* used(target);

    // Another slot's cleanup may remove a snapshot once it is listed.
    const old = readdirSync(dir)
      .filter((name) => !name.includes("."))
      .flatMap((name) => {
        const path = join(dir, name);
        const at = statSync(path, { throwIfNoEntry: false })?.mtimeMs;

        return at === undefined ? [] : [{ path, at }];
      })
      .toSorted((a, b) => b.at - a.at)
      .slice(keep);

    yield* Effect.forEach(old, (s) => remove(s.path).pipe(Effect.ignore), { discard: true });
  });
