import { describe, expect, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { existsSync, mkdtempSync, symlinkSync } from "node:fs";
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

      const requisites = argv.includes("--requisites") ? closure(drvs[0]!).join("\n") : "";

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
        stdout: Stream.make(new TextEncoder().encode(requisites)),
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

  it.live(
    "asks the agent to stop its copy when the evaluation dies, and keeps its roots until it has",
    () => {
      const fake = nix("300 millis", { unrooted: drvOf(attrs[1]!) });
      const { evaluate, roots } = onAgent(fake, holdsAll, { bridged: true });
      const copied = Promise.withResolvers<Response>();
      const asked: Array<string> = [];
      let rootedWhenStopped: boolean | undefined;

      // The agent copies a until its job ends, or until the worker asks it to stop, which takes a moment.
      const agent = (url: string) => {
        asked.push(new URL(url).pathname);

        if (!url.endsWith("/push/stop")) return copied.promise;

        return new Promise<Response>((resolve) =>
          setTimeout(() => {
            rootedWhenStopped = existsSync(roots);
            copied.resolve(Response.json({ ok: false, message: "stopped" }, { status: 502 }));
            resolve(Response.json({ ok: true, message: "the push ended" }));
          }, 300),
        );
      };

      return Effect.gen(function* () {
        vi.stubGlobal("fetch", agent);

        // b never gets a root, so the evaluation dies while the agent copies a.
        const result: JobResult = yield* evaluate;

        expect(result).toMatchObject({ _tag: "Died" });
        expect(asked).toEqual(["/push", "/push/stop"]);
        expect(rootedWhenStopped).toBe(true);
        expect(existsSync(roots)).toBe(false);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            copied.resolve(Response.json({ ok: true, message: "copied" }));
            vi.unstubAllGlobals();
          }),
        ),
      );
    },
    15_000,
  );

  it.live.each([
    {
      agent: "an agent older than the stop",
      stop: () => Promise.resolve(new Response("not a worker's route\n", { status: 404 })),
    },
    {
      agent: "a stop whose connection breaks",
      stop: () => {
        const broken = Promise.withResolvers<Response>();
        broken.reject(new TypeError("The socket connection was closed unexpectedly"));

        return broken.promise;
      },
    },
  ])(
    "keeps its roots when the evaluation dies and $agent never says the copy ended",
    ({ stop }) => {
      const fake = nix("300 millis", { unrooted: drvOf(attrs[1]!) });
      const { evaluate, roots, logged } = onAgent(fake, holdsAll, { bridged: true });
      const copy = Promise.withResolvers<Response>();

      // The agent copies a until its job ends, and the push's connection breaks once the worker stopped.
      const agent = (url: string) => {
        if (url.endsWith("/push")) return copy.promise;

        setTimeout(
          () => copy.reject(new TypeError("The socket connection was closed unexpectedly")),
          100,
        );

        return stop();
      };

      return Effect.gen(function* () {
        vi.stubGlobal("fetch", agent);

        // b never gets a root, so the evaluation dies while the agent copies a.
        const result: JobResult = yield* evaluate;

        expect(result).toMatchObject({ _tag: "Died" });
        expect(existsSync(roots)).toBe(true);
        expect(logged.some((l) => l.startsWith("keeps the roots of its derivations"))).toBe(true);
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())));
    },
    15_000,
  );

  it.live(
    "keeps its roots when the evaluation dies and the agent says nothing within 20 s of the stop",
    () => {
      const fake = nix("300 millis", { unrooted: drvOf(attrs[1]!) });
      const { evaluate, roots } = onAgent(fake, holdsAll, { bridged: true });
      const asked: Array<string> = [];

      return Effect.gen(function* () {
        vi.stubGlobal("fetch", (url: string) => {
          asked.push(new URL(url).pathname);

          return new Promise<Response>(() => {});
        });

        const result: JobResult = yield* evaluate;

        expect(result).toMatchObject({ _tag: "Died" });
        expect(asked).toEqual(["/push", "/push/stop"]);
        expect(existsSync(roots)).toBe(true);
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())));
    },
    30_000,
  );

  it.live("keeps its roots when a push's connection breaks while the agent copies", () => {
    const fake = nix("300 millis");
    const { evaluate, roots } = onAgent(fake, holdsAll, { bridged: true });
    let pushes = 0;

    // The first push's connection breaks while the agent copies on, so it refuses the next.
    const agent = () => {
      const answer = Promise.withResolvers<Response>();

      if (pushes++ === 0)
        answer.reject(new TypeError("The socket connection was closed unexpectedly"));
      else
        answer.resolve(
          Response.json(
            { ok: false, message: "a push of this job's runs already" },
            { status: 409 },
          ),
        );

      return answer.promise;
    };

    return Effect.gen(function* () {
      vi.stubGlobal("fetch", agent);
      const result: JobResult = yield* evaluate;

      expect(result).toMatchObject({ _tag: "Died" });
      expect(existsSync(roots)).toBe(true);
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())));
  });
});
