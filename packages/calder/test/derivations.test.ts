import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import type * as Os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Evaluators from "#/Evaluators.ts";
import { sha256 } from "#/Keys.ts";
import type { RunInfo } from "#/Protocol.ts";
import { askedAttrs, reportTag } from "./expression.ts";
import * as Footprint from "#/worker/Footprint.ts";
import {
  type Derivation,
  derivations,
  fromEarlier,
  jobMemory,
  type Memory,
  shardAttrs,
  shardPlan,
} from "#/worker/Resolve.ts";

vi.mock("node:os", async (original) => ({
  ...(await original<typeof Os>()),
  availableParallelism: () => 4,
}));

const run = (flake: string) => ({ flake }) as RunInfo;

const drv = (name: string) => ({
  drv: `/nix/store/00000000000000000000000000000000-${name}.drv`,
  out: `/nix/store/00000000000000000000000000000000-${name}`,
  system: "x86_64-linux",
});

const GiB = 2 ** 30;

/** What `nix eval` makes of an attribute: a derivation or null, an error Nix can't catch, and how much memory it takes. */
interface Attr {
  readonly value?: Derivation | null | "missing" | "unreachable";
  readonly bytes?: number;
}

/**
 * Answers `nix eval` like Nix does Calder's expression: reports the flake, then each attribute's
 * derivation in order, holding `bytes` more for each, until an attribute is missing. One that takes more
 * than `hang` bytes never finishes. `nix-store --check-validity` answers with `valid` and
 * `nix-store --query --requisites` with `closure`.
 */
const nix = (
  valid: () => boolean,
  options: {
    readonly evaluating?: Effect.Effect<void>;
    readonly closure?: () => ReadonlyArray<string>;
    readonly attrs?: Readonly<Record<string, Attr>>;
    readonly hang?: number;
    /** Loading the flake itself takes this much and never ends. */
    readonly heavyFlake?: number;
    /** The flake itself fails to load, such as an input that can't be fetched. */
    readonly broken?: boolean;
    /** Nix succeeds without reporting any attribute, as a Nix whose trace output changed would. */
    readonly silent?: boolean;
    /** The command (nix, or strace in front of it) is killed by a signal before the flake loads. */
    readonly killed?: "nix" | "strace";
  } = {},
) => {
  const calls: Array<string> = [];
  const evaluated: Array<ReadonlyArray<string>> = [];
  const held = new Map<number, number>();
  const line = (text: string) => new TextEncoder().encode(`${text}\n`);

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const argv = ChildProcess.isStandardCommand(command)
        ? [command.command, ...command.args]
        : [];

      calls.push(argv.slice(0, 2).join(" "));
      const evaluates = argv[1] === "eval";
      const pid = calls.length;
      held.set(pid, GiB / 4);
      let stderr: Stream.Stream<Uint8Array> = Stream.empty;
      let exit: Effect.Effect<number> = Effect.succeed(evaluates || valid() ? 0 : 1);

      if (
        options.killed !== undefined &&
        argv[0] === options.killed &&
        (argv[1] === "eval" || argv[0] === "strace")
      ) {
        calls[calls.length - 1] = argv.slice(0, 2).join(" ");

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(pid),
          exitCode: Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "ChildProcess",
              method: "exitCode",
              cause: new Error("Process interrupted due to receipt of signal: 'SIGKILL'"),
            }),
          ),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }

      if (evaluates) {
        yield* options.evaluating ?? Effect.void;
        const asked = askedAttrs(argv.at(-1)!);
        evaluated.push(asked);

        const reports: Array<Stream.Stream<Uint8Array>> =
          options.heavyFlake === undefined
            ? [
                Stream.make(
                  line(
                    options.broken
                      ? "error: cannot fetch input 'nixpkgs'"
                      : `trace: calder-flake-${reportTag(argv.at(-1)!)}`,
                  ),
                ),
              ]
            : [
                Stream.fromEffect(Effect.sync(() => held.set(pid, options.heavyFlake!))).pipe(
                  Stream.drain,
                ),
                Stream.never,
              ];

        if (options.heavyFlake !== undefined) exit = Effect.never;

        if (options.broken) exit = Effect.succeed(1);

        for (const [i, name] of options.broken || options.silent ? [] : asked.entries()) {
          const attr = options.attrs?.[name] ?? {};
          const value = attr.value === undefined ? (name === "b" ? null : drv(name)) : attr.value;

          const grow = Stream.fromEffect(
            Effect.sync(() => held.set(pid, held.get(pid)! + (attr.bytes ?? 0))),
          ).pipe(Stream.drain);

          if (value === "missing" || value === "unreachable") {
            const error =
              value === "missing"
                ? `attribute '${name}' missing`
                : "unable to download 'https://example.org/x': HTTP error 502";

            reports.push(
              Stream.make(
                line("error:"),
                line("       … while calling the 'seq' builtin"),
                line(`       error: ${error}`),
              ),
            );
            exit = Effect.succeed(1);
            break;
          }

          if ((attr.bytes ?? 0) > (options.hang ?? Number.POSITIVE_INFINITY)) {
            reports.push(grow, Stream.never);
            exit = Effect.never;
            break;
          }

          reports.push(
            grow,
            Stream.make(
              line(
                `trace: calder-derivation-${reportTag(argv.at(-1)!)} ${JSON.stringify([i, value])}`,
              ),
            ),
          );
        }

        stderr = Stream.flatten(Stream.fromIterable(reports));
      }

      // `--print-invalid` lists the invalid paths and succeeds; without it, any invalid path fails.
      const listing = argv.includes("--print-invalid");

      if (listing) exit = Effect.succeed(0);

      const stdout =
        argv[1] === "--query"
          ? (options.closure?.() ?? []).join("\n")
          : listing && !valid()
            ? argv.filter((a) => a.startsWith("/nix/store/")).join("\n")
            : "";

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(pid),
        exitCode: Effect.map(exit, ChildProcessSpawner.ExitCode),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  const memory = (budget: number | null): Memory => ({
    budget,
    resident: (pid) => held.get(pid) ?? 0,
    every: "10 millis",
  });

  return { calls, evaluated, spawner, memory };
};

const unlimited: Memory = { budget: null, resident: () => 0, every: "1 second" };

describe("evaluation shards", () => {
  it("limits concurrency by attributes, CPUs, job budget and current slice room", () => {
    const tower = { ...unlimited, budget: 4.2 * GiB };
    const dev = { ...unlimited, budget: Math.floor(12.6 * GiB) };
    expect(shardPlan(86, tower, 24)).toEqual({ count: 1, memory: tower });
    expect(shardPlan(3, dev, 24).count).toBe(1);
    expect(shardPlan(86, unlimited, 24)).toMatchObject({ count: 4, memory: { budget: null } });
    expect(shardPlan(86, dev, 2).count).toBe(2);
    const plan = shardPlan(86, dev, 24);
    expect(plan.count).toBe(3);
    expect(plan.memory.budget).toBe(Math.floor(dev.budget / 3));

    let room = 9 * GiB;
    const busy = shardPlan(86, { ...dev, room: () => room }, 24);
    expect(busy.count).toBe(2);
    room = 5 * GiB;
    expect(busy.memory.room?.()).toBe(2.5 * GiB);
  });

  it("keeps related checks and VM drivers together, in order, and spreads independent hosts", () => {
    const names = [
      "kit-lint",
      "srv-1",
      "srv-2",
      "kit-nix",
      "rebuild-drill.driver",
      "rebuild-drill",
      "code-lint",
      "model-lint",
    ];

    const attrs = names.map((name) => `checks.x86_64-linux.${name}`);
    const shards = shardAttrs(attrs, 4);
    expect(shards).toEqual(shardAttrs(attrs, 4));
    expect(shards.flat().toSorted()).toEqual(attrs.toSorted());
    const of = (index: number) => shards.find((shard) => shard.includes(attrs[index]!));
    expect(of(0)).toEqual([attrs[0], attrs[3]]);
    expect(of(1)).not.toBe(of(2));
    expect(of(4)).toEqual(of(5));
  });

  it("balances even one large family without dropping or reordering attributes", () => {
    const attrs = Array.from({ length: 11 }, (_, i) => `checks.x86_64-linux.kit-name-${i}`);
    const shards = shardAttrs(attrs, 4);
    expect(shards.map((s) => s.length).toSorted((a, b) => b - a)).toEqual([3, 3, 3, 2]);
    expect(shards.flat().toSorted()).toEqual(attrs.toSorted());

    for (const shard of shards) {
      const positions = shard.map((attr) => attrs.indexOf(attr));
      expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    }

    expect(shardAttrs([], 4)).toEqual([]);
    expect(shardAttrs(["a"], 4)).toEqual([["a"]]);
    expect(shardAttrs(attrs, 1)).toEqual([attrs]);
  });

  it("spreads heavy hosts and keeps .driver pairs atomic even after a large kit-* family", () => {
    const light = [
      ...Array.from({ length: 13 }, (_, i) => `checks.x86_64-linux.kit-realizer-${i}`),
      ...Array.from({ length: 8 }, (_, i) => `checks.x86_64-linux.kit-workspace-repos-${i}`),
      "checks.x86_64-linux.kit-diagrams",
      "checks.x86_64-linux.kit-explorer",
      "checks.x86_64-linux.kit-lint",
      ...Array.from({ length: 20 }, (_, i) => `checks.x86_64-linux.check-${i}`),
    ];

    const heavy = [
      "checks.x86_64-linux.agent-browser-lanes",
      "checks.x86_64-linux.kit-realizer-vms",
      "checks.x86_64-linux.rebuild-drill.driver",
      "checks.x86_64-linux.rebuild-drill",
      "checks.x86_64-linux.host-deploys.driver",
      "checks.x86_64-linux.host-deploys",
      "checks.x86_64-linux.dev-hauke",
      "checks.aarch64-darwin.m1",
      "checks.aarch64-darwin.mbp",
      "checks.aarch64-linux.srv-1",
      "checks.aarch64-linux.srv-2",
      "checks.x86_64-linux.tower",
    ];

    const heavySet = new Set(heavy);
    const attrs = [...light, ...heavy];

    for (const count of [3, 4]) {
      const shards = shardAttrs(attrs, count);
      expect(shards).toHaveLength(count);
      expect(shards.flat().toSorted()).toEqual(attrs.toSorted());

      // Every shard must preserve original input order and receive heavy targets.
      for (const shard of shards) {
        const positions = shard.map((attr) => attrs.indexOf(attr));
        expect(positions).toEqual(positions.toSorted((a, b) => a - b));
        expect(shard.filter((a) => heavySet.has(a)).length).toBeGreaterThanOrEqual(2);
      }

      // Each .driver and its VM test must stay in the same shard with driver before VM test.
      for (const vm of ["rebuild-drill", "host-deploys"]) {
        const driver = `checks.x86_64-linux.${vm}.driver`;
        const test = `checks.x86_64-linux.${vm}`;
        const shard = shards.find((s) => s.includes(driver))!;
        expect(shard.includes(test)).toBe(true);
        expect(shard.indexOf(driver)).toBeLessThan(shard.indexOf(test));
      }
    }
  });

  it("keeps .driver pairs together across shard boundaries without reversing interleaved order", () => {
    const boundary = [
      "checks.x86_64-linux.a",
      "checks.x86_64-linux.b",
      "checks.x86_64-linux.vm.driver",
      "checks.x86_64-linux.vm",
    ];

    const boundaryShards = shardAttrs(boundary, 2);
    const pairShard = boundaryShards.find((s) => s.includes("checks.x86_64-linux.vm.driver"))!;
    expect(pairShard.includes("checks.x86_64-linux.vm")).toBe(true);
    expect(pairShard.indexOf("checks.x86_64-linux.vm.driver")).toBeLessThan(
      pairShard.indexOf("checks.x86_64-linux.vm"),
    );

    const interleaved = [
      "checks.x86_64-linux.vm.driver",
      "checks.x86_64-linux.b",
      "checks.x86_64-linux.c",
      "checks.x86_64-linux.d",
      "checks.x86_64-linux.vm",
    ];

    const interleavedShards = shardAttrs(interleaved, 2);
    const vmShard = interleavedShards.find((s) => s.includes("checks.x86_64-linux.vm.driver"))!;
    expect(vmShard.includes("checks.x86_64-linux.vm")).toBe(true);

    for (const shard of interleavedShards) {
      const positions = shard.map((attr) => interleaved.indexOf(attr));
      expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    }
  });
});

describe("derivations", () => {
  it.effect("evaluates a locked revision once while its derivations are in the store", () =>
    Effect.gen(function* () {
      let valid = true;
      const { calls, spawner } = nix(() => valid);
      const dir = mkdtempSync(join(tmpdir(), "calder-derivations-"));

      const plan = (flake: string) =>
        derivations(run(flake), ["a", "b"], dir, undefined, unlimited).pipe(
          Effect.map((e) => e.derivations),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

      const first = yield* plan("git+file:///mirror?rev=1");
      expect(yield* plan("git+file:///mirror?rev=1")).toEqual(first);
      expect(first).toEqual(
        new Map([
          ["a", drv("a")],
          ["b", null],
        ]),
      );
      expect(calls).toEqual(["nix eval", "nix-store --check-validity"]);

      // Another revision replaces the repository's entry; a subset of it is a hit.
      yield* plan("git+file:///mirror?rev=2");

      const subset = yield* derivations(
        run("git+file:///mirror?rev=2"),
        ["a"],
        dir,
        undefined,
        unlimited,
      ).pipe(
        Effect.map((e) => e.derivations),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      expect(subset).toEqual(new Map([["a", drv("a")]]));
      expect(yield* plan("git+file:///mirror?rev=1")).toEqual(first);
      expect(calls.filter((c) => c === "nix eval")).toHaveLength(3);

      valid = false;
      yield* plan("git+file:///mirror?rev=1");
      yield* plan("git+file:///mirror");
      yield* plan("git+file:///mirror");
      expect(calls.filter((c) => c === "nix eval")).toHaveLength(6);
    }),
  );

  it.live("evaluates a revision once when two plans of it start together", () =>
    Effect.gen(function* () {
      const { calls, spawner } = nix(() => true, { evaluating: Effect.sleep("50 millis") });
      const dir = mkdtempSync(join(tmpdir(), "calder-derivations-"));

      const plan = derivations(
        run("git+file:///mirror?rev=1"),
        ["a", "b"],
        dir,
        undefined,
        unlimited,
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const [push, schedule] = yield* Effect.all([plan, plan], { concurrency: 2 });
      expect(schedule).toEqual(push);
      expect(calls.filter((c) => c === "nix eval")).toHaveLength(1);
    }),
  );

  it.live("evaluates another revision beside a plan that holds the repository's cache", () =>
    Effect.gen(function* () {
      // Each evaluation goes on only once both started.
      const both = yield* Deferred.make<void>();
      let started = 0;

      const evaluating = Effect.suspend(() => {
        started++;

        return started === 2 ? Deferred.succeed(both, undefined) : Deferred.await(both);
      });

      const { calls, spawner } = nix(() => true, { evaluating });
      const dir = mkdtempSync(join(tmpdir(), "calder-derivations-"));

      const plan = (flake: string) =>
        derivations(run(flake), ["a"], dir, undefined, unlimited).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

      yield* Effect.all([plan("git+file:///mirror?rev=1"), plan("git+file:///mirror?rev=2")], {
        concurrency: 2,
      });
      expect(calls.filter((c) => c === "nix eval")).toHaveLength(2);
    }),
  );

  it.effect("takes over the lock of a worker that died holding it", () =>
    Effect.gen(function* () {
      const { calls, spawner } = nix(() => true);
      const dir = mkdtempSync(join(tmpdir(), "calder-derivations-"));

      const plan = derivations(
        run("git+file:///mirror?rev=1"),
        ["a"],
        dir,
        undefined,
        unlimited,
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      yield* plan;

      // No process has this id: Linux caps them at 2^22.
      for (const name of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
        writeFileSync(
          join(dir, `${name}.${sha256("git+file:///mirror?rev=1").slice(0, 16)}.lock`),
          String(2 ** 23),
        );
      }

      yield* plan;
      expect(calls).toEqual(["nix eval", "nix-store --check-validity"]);
    }),
  );

  it.effect(
    "takes an earlier plan's derivations of the same tree, unless they mention its commit",
    () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(join(tmpdir(), "calder-derivations-"));
        // The closure of the earlier derivation: one .drv file, which may mention the commit.
        const closure = join(dir, "x-bundle.drv");
        const { calls, spawner } = nix(() => true, { closure: () => [closure] });
        const pr = "1".repeat(40);
        const committed = 1_761_609_600;
        const earlier = { revision: pr, derivations: { a: drv("a"), b: null }, app: "app" };

        const flake = new Map([
          ["flake.nix", "{ outputs = { self, nixpkgs }: { packages.x86_64-linux.bundle = 1; }; }"],
        ]);

        const take = (
          attrs: ReadonlyArray<string>,
          revision: Partial<Parameters<typeof fromEarlier>[2]> = {},
        ) =>
          fromEarlier(earlier, attrs, {
            committed: Option.some(committed),
            nix: flake,
            ...revision,
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        writeFileSync(
          closure,
          `Derive([("out","/nix/store/x-bundle","","")],[],[],"x86_64-linux","/bin/sh",[],[("version","0.1")])`,
        );
        expect(yield* take(["a", "b"])).toEqual(
          new Map([
            ["a", drv("a")],
            ["b", null],
          ]),
        );

        // A derivation that embeds the commit, such as a version from `self.shortRev` or `self.lastModified`, doesn't carry over.
        for (const mark of [pr.slice(0, 7), String(committed), "20251028000000", "20251028"]) {
          writeFileSync(
            closure,
            `Derive([("out","/nix/store/x-bundle","","")],[],[],"x86_64-linux","/bin/sh",[],[("version","0.1-${mark}")])`,
          );
          expect(yield* take(["a", "b"])).toBeUndefined();
        }

        // Of a plan that didn't evaluate every attribute this one needs, it takes those it did; none of a flake
        // that reads revCount, nor of one whose commit can't be read.
        writeFileSync(
          closure,
          `Derive([("out","/nix/store/x-bundle","","")],[],[],"x86_64-linux","/bin/sh",[],[("version","0.1")])`,
        );
        expect(yield* take(["a", "c"])).toEqual(new Map([["a", drv("a")]]));
        expect(yield* take(["c"])).toBeUndefined();
        expect(
          yield* take(["a", "b"], {
            nix: new Map([["nix/version.nix", 'self: "0.${toString self.revCount}"']]),
          }),
        ).toBeUndefined();
        expect(yield* take(["a", "b"], { committed: Option.none() })).toBeUndefined();
        expect(yield* take(["a", "b"])).toBeDefined();
        expect(calls.filter((c) => c === "nix eval")).toHaveLength(0);
      }),
  );
});

describe("evaluating within the job's memory", () => {
  const evaluate = (
    fake: ReturnType<typeof nix>,
    attrs: ReadonlyArray<string>,
    budget: number | null,
  ) =>
    Effect.gen(function* () {
      const logged: Array<string> = [];
      const log = (text: string) => Effect.sync(() => void logged.push(text));

      const {
        derivations: result,
        errors,
        tooLarge,
      } = yield* derivations(
        run("git+file:///mirror"),
        attrs,
        undefined,
        log,
        fake.memory(budget),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

      return { result, errors, tooLarge, logged };
    });

  it.live("reports the most one shard held and only rejects attributes above the full budget", () =>
    Effect.gen(function* () {
      const fake = nix(() => true, {
        attrs: { a: { bytes: GiB }, c: { bytes: 2 * GiB }, d: { bytes: GiB } },
      });

      const result = yield* derivations(
        run("flake"),
        ["a", "b", "c", "d"],
        null,
        undefined,
        fake.memory(16 * GiB),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

      expect(result.peak).toBe(2.25 * GiB);

      let attempts = 0;

      const large = nix(() => true, {
        attrs: {
          huge: { bytes: 17 * GiB },
          get host() {
            // Holds 5 GiB while evaluating the first time, then reports on the full-budget retry.
            return ++attempts === 1 ? { bytes: 5 * GiB } : {};
          },
        },
        hang: 4 * GiB,
      });

      const checked = yield* evaluate(large, ["a", "huge", "host", "d"], 16 * GiB);
      expect(checked.result).toEqual(new Map(["a", "host", "d"].map((name) => [name, drv(name)])));
      expect([...checked.tooLarge.values()]).toMatchObject([{ attr: "huge", budget: 16 * GiB }]);
      expect(attempts).toBe(2);
    }),
  );

  it.live("checks a flake that exceeds a shard against the whole job before failing", () =>
    Effect.gen(function* () {
      const fake = nix(() => true, { heavyFlake: 17 * GiB });
      const error = yield* Effect.flip(evaluate(fake, ["a", "b", "c", "d"], 16 * GiB));
      expect(error).toMatchObject({
        _tag: "TooLarge",
        attr: "loading the flake",
        budget: 16 * GiB,
      });
    }),
  );

  it.live("shares one evaluator while the attributes fit", () =>
    Effect.gen(function* () {
      const fake = nix(() => true, { attrs: { a: { bytes: GiB / 2 }, c: { bytes: GiB / 2 } } });
      const { result } = yield* evaluate(fake, ["a", "b", "c"], 3 * GiB);
      expect(result).toEqual(
        new Map([
          ["a", drv("a")],
          ["b", null],
          ["c", drv("c")],
        ]),
      );
      expect(fake.evaluated).toEqual([["a", "b", "c"]]);
    }),
  );

  it.live(
    "stops an evaluator only once it holds more than the budget, and goes on in a new one",
    () =>
      Effect.gen(function* () {
        // A host's check evaluates the host's configuration, which the host then shares: stopping after the
        // check because the host might grow as much would evaluate the configuration twice.
        const fake = nix(() => true, {
          attrs: {
            check: { bytes: 2 * GiB },
            host: { bytes: GiB / 4 },
            other: { bytes: GiB },
            last: { bytes: GiB / 4 },
          },
        });

        const { result } = yield* evaluate(fake, ["check", "host", "other", "last"], 3 * GiB);
        expect(result).toEqual(new Map(["check", "host", "other", "last"].map((h) => [h, drv(h)])));
        expect(fake.evaluated).toEqual([["check", "host", "other", "last"], ["last"]]);
      }),
  );

  it.live(
    "keeps a lone evaluator going in a slice that holds only leftover slab and the job itself",
    () =>
      Effect.gen(function* () {
        // srv-2's idle jobs slice held 1.47 GB of slab; the job's own unit charges its worker and page cache.
        const root = mkdtempSync(join(tmpdir(), "calder-cgroup-"));
        const slice = join(root, "calder.slice", "calder-jobs.slice");
        const unit = join(slice, "calder-job-trusted@1.service");
        mkdirSync(unit, { recursive: true });
        writeFileSync(join(slice, "memory.high"), String(8 * GiB));
        writeFileSync(join(slice, "memory.current"), String(1.5 * GiB + 5.5 * GiB));
        writeFileSync(join(unit, "memory.high"), String(7.5 * GiB));
        writeFileSync(join(unit, "memory.current"), String(5.5 * GiB));
        const self = join(root, "self");
        writeFileSync(self, "0::/calder.slice/calder-jobs.slice/calder-job-trusted@1.service\n");

        const fake = nix(() => true, {
          attrs: { x: { bytes: 2 * GiB }, y: { bytes: 2.5 * GiB }, z: { bytes: GiB / 4 } },
        });

        const memory = { ...fake.memory(5.5 * GiB), room: jobMemory(root, self).room! };
        yield* derivations(
          run("git+file:///mirror"),
          ["x", "y", "z"],
          undefined,
          undefined,
          memory,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));
        // 4.75 GiB after y, within the job's budget and the slice's room of 6.4 GiB: one evaluator. Counting
        // the slab and the job's own charge as neighbors left room for 4.6 GiB and stopped it before z.
        expect(fake.evaluated).toEqual([["x", "y", "z"]]);
      }),
  );

  it.live(
    "starts new evaluators when the slice has no room for more, but never fails an attribute for it",
    () =>
      Effect.gen(function* () {
        const fake = nix(() => true, {
          attrs: { x: { bytes: GiB }, y: { bytes: GiB }, z: { bytes: GiB } },
        });

        const logged: Array<string> = [];
        const memory = { ...fake.memory(3 * GiB), room: () => GiB / 2 };

        const { derivations: result, tooLarge } = yield* derivations(
          run("git+file:///mirror"),
          ["x", "y", "z"],
          undefined,
          (text) => Effect.sync(() => void logged.push(text)),
          memory,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

        expect(result).toEqual(new Map(["x", "y", "z"].map((h) => [h, drv(h)])));
        expect(tooLarge.size).toBe(0);
        // Each evaluator gets its first attribute whatever the slice holds, then stops.
        expect(fake.evaluated).toEqual([["x", "y", "z"], ["y", "z"], ["z"]]);
        expect(logged.at(-1)).toContain(
          "with 3 evaluators, 2 of them for want of room in the jobs slice",
        );
      }),
  );

  it.live(
    "leaves out an attribute that outgrows the budget even on its own, saying which, and goes on with the rest",
    () =>
      Effect.gen(function* () {
        const fake = nix(() => true, {
          attrs: {
            a: { bytes: GiB / 2 },
            huge: { bytes: 4 * GiB },
            c: { bytes: GiB / 2 },
            d: { bytes: GiB / 2 },
          },
          hang: 3 * GiB,
        });

        const { result, tooLarge } = yield* evaluate(fake, ["a", "huge", "c", "d"], 3 * GiB);
        expect(result).toEqual(
          new Map([
            ["a", drv("a")],
            ["c", drv("c")],
            ["d", drv("d")],
          ]),
        );
        expect([...tooLarge.values()]).toMatchObject([
          { _tag: "TooLarge", attr: "huge", budget: 3 * GiB },
        ]);
        expect(tooLarge.get("huge")!.message).toContain("took more than 3.0 GiB");
        // It gets another try in an evaluator of its own before it counts as too large; nothing swaps or waits,
        // and how much it grew doesn't give the rest an evaluator each.
        expect(fake.evaluated).toEqual([
          ["a", "huge", "c", "d"],
          ["huge", "c", "d"],
          ["c", "d"],
        ]);
      }),
  );

  it.live(
    "tries an attribute Nix can't evaluate once more, then leaves it out with Nix's reason, uncached",
    () =>
      Effect.gen(function* () {
        const fake = nix(() => true, { attrs: { gone: { value: "missing" } } });
        const { result, errors, logged } = yield* evaluate(fake, ["a", "gone", "c"], null);
        expect(result).toEqual(
          new Map([
            ["a", drv("a")],
            ["c", drv("c")],
          ]),
        );
        expect(errors).toEqual(new Map([["gone", "attribute 'gone' missing"]]));
        expect(fake.evaluated).toEqual([["a", "gone", "c"], ["gone", "c"], ["c"]]);
        expect(logged).toContain("gone did not evaluate: attribute 'gone' missing");
      }),
  );

  it.live("retries an error many attributes share only until two failed with it", () =>
    Effect.gen(function* () {
      const down = { value: "unreachable" as const };
      const fake = nix(() => true, { attrs: { x: down, y: down, z: down } });
      const { errors } = yield* evaluate(fake, ["x", "y", "z"], null);
      expect([...errors.keys()]).toEqual(["x", "y", "z"]);
      expect(fake.evaluated).toEqual([
        ["x", "y", "z"],
        ["x", "y", "z"],
        ["y", "z"],
        ["y", "z"],
        ["z"],
      ]);
    }),
  );

  it.live("says it was loading the flake that outgrew the budget", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        evaluate(
          nix(() => true, { heavyFlake: 4 * GiB }),
          ["a"],
          3 * GiB,
        ),
      );

      expect(error.message).toMatch(/^Loading the flake took more than 3.0 GiB/);
    }),
  );

  it.live(
    "doesn't cache an attribute whose evaluation failed, so the next plan tries it again",
    () =>
      Effect.gen(function* () {
        let flaky = true;

        const fake = nix(() => true, {
          attrs: {
            get shell() {
              return flaky ? { value: "missing" as const } : {};
            },
          },
        });

        const dir = mkdtempSync(join(tmpdir(), "calder-derivations-"));

        const plan = derivations(
          run("git+file:///mirror?rev=1"),
          ["shell"],
          dir,
          undefined,
          unlimited,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

        const twice = derivations(
          run("git+file:///mirror?rev=1"),
          ["a", "shell"],
          dir,
          undefined,
          unlimited,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

        expect((yield* twice).derivations).toEqual(new Map([["a", drv("a")]]));
        flaky = false;
        // The next plan of the commit evaluates only what the cache lacks.
        expect((yield* twice).derivations).toEqual(
          new Map([
            ["a", drv("a")],
            ["shell", drv("shell")],
          ]),
        );
        expect(fake.evaluated.at(-1)).toEqual(["shell"]);
        expect((yield* plan).derivations).toEqual(new Map([["shell", drv("shell")]]));
      }),
  );

  it.live(
    "says how much its evaluators held beside what the cache answered, which sizes the project's next evaluations",
    () =>
      Effect.gen(function* () {
        const fake = nix(() => true, {
          attrs: { a: { bytes: GiB / 2 }, b: { bytes: GiB }, c: { bytes: GiB / 4 } },
        });

        const dir = mkdtempSync(join(tmpdir(), "calder-derivations-"));

        const evaluate = (attrs: ReadonlyArray<string>) =>
          derivations(
            run("git+file:///mirror?rev=1"),
            attrs,
            dir,
            undefined,
            fake.memory(4 * GiB),
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

        yield* evaluate(["a"]);
        // a comes from the cache, b and c from an evaluator, which holds b's gigabyte when it goes on to c.
        const rest = yield* evaluate(["a", "b", "c"]);
        expect(fake.evaluated.at(-1)).toEqual(["b", "c"]);
        expect(rest.peak).toBeGreaterThanOrEqual(GiB);
        // All from the cache: no evaluator ran.
        expect((yield* evaluate(["a", "b", "c"])).peak).toBeUndefined();
      }),
  );

  it.live(
    "fails fast as too large when nix is killed loading the flake, and falls back when strace is",
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          evaluate(
            nix(() => true, { killed: "nix" }),
            ["a"],
            3 * GiB,
          ),
        );

        expect(error.message).toMatch(/^Loading the flake took more than 3.0 GiB/);

        const fake = nix(() => true, { killed: "strace" });

        const recorder = {
          source: "/nix/store/x-source",
          url: "path:/nix/store/x-source?rev=1",
          revision: "1",
          at: Footprint.tree([]),
          marks: [],
          pinned: new Set<string>(),
          context: "nix",
          nonce: "5eed",
          narHash: "sha256-source=",
          read: () => Effect.succeed(new Map<string, string>()),
        };

        const result = yield* derivations(
          run("git+file:///mirror"),
          ["a"],
          undefined,
          undefined,
          unlimited,
          { recorder },
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

        expect(result.derivations).toEqual(new Map([["a", drv("a")]]));
        expect(fake.calls.filter((c) => c === "strace -f" || c === "nix eval")).toEqual([
          "strace -f",
          "nix eval",
        ]);
      }),
  );

  it.live("evaluates as before, recording nothing, when recording what Nix read fails", () =>
    Effect.gen(function* () {
      const fake = nix(() => true);

      const recorder = {
        source: "/nix/store/x-source",
        url: "path:/nix/store/x-source?rev=1",
        revision: "1",
        at: Footprint.tree([]),
        marks: [],
        pinned: new Set<string>(),
        context: "nix",
        nonce: "5eed",
        narHash: "sha256-source=",
        read: () => Effect.succeed(new Map<string, string>()),
      };

      const logged: Array<string> = [];
      const log = (text: string) => Effect.sync(() => void logged.push(text));

      const result = yield* derivations(
        run("git+file:///mirror"),
        ["a"],
        undefined,
        log,
        unlimited,
        { recorder },
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));

      expect(result.derivations).toEqual(new Map([["a", drv("a")]]));
      expect(result.recorded).toBeUndefined();
      // strace ran nothing that reported (as without ptrace), then nix ran alone.
      expect(fake.calls.filter((c) => c === "strace -f" || c === "nix eval")).toEqual([
        "strace -f",
        "nix eval",
      ]);
      expect(logged.some((l) => l.startsWith("recording what Nix read failed"))).toBe(true);
    }),
  );

  it.live("fails without caching when Nix's reports don't match the expression", () =>
    Effect.gen(function* () {
      const fake = nix(() => true, { silent: true });
      const error = yield* Effect.flip(evaluate(fake, ["a", "b"], null));
      expect(error._tag === "CommandFailed" && error.stderr).toContain(
        "2 attributes went unreported",
      );
    }),
  );

  it.live("fails when the flake itself doesn't load", () =>
    Effect.gen(function* () {
      const fake = nix(() => true, { broken: true });
      const error = yield* Effect.flip(evaluate(fake, ["a", "b"], null));
      expect(error._tag === "CommandFailed" && error.stderr).toContain(
        "cannot fetch input 'nixpkgs'",
      );
      expect(fake.evaluated).toHaveLength(1);
    }),
  );

  it("reads the budget from the job's cgroup and its ancestors", () => {
    const root = mkdtempSync(join(tmpdir(), "calder-cgroup-"));
    const unit = join(root, "calder.slice", "calder-jobs.slice", "calder-job-pr@1.service");
    mkdirSync(unit, { recursive: true });
    writeFileSync(join(root, "calder.slice", "calder-jobs.slice", "memory.high"), String(8 * GiB));
    writeFileSync(join(root, "calder.slice", "calder-jobs.slice", "memory.max"), "max\n");
    writeFileSync(join(unit, "memory.high"), String(3.5 * GiB));
    writeFileSync(join(unit, "memory.max"), String(4 * GiB));
    const self = join(root, "self");
    // "" names no budget: left out, the job's own CALDER_JOB_MEMORY would, where the test runs in a job.
    writeFileSync(self, "0::/calder.slice/calder-jobs.slice/calder-job-pr@1.service\n");
    const { budget } = jobMemory(root, self, "");
    // 80% of 3.5 GiB, less what this process holds.
    expect(budget).toBeLessThan(0.8 * 3.5 * GiB);
    expect(budget).toBeGreaterThan(0.8 * (3.5 * GiB - process.memoryUsage().rss - GiB / 4));

    // What the slice has room for: 80% of its 8 GiB less what its other units use. Its own total also
    // holds slab that finished jobs left behind and this job's own charge, which don't count.
    const slice = join(root, "calder.slice", "calder-jobs.slice");
    writeFileSync(join(slice, "memory.current"), String(7.5 * GiB));
    writeFileSync(join(unit, "memory.current"), String(5 * GiB));
    expect(jobMemory(root, self, "").room?.()).toBe(Math.floor(0.8 * 8 * GiB));
    mkdirSync(join(slice, "calder-job-trusted@2.service"));
    writeFileSync(join(slice, "calder-job-trusted@2.service", "memory.current"), String(2 * GiB));
    expect(jobMemory(root, self, "").room?.()).toBe(Math.floor(0.8 * 6 * GiB));

    writeFileSync(self, "0::/\n");
    expect(jobMemory(root, self, "").budget).toBeNull();
    expect(jobMemory(root, join(root, "missing"), "").budget).toBeNull();
    // An uncapped unit names what its evaluator may grow to.
    const named = jobMemory(root, self, String(7 * GiB)).budget!;
    expect(named).toBeLessThan(0.8 * 7 * GiB);
    expect(named).toBeGreaterThan(0.8 * (7 * GiB - process.memoryUsage().rss - GiB / 4));

    // What an agent gives an evaluation runs as many evaluators as it was given room for.
    // A worker holds less than this test's runner may.
    const usage = vi
      .spyOn(process, "memoryUsage")
      .mockReturnValue({ ...process.memoryUsage(), rss: GiB / 4 });

    for (const count of [1, 2, 3, 4]) {
      const given = jobMemory(root, self, String(count * Evaluators.memory));
      expect(shardPlan(86, given, 24).count).toBe(count);
    }

    usage.mockRestore();
  });
});
