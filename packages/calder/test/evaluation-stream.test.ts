import { describe, expect, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vite-plus/test";
import type { EvaluatedBuilds, Job as JobSpec, JobResult } from "#/Protocol.ts";
import * as Roots from "#/Roots.ts";
import { Job } from "#/worker/Client.ts";
import * as Steps from "#/worker/Steps.ts";
import { askedAttrs, reportTag } from "./expression.ts";

const attrs = ["a", "b", "c"].map((name) => `checks.x86_64-linux.${name}`);
const drvOf = (attr: string) => `/nix/store/${"0".repeat(32)}-${attr.split(".").at(-1)}.drv`;
const commandNotFound = 127;

const what = {
  builds: attrs.map((attr) => ({ name: attr.split(".").at(-1)!, attr })),
  planned: [],
};

/**
 * An agent's Nix whose `nix eval` reports each attribute `apart` after the one before, noting in `seen`
 * when it reports each and when it ends, and each push with what it sent. `fails` pushes fail first,
 * `closure` is each derivation's, and Nix never roots the derivation `unrooted`.
 */
const nix = (
  apart: Duration.Input,
  {
    fails = 0,
    closure = (drv) => [drv],
    unrooted,
  }: {
    readonly fails?: number;
    readonly closure?: (drv: string) => ReadonlyArray<string>;
    readonly unrooted?: string;
  } = {},
) => {
  const seen: Array<string> = [];
  const copied: Array<ReadonlyArray<string>> = [];
  const registry = mkdtempSync(join(tmpdir(), "calder-evaluation-stream-registry-"));
  const line = (text: string) => new TextEncoder().encode(`${text}\n`);
  let pid = 1;
  let failing = fails;

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const argv = ChildProcess.isStandardCommand(command)
        ? [command.command, ...command.args]
        : [];

      const drvs = argv.filter((a) => a.endsWith(".drv"));
      let stderr: Stream.Stream<Uint8Array> = Stream.empty;
      // No strace: the evaluation records nothing.
      let exit = argv[0] === "strace" ? commandNotFound : 0;

      if (argv.includes("eval")) {
        const tag = reportTag(argv.at(-1)!);

        stderr = Stream.concat(
          Stream.make(line(`trace: calder-flake-${tag}`)),
          Stream.fromIterable(askedAttrs(argv.at(-1)!).entries()).pipe(
            Stream.mapEffect(([i, attr]) =>
              Effect.sleep(apart).pipe(
                Effect.andThen(Effect.sync(() => seen.push(`nix reported ${attr}`))),
                Effect.as(
                  line(
                    `trace: calder-derivation-${tag} ${JSON.stringify([i, { drv: drvOf(attr), out: drvOf(attr).replace(/\.drv$/, ""), system: "x86_64-linux" }])}`,
                  ),
                ),
              ),
            ),
          ),
        ).pipe(Stream.ensuring(Effect.sync(() => seen.push("nix eval ended"))));
      }

      // A root for each derivation, as `nix build --out-link` of a bare derivation makes and registers.
      if (argv.includes("build") && unrooted !== undefined && drvs.includes(unrooted)) exit = 1;
      else if (argv.includes("build")) {
        const link = argv[argv.indexOf("--out-link") + 1]!;

        drvs.forEach((drv, i) => {
          const final = i === 0 ? link : `${link}-${i}`;
          symlinkSync(drv, final);
          symlinkSync(final, join(registry, Roots.registration(final)));
        });
      }

      const references = argv.includes("--recursive")
        ? JSON.stringify(
            Object.fromEntries(
              drvs
                .flatMap(closure)
                .map((path) => [path, { references: drvs.includes(path) ? closure(path) : [] }]),
            ),
          )
        : "";

      if (argv.includes("copy")) {
        copied.push(drvs);
        seen.push(`pushed ${drvs.join(" ")}`);

        if (failing > 0) {
          failing--;
          exit = 1;
        }
      }

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(++pid),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exit)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(references)),
        stderr,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  return { seen, copied, spawner, registry };
};

/** A controller that holds a root of every derivation a report names. */
const holdsAll = (builds: EvaluatedBuilds) =>
  Effect.succeed(Object.values(builds.derivations).map((d) => d.drv));

/**
 * An agent's evaluation of `what`, whose controller answers `evaluated` with `answer`, and which pushes
 * through the agent (ControllerProxy `serve`) when `bridged`. `roots` is where it roots its derivations.
 */
const onAgent = (
  fake: ReturnType<typeof nix>,
  answer: (builds: EvaluatedBuilds) => Effect.Effect<ReadonlyArray<string>>,
  { bridged = false }: { readonly bridged?: boolean } = {},
) => {
  const workspaces = mkdtempSync(join(tmpdir(), "calder-evaluation-stream-"));
  const logged: Array<string> = [];

  const job = {
    _tag: "Step",
    run: {
      id: "fleet-1",
      project: "fleet",
      trust: "pr",
      flake: `git+file://${workspaces}?rev=1`,
      mirror: workspaces,
      mirrors: {},
      system: "x86_64-linux",
    },
    step: "a",
  } as unknown as Extract<JobSpec, { _tag: "Step" }>;

  const self = {
    id: "job-1",
    token: "token",
    remote: {
      url: "http://controller",
      workspaces,
      ...(bridged ? { bridged: true } : { store: "ssh-ng://controller" }),
    },
    client: {
      evaluated: ({ derivations, uses }: EvaluatedBuilds) => answer({ derivations, uses }),
    },
    emit: () => Effect.void,
    log: (_stream: string, text: string) => Effect.sync(() => void logged.push(text)),
    redact: (t: string) => t,
  } as unknown as Job["Service"];

  const evaluate = Steps.evaluate(job, what).pipe(
    Effect.provideService(Job, self),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
    Effect.provideService(Roots.Registered, fake.registry),
  );

  return { evaluate, logged, roots: join(workspaces, ".derivations", "job-1") };
};

/** Every derivation the pushes sent, as often as they sent it. */
const sent = (copied: ReadonlyArray<ReadonlyArray<string>>) => copied.flat().toSorted();

describe("an agent's evaluation of a run's builds", () => {
  it.live(
    "reports each build's derivation as Nix gets it, pushed first, and pushes none twice",
    () =>
      Effect.gen(function* () {
        const fake = nix("1 second");
        const reported: Array<EvaluatedBuilds> = [];

        const { evaluate } = onAgent(fake, (builds) =>
          Effect.sync(() => {
            reported.push(builds);
            fake.seen.push(`reported ${Object.keys(builds.derivations).join(" ")}`);
          }).pipe(Effect.andThen(holdsAll(builds))),
        );

        const result: JobResult = yield* evaluate;

        expect(result._tag).toBe("Evaluated");
        const at = (text: string) => fake.seen.indexOf(text);
        // a goes to the controller before Nix got c.
        expect(at("reported a")).toBeGreaterThan(-1);
        expect(at("reported a")).toBeLessThan(at(`nix reported ${attrs[2]}`));
        expect(at(`pushed ${drvOf(attrs[0]!)}`)).toBeLessThan(at("reported a"));
        expect(reported.flatMap((r) => Object.keys(r.derivations)).toSorted()).toEqual([
          "a",
          "b",
          "c",
        ]);
        expect(sent(fake.copied)).toEqual(attrs.map(drvOf).toSorted());
      }),
    15_000,
  );

  it.live(
    "pushes the rest at the end for a controller older than the call, and its result names every build",
    () =>
      Effect.gen(function* () {
        const fake = nix("100 millis");

        const { evaluate, logged } = onAgent(fake, () =>
          Effect.die("Unknown request tag: evaluated"),
        );

        const result: JobResult = yield* evaluate;

        expect(result).toMatchObject({
          _tag: "Evaluated",
          derivations: Object.fromEntries(what.builds.map((b) => [b.name, { drv: drvOf(b.attr) }])),
        });
        expect(logged.some((l) => l.includes("Unknown request tag: evaluated"))).toBe(true);
        // What it pushed before the controller refused the report goes again, so the controller roots it.
        expect(fake.copied.at(-1)?.toSorted()).toEqual(attrs.map(drvOf).toSorted());
      }),
  );

  it.live("pushes again at the end what a failed push as it went didn't get there", () =>
    Effect.gen(function* () {
      const fake = nix("100 millis", { fails: 1 });
      const reported: Array<string> = [];

      const { evaluate } = onAgent(fake, (builds) =>
        Effect.sync(() => void reported.push(...Object.keys(builds.derivations))).pipe(
          Effect.andThen(holdsAll(builds)),
        ),
      );

      const result: JobResult = yield* evaluate;

      expect(result._tag).toBe("Evaluated");
      // Nothing it couldn't push reached the controller, and the end pushed all of it.
      expect(reported).toEqual([]);
      expect(fake.copied.at(-1)?.toSorted()).toEqual(attrs.map(drvOf).toSorted());
    }),
  );

  it.live("pushes again at the end what the controller took no root of", () =>
    Effect.gen(function* () {
      const fake = nix("300 millis");
      const [a] = attrs.map(drvOf);

      // The controller's root of b and c failed: their builds wait for the result, whose push sends them.
      const { evaluate } = onAgent(fake, (builds) =>
        Effect.map(holdsAll(builds), (held) => held.filter((d) => d === a)),
      );

      const result: JobResult = yield* evaluate;

      expect(result._tag).toBe("Evaluated");
      expect(fake.copied.at(-1)?.toSorted()).toEqual(attrs.slice(1).map(drvOf).toSorted());
    }),
  );

  it.live("names the derivation of each build a reported build uses, as it knows it", () =>
    Effect.gen(function* () {
      // c's closure holds a's derivation: c uses a.
      const fake = nix("100 millis", {
        closure: (drv) => (drv === drvOf(attrs[2]!) ? [drv, drvOf(attrs[0]!)] : [drv]),
      });

      const reported: Array<EvaluatedBuilds> = [];

      const { evaluate } = onAgent(fake, (builds) =>
        Effect.sync(() => void reported.push(builds)).pipe(Effect.andThen(holdsAll(builds))),
      );

      yield* evaluate;

      const withC = reported.find((r) => "c" in r.derivations)!;
      expect(withC.uses).toEqual({ c: ["a"] });
      // So the controller can tell whether the a it keeps is the one c uses.
      expect(withC.derivations.a?.drv).toBe(drvOf(attrs[0]!));
    }),
  );

  it.live.each([
    { agent: "an agent older than its pushes' own roots", says: 404, evaluates: false },
    { agent: "an agent whose pushes hold their own roots", says: 200, evaluates: true },
  ])("evaluates through $agent: $evaluates", ({ says, evaluates }) => {
    const fake = nix("300 millis");
    const reported: Array<string> = [];

    const { evaluate } = onAgent(
      fake,
      (builds) =>
        Effect.sync(() => void reported.push(...Object.keys(builds.derivations))).pipe(
          Effect.andThen(holdsAll(builds)),
        ),
      { bridged: true },
    );

    // The agent says whether its pushes hold roots of what they copy, and copies at once.
    const agent = (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST")
        return Promise.resolve(Response.json({ ok: true }, { status: says }));
      const { drvs } = JSON.parse(String(init.body)) as { readonly drvs: ReadonlyArray<string> };
      fake.copied.push(drvs);
      fake.seen.push("pushed");

      return Promise.resolve(Response.json({ ok: true, message: "copied" }));
    };

    return Effect.gen(function* () {
      vi.stubGlobal("fetch", agent);
      const result: JobResult = yield* evaluate;

      // An older agent's copy would outlive this worker's roots, so it gets none, and the controller
      // evaluates the builds.
      expect(result._tag).toBe(evaluates ? "Evaluated" : "Died");
      expect(fake.seen.indexOf("pushed") < fake.seen.indexOf("nix eval ended")).toBe(evaluates);
      expect(reported.length > 0).toBe(evaluates);
      expect(sent(fake.copied)).toEqual(evaluates ? attrs.map(drvOf).toSorted() : []);
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())));
  });
});
