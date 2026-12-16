import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as NodeCrypto from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type * as Os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job as JobSpec, JobResult, RunInfo } from "#/Protocol.ts";
import * as Roots from "#/Roots.ts";
import { Job } from "#/worker/Client.ts";
import * as Footprint from "#/worker/Footprint.ts";
import * as Resolve from "#/worker/Resolve.ts";
import * as Steps from "#/worker/Steps.ts";
import { askedAttrs, reportTag } from "./expression.ts";

/** While on, every UUID starts alike, as two random ones may. */
const alike = vi.hoisted(() => ({ on: false }));

vi.mock("node:crypto", async (original) => {
  const crypto = await original<typeof NodeCrypto>();

  return {
    ...crypto,
    randomUUID: () => {
      const uuid = crypto.randomUUID();

      return alike.on ? `abcdef01${uuid.slice(8)}` : uuid;
    },
  };
});

// The fake models a collection between two sequential evaluations of the same attributes.
vi.mock("node:os", async (original) => ({
  ...(await original<typeof Os>()),
  availableParallelism: () => 1,
}));

const attrs = Array.from({ length: 5 }, (_, i) => `checks.x86_64-linux.host-${i}`);
const drvOf = (attr: string) => `/nix/store/${"0".repeat(32)}-${attr.split(".").at(-1)}.drv`;
const id = "3fb1f0e4dd021a23";
const commandNotFound = 127;
const linuxPidMaxLimit = 2 ** 22;
const GiB = 2 ** 30;

const job = (dir: string) =>
  ({
    _tag: "Step",
    run: {
      id: "fleet-1",
      project: "fleet",
      trust: "pr",
      flake: `git+file://${dir}?rev=1`,
      mirror: dir,
      mirrors: {},
      system: "x86_64-linux",
    },
    step: "host-0",
  }) as unknown as Extract<JobSpec, { _tag: "Step" }>;

const what = {
  builds: attrs.map((attr) => ({ name: attr.split(".").at(-1)!, attr })),
  planned: [],
};

const rooted = (dir: string, counts: (link: string) => boolean = () => true) =>
  existsSync(dir)
    ? readdirSync(dir)
        .map((name) => join(dir, name))
        .filter(counts)
        .map((link) => readlinkSync(link))
    : [];

/**
 * What happened to a derivation while one evaluation ran: a collection took it (`collected`), took it
 * after the recorder read its closure (`late`), its first root failed though Nix held it (`unrooted`), its
 * first root left the temporary link Nix couldn't rename into place (`unrenamed`), or a link Nix couldn't
 * register as a root (`unregistered`).
 */
type Fate = "kept" | "collected" | "late" | "unrooted" | "unrenamed" | "unregistered";

const source = `/nix/store/${"1".repeat(32)}-source`;
const nonce = "5eed";

/** Records what the evaluator reads, as on an agent with strace: flake.nix, before each attribute's marker. */
const recorder = {
  source,
  url: `path:${source}?rev=1`,
  revision: "1",
  at: Footprint.tree([{ path: "flake.nix", oid: "f", mode: "100644" }]),
  marks: [],
  pinned: new Set<string>(),
  context: "nix",
  nonce,
  narHash: "sha256-source=",
  read: () => Effect.succeed(new Map([["flake.nix", "{ }"]])),
};

const nix = (
  roots: string,
  options: {
    readonly push?: number;
    /** Each derivation's fate in each evaluation, the first evaluation's first; `kept` after those. */
    readonly fates?: Readonly<Record<string, ReadonlyArray<Fate>>>;
    /** What the binary cache holds, which Nix fetches back unless told not to substitute. */
    readonly cache?: ReadonlyArray<string>;
    /** The drvPath an evaluation reports for an attribute, the first evaluation's `pass` 0. */
    readonly report?: (attr: string, pass: number) => string;
    /** `nix-store --check-validity` fails, as when the daemon errs. */
    readonly checkFails?: boolean;
    /** A collection runs before this `nix build`, the first's 1, and takes what no registered root holds. */
    readonly collectsBefore?: number;
  } = {},
) => {
  const commands: Array<ReadonlyArray<string>> = [];
  const asked: Array<ReadonlyArray<string>> = [];
  const evaluators: Array<number> = [];
  /** What each push sent, and the roots held as it did. */
  const atPush: Array<{ copied: ReadonlyArray<string>; rooted: ReadonlyArray<string> }> = [];
  /** The links Nix registered as roots, each also as Nix's registry holds it. */
  const registered = new Set<string>();
  const registry = mkdtempSync(join(tmpdir(), "calder-derivation-roots-registry-"));
  /** What a collection would keep: the derivations registered links hold. */
  const kept = () => rooted(roots, (link) => registered.has(link));
  const seen = new Set<string>();
  const gone = new Set<string>();
  let builds = 0;
  const line = (text: string) => new TextEncoder().encode(`${text}\n`);
  const scratch = mkdtempSync(join(tmpdir(), "calder-derivation-roots-closure-"));
  const closure = join(scratch, `${"2".repeat(32)}-closure.drv`);
  writeFileSync(
    closure,
    'Derive([("out","/nix/store/x","","")],[],[],"x86_64-linux","/bin/sh",[],[])',
  );
  const fate = (drv: string) => options.fates?.[drv]?.[Math.max(0, asked.length - 1)] ?? "kept";
  const failedOnce = new Set<string>();
  const report = options.report ?? drvOf;

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const argv = ChildProcess.isStandardCommand(command)
        ? [command.command, ...command.args]
        : [];

      commands.push(argv);
      const pid = linuxPidMaxLimit + commands.length;
      let stderr: Array<Uint8Array> = [];
      let stdout = "";
      let exit = argv[0] === "strace" && !argv.includes("eval") ? commandNotFound : 0;

      if (argv.includes("eval") && askedAttrs(argv.at(-1)!).length > 0) {
        const tag = reportTag(argv.at(-1)!);
        const these = askedAttrs(argv.at(-1)!);
        const pass = asked.length;
        asked.push(these);
        evaluators.push(pid);

        if (argv[0] === "strace")
          writeFileSync(
            argv[argv.indexOf("-o") + 1]!,
            these
              .flatMap((_, i) => [
                `1 openat(AT_FDCWD, "${source}/flake.nix", O_RDONLY|O_CLOEXEC) = 7`,
                `1 newfstatat(AT_FDCWD, "${source}/.calder-derivation-${nonce}-${i}", 0x7ffc, AT_SYMLINK_NOFOLLOW) = -1 ENOENT (No such file or directory)`,
              ])
              .join("\n"),
          );

        stderr = [
          line(`trace: calder-flake-${tag}`),
          ...these.map((attr, i) =>
            line(
              `trace: calder-derivation-${tag} ${JSON.stringify([i, { drv: report(attr, pass), out: report(attr, pass).replace(/\.drv$/, ""), system: "x86_64-linux" }])}`,
            ),
          ),
        ];
      }

      const drvs = argv.filter((a) => a.endsWith(".drv"));
      const substitutes = !argv.join(" ").includes("--option substitute false");

      const failsOnce = (drv: string, which: Fate) => {
        if (fate(drv) !== which || failedOnce.has(drv)) return false;
        failedOnce.add(drv);

        return true;
      };

      const unrootable = (drv: string) =>
        gone.has(drv) ||
        failsOnce(drv, "unrooted") ||
        ((fate(drv) === "collected" || fate(drv) === "late") &&
          !(substitutes && options.cache?.includes(drv)));

      if (argv.includes("build")) {
        drvs.forEach((drv) => seen.add(drv));
        builds += 1;

        if (builds === options.collectsBefore) {
          const keeps = kept();
          seen.forEach((drv) => keeps.includes(drv) || gone.add(drv));
        }
      }

      if (argv.includes("build") && drvs.some(unrootable)) exit = 1;
      else if (argv.includes("build")) {
        const link = argv[argv.indexOf("--out-link") + 1]!;

        // As Nix does, link by link: made at a temporary name, renamed into place, then registered.
        for (const [i, drv] of drvs.entries()) {
          const final = i === 0 ? link : `${link}-${i}`;
          const temporary = `${final}.tmp-${pid}-${i}`;
          symlinkSync(drv, temporary);

          if (failsOnce(drv, "unrenamed")) {
            exit = 1;
            break;
          }

          renameSync(temporary, final);

          if (failsOnce(drv, "unregistered")) {
            exit = 1;
            break;
          }

          registered.add(final);
          rmSync(join(registry, Roots.registration(final)), { force: true });
          symlinkSync(final, join(registry, Roots.registration(final)));
        }
      }

      if (argv.includes("--requisites")) {
        if (drvs.some((drv) => fate(drv) === "collected")) exit = 1;
        else stdout = closure;
      }

      if (argv.includes("--print-invalid")) {
        if (options.checkFails) exit = 1;
        else
          stdout = drvs
            .filter((drv) => fate(drv) === "collected" || fate(drv) === "late")
            .join("\n");
      }

      if (argv.includes("copy")) {
        atPush.push({ copied: drvs, rooted: kept() });
        exit = options.push ?? 0;
      }

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(pid),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exit)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.fromIterable(stderr),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  /** Each evaluator holds a GiB more than the one before it. */
  const memory: Resolve.Memory = {
    budget: null,
    resident: (pid) => (evaluators.indexOf(pid) + 1) * GiB,
    every: "1 second",
  };

  const ran = () => commands.map((argv) => argv.slice(0, 2).join(" "));

  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(Roots.Registered, registry),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  return { commands, ran, asked, atPush, kept, provide, memory };
};

const self = (remote: Job["Service"]["remote"]) =>
  ({
    id,
    token: "token",
    remote,
    // The controller takes each build's derivation as it comes.
    client: { evaluated: () => Effect.void },
    emit: () => Effect.void,
    log: () => Effect.void,
    redact: (t: string) => t,
  }) as unknown as Job["Service"];

/** The derivations the pushes sent, and those of them that had no root as one sent them. */
const sent = (atPush: ReturnType<typeof nix>["atPush"]) => ({
  drvs: [...new Set(atPush.flatMap((p) => p.copied))].toSorted(),
  unrooted: atPush.flatMap((p) => p.copied.filter((drv) => !p.rooted.includes(drv))),
});

const everyRooted = { drvs: attrs.map(drvOf).toSorted(), unrooted: [] };

const onAgent = (options: Parameters<typeof nix>[1] = {}) => {
  const workspaces = mkdtempSync(join(tmpdir(), "calder-derivation-roots-"));
  const roots = join(workspaces, ".derivations", id);
  const fake = nix(roots, options);
  const remote = { url: "http://controller", workspaces, store: "ssh-ng://controller" };

  const evaluate = Steps.evaluate(job(workspaces), what).pipe(
    Effect.provideService(Job, self(remote)),
    fake.provide,
  );

  return { ...fake, roots, evaluate };
};

/** `Resolve.derivations` as an agent's evaluation runs it, recording what it reads. */
const recordedOnAgent = (options: Parameters<typeof nix>[1] = {}) => {
  const roots = join(mkdtempSync(join(tmpdir(), "calder-derivation-roots-")), id);
  const fake = nix(roots, options);

  const derivations = Resolve.derivations(
    { flake: "git+file:///mirror" } as RunInfo,
    attrs,
    null,
    undefined,
    fake.memory,
    { recorder },
  ).pipe(Effect.provideService(Resolve.DerivationRoots, roots), fake.provide);

  return { ...fake, roots, derivations };
};

describe("an agent's evaluation", () => {
  it.live(
    "roots every derivation it reports until its push to the controller's store has ended",
    () =>
      Effect.gen(function* () {
        const { ran, atPush, roots, evaluate } = onAgent();

        const first: JobResult = yield* evaluate;
        expect(first._tag).toBe("Evaluated");
        expect(ran().filter((c) => c === "nix eval")).toHaveLength(1);
        expect(sent(atPush)).toEqual(everyRooted);
        expect(existsSync(roots)).toBe(false);

        atPush.length = 0;
        yield* evaluate;
        expect(ran().filter((c) => c === "nix eval")).toHaveLength(1);
        expect(sent(atPush)).toEqual(everyRooted);
        expect(existsSync(roots)).toBe(false);
      }),
  );

  it.live("drops the roots when the push fails for good", () =>
    Effect.gen(function* () {
      const { atPush, roots, evaluate } = onAgent({ push: 1 });

      const result: JobResult = yield* evaluate;

      expect(result._tag).toBe("Died");
      expect(sent(atPush)).toEqual(everyRooted);
      expect(existsSync(roots)).toBe(false);
    }),
  );

  it.live("evaluates again what a collection took before its root, and pushes it rooted", () =>
    Effect.gen(function* () {
      const lost = attrs.slice(3);
      // The binary cache holds them too: the agent evaluates rather than wait on it.
      const fates = Object.fromEntries(lost.map((attr) => [drvOf(attr), ["collected"] as const]));
      const { asked, atPush, roots, evaluate } = onAgent({ fates, cache: lost.map(drvOf) });

      const result: JobResult = yield* evaluate;

      expect(result._tag).toBe("Evaluated");
      expect(asked).toEqual([attrs, lost]);
      expect(sent(atPush)).toEqual(everyRooted);
      expect(existsSync(roots)).toBe(false);
    }),
  );

  it.live(
    "roots again a derivation whose root failed though the store held it, before its push",
    () =>
      Effect.gen(function* () {
        const [unrooted] = attrs.slice(2);
        const { atPush, evaluate } = onAgent({ fates: { [drvOf(unrooted!)]: ["unrooted"] } });

        const result: JobResult = yield* evaluate;

        expect(result._tag).toBe("Evaluated");
        expect(sent(atPush)).toEqual(everyRooted);
      }),
  );

  it.live("roots again a derivation whose link Nix made but couldn't register as a root", () =>
    Effect.gen(function* () {
      const [unregistered] = attrs.slice(1);

      const { atPush, evaluate } = onAgent({
        fates: { [drvOf(unregistered!)]: ["unregistered"] },
      });

      const result: JobResult = yield* evaluate;

      expect(result._tag).toBe("Evaluated");
      expect(sent(atPush)).toEqual(everyRooted);
    }),
  );

  it.live("roots again a derivation whose link Nix couldn't rename into place", () =>
    Effect.gen(function* () {
      const [unrenamed] = attrs.slice(2);
      const { atPush, evaluate } = onAgent({ fates: { [drvOf(unrenamed!)]: ["unrenamed"] } });

      const result: JobResult = yield* evaluate;

      expect(result._tag).toBe("Evaluated");
      expect(sent(atPush)).toEqual(everyRooted);
    }),
  );

  it.live("evaluates again what a collection took when the store can't say what it holds", () =>
    Effect.gen(function* () {
      const lost = attrs.slice(3);
      const fates = Object.fromEntries(lost.map((attr) => [drvOf(attr), ["collected"] as const]));
      const { asked, atPush, evaluate } = onAgent({ fates, checkFails: true });

      const result: JobResult = yield* evaluate;

      expect(result._tag).toBe("Evaluated");
      expect(asked).toEqual([attrs, lost]);
      expect(sent(atPush)).toEqual(everyRooted);
    }),
  );

  // The others went to the controller as they came, rooted, and their builds keep them (Runs `reported`).
  it.live("fails without pushing a derivation a collection takes again after its retry", () =>
    Effect.gen(function* () {
      const [lost] = attrs.slice(4);

      const { atPush, evaluate } = onAgent({
        fates: { [drvOf(lost!)]: ["collected", "collected"] },
      });

      const result: JobResult = yield* evaluate;

      expect(result).toMatchObject({ _tag: "Died" });
      expect(result._tag === "Died" && result.message).toContain(lost);
      expect(sent(atPush).drvs).not.toContain(drvOf(lost!));
      expect(sent(atPush).unrooted).toEqual([]);
    }),
  );

  it.live("never hands Nix a reported derivation that names outputs, which Nix would build", () =>
    Effect.gen(function* () {
      const [caret, bang] = attrs.slice(1, 3);

      const selector: Record<string, string> = {
        [caret!]: `${drvOf(caret!)}^out.drv`,
        [bang!]: `${drvOf(bang!)}!out.drv`,
      };

      const { commands, atPush, evaluate } = onAgent({
        report: (attr) => selector[attr] ?? drvOf(attr),
      });

      const result: JobResult = yield* evaluate;

      expect(
        commands
          .filter((argv) => !argv.includes("eval"))
          .flat()
          .filter((a) => a.includes("^") || a.includes("!")),
      ).toEqual([]);
      expect(result).toMatchObject({
        _tag: "Evaluated",
        derivations: { "host-1": null, "host-2": null },
      });
      expect(sent(atPush)).toEqual({
        drvs: attrs
          .filter((attr) => !(attr in selector))
          .map(drvOf)
          .toSorted(),
        unrooted: [],
      });
    }),
  );

  it.live(
    "keeps the footprint and memory its retry recorded for a derivation a collection took",
    () =>
      Effect.gen(function* () {
        const lost = attrs.slice(3);
        const fates = Object.fromEntries(lost.map((attr) => [drvOf(attr), ["collected"] as const]));
        const { roots, derivations } = recordedOnAgent({ fates });

        const result = yield* derivations;
        const records = result.recorded!;

        expect(records.evaluations.map((e) => [e.attr, e.derivation?.drv]).toSorted()).toEqual(
          attrs.map((attr) => [attr, drvOf(attr)]).toSorted(),
        );
        // Each record names its own evaluator's footprint.
        const footprints = records.footprints.map((f) => f.id);
        expect(new Set(footprints).size).toBe(footprints.length);
        expect(records.evaluations.every((e) => footprints.includes(e.footprint))).toBe(true);
        expect(
          records.footprints.find(
            (f) => f.id === records.evaluations.find((e) => e.attr === lost[0])!.footprint,
          )!.entries,
        ).toEqual([["flake.nix", "read"]]);
        // The retry's evaluator held the most.
        expect(result.peak).toBe(2 * GiB);
        expect(rooted(roots).toSorted()).toEqual(attrs.map(drvOf).toSorted());
      }),
  );

  it.live("drops the record of a derivation its retry evaluated to something else", () =>
    Effect.gen(function* () {
      const [moved] = attrs.slice(3);
      const elsewhere = `/nix/store/${"3".repeat(32)}-host-3.drv`;

      const { derivations } = recordedOnAgent({
        fates: { [drvOf(moved!)]: ["late"] },
        report: (attr, pass) => (attr === moved && pass > 0 ? elsewhere : drvOf(attr)),
      });

      const result = yield* derivations;

      expect(result.derivations.get(moved!)?.drv).toBe(elsewhere);

      for (const e of result.recorded!.evaluations)
        expect([e.attr, e.derivation?.drv]).toEqual([e.attr, result.derivations.get(e.attr)?.drv]);
    }),
  );
});

describe("the controller's derivation roots", () => {
  it.live("fetch a derivation a collection took back from the binary cache", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "calder-derivation-roots-"));
      const [drv] = attrs.map(drvOf);
      const { provide, kept } = nix(dir, { fates: { [drv!]: ["collected"] }, cache: [drv!] });

      yield* provide(Roots.rootDerivations(dir, [drv!]));

      expect(kept()).toEqual([drv]);
    }),
  );
});

describe("derivation roots", () => {
  const drvs = attrs.map(drvOf);
  const roots = () => mkdtempSync(join(tmpdir(), "calder-derivation-roots-"));

  it("are registered under the name Nix gives each link's path", () => {
    // From srv-2's /nix/var/nix/gcroots/auto, which Nix 2.34.8 wrote for the controller's root.
    expect(Roots.registration("/var/lib/calder/derivations/fleet-2677/1ae03125")).toBe(
      "bpg9l3ssawlr4l0zajiq7b16is1lmwvs",
    );
  });

  it.live(
    "keep those a failed batch registered through a collection before each is rooted alone",
    () =>
      Effect.gen(function* () {
        const dir = roots();
        const [first, second] = drvs;

        const { provide, kept } = nix(dir, {
          fates: { [second!]: ["unregistered"] },
          collectsBefore: 2,
        });

        yield* Effect.exit(provide(Roots.rootDerivations(dir, [first!, second!])));

        expect(new Set(kept())).toEqual(new Set([first]));
      }),
  );

  it.live("never take an earlier call's root, though their links' names start alike", () =>
    Effect.gen(function* () {
      const dir = roots();
      const [first, second, absent] = drvs;
      const { provide, kept } = nix(dir, { fates: { [absent!]: ["collected"] } });

      alike.on = true;
      yield* Effect.forEach([first!, second!, absent!], (drv) =>
        Effect.exit(provide(Roots.rootDerivations(dir, [drv]))),
      ).pipe(Effect.ensuring(Effect.sync(() => (alike.on = false))));

      expect(kept().toSorted()).toEqual([first, second].toSorted());
    }),
  );
});
