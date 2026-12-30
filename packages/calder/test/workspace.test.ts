import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Workspace from "#/worker/Workspace.ts";

// A plain directory as the slot and no snapshots: nothing here runs btrfs.
const noProcesses = ChildProcessSpawner.make(() =>
  Effect.die(new Error("no processes in this test")),
);

const open = (root: string, deps: string | null) =>
  Workspace.open(root, deps).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noProcesses),
  );

/** A slot that was just set up for `a`, on btrfs or not: `open` would ask `btrfs` for a new one there. */
const setUp = (dir: string): Workspace.Slot => {
  const root = join(dir, "slot-0");
  const slot = { root, src: join(root, "src"), cache: join(root, "cache") };
  mkdirSync(slot.src, { recursive: true });
  mkdirSync(slot.cache);

  return { ...slot, fresh: true, restored: false, snapshots: true };
};

describe("Workspace", () => {
  it.effect(
    "takes the key off a slot that is set up for another, so a setup that stops halfway leaves it unused",
    () =>
      Effect.gen(function* () {
        const root = join(mkdtempSync(join(tmpdir(), "calder-slot-")), "slot-0");
        mkdirSync(root);
        writeFileSync(join(root, "deps"), "a\n");
        expect((yield* open(root, "a")).fresh).toBe(false);

        expect((yield* open(root, "b")).fresh).toBe(true);
        expect(existsSync(join(root, "deps"))).toBe(false);
        expect((yield* open(root, "a")).fresh).toBe(true);
      }),
  );

  it.effect("marks the slot used by its modification time, which the host's retention reads", () =>
    Effect.gen(function* () {
      const root = join(mkdtempSync(join(tmpdir(), "calder-slot-")), "slot-0");
      mkdirSync(join(root, "src"), { recursive: true });
      mkdirSync(join(root, "cache"));
      const weekAgo = new Date(Date.now() - 8 * 86_400_000);
      utimesSync(root, weekAgo, weekAgo);
      yield* open(root, "a");
      expect(Date.now() - statSync(root).mtimeMs).toBeLessThan(60_000);
    }),
  );
  it.effect(
    "sets a slot up again that the host's retention removed while its job still waited to start",
    () =>
      Effect.gen(function* () {
        const root = join(mkdtempSync(join(tmpdir(), "calder-slot-")), "slot-0");
        yield* open(root, null);
        writeFileSync(join(root, "deps"), "a\n");
        expect((yield* open(root, "a")).fresh).toBe(false);

        rmSync(root, { recursive: true });
        const slot = yield* open(root, "a");
        expect(slot.fresh).toBe(true);
        expect(lstatSync(slot.src).isDirectory()).toBe(true);
      }),
  );

  it.effect(
    "replaces a link a job left as the slot, its checkout or its cache, and leaves what it points at alone",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "calder-slot-"));
        const outside = join(dir, "outside");
        mkdirSync(outside);
        writeFileSync(join(outside, "keep"), "");
        const root = join(dir, "slot-0");
        mkdirSync(root);
        symlinkSync(outside, join(root, "src"));
        symlinkSync(outside, join(root, "cache"));

        const slot = yield* open(root, "a");
        expect(lstatSync(slot.src).isDirectory()).toBe(true);
        expect(lstatSync(slot.cache).isDirectory()).toBe(true);

        rmSync(root, { recursive: true });
        symlinkSync(outside, root);
        yield* open(root, null);
        expect(lstatSync(root).isDirectory()).toBe(true);
        expect(readdirSync(outside)).toEqual(["keep"]);
      }),
  );

  it.effect("keeps the three snapshots used last when another slot removes one meanwhile", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "calder-slot-"));
      const deps = join(dir, ".deps");

      for (const [i, name] of ["a", "b", "c", "d"].entries()) {
        mkdirSync(join(deps, name), { recursive: true });
        utimesSync(join(deps, name), 1000 + i, 1000 + i);
      }

      // Listed, but gone when looked at.
      symlinkSync(join(dir, "removed"), join(deps, "gone"));
      const slot = setUp(dir);

      yield* Workspace.remember(slot, "a").pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noProcesses),
      );

      // It leaves that one's path alone, where a new snapshot of the same key may be by now.
      expect(readdirSync(deps).toSorted()).toEqual(["a", "c", "d", "gone"]);
      expect((yield* open(slot.root, "a")).fresh).toBe(false);
    }),
  );

  it.effect("keeps a setup whose own snapshot another slot removes at once", () =>
    Effect.gen(function* () {
      const slot = setUp(mkdtempSync(join(tmpdir(), "calder-slot-")));

      // `btrfs` succeeds, but its snapshot is gone by the time it is marked used.
      yield* Workspace.remember(slot, "a").pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              }),
            ),
          ),
        ),
      );

      expect((yield* open(slot.root, "a")).fresh).toBe(false);
    }),
  );
});
