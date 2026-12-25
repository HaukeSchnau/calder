// Run by agent-units.test.ts under Bun, whose sockets the agent's unit mode uses and vitest's Node lacks:
// runs jobs through Agent.runInUnit, with fake-host.ts first on PATH as systemctl and as a host's sandbox
// command, and prints what happened.
import { BunServices } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Agent from "#/Agent.ts";
import * as Roots from "#/Roots.ts";

const root = mkdtempSync(join(tmpdir(), "calder-units-"));
const units = join(root, "jobs");
const out = join(root, "out");

mkdirSync(units);

mkdirSync(out);

process.env.FAKE_UNITS = units;

process.env.FAKE_OUT = out;

const bin = join(root, "bin");

mkdirSync(bin);

for (const command of ["systemctl", "sandbox"]) {
  writeFileSync(
    join(bin, command),
    `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "fake-host.ts")} "$@"\n`,
  );
  chmodSync(join(bin, command), 0o755);
}

// The store push an evaluation's agent runs, which roots what it pushes first (fake-nix.ts).
writeFileSync(
  join(bin, "nix"),
  `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "fake-nix.ts")} "$@"\n`,
);

const registry = join(root, "registry");

mkdirSync(registry);

process.env.FAKE_REGISTRY = registry;

chmodSync(join(bin, "nix"), 0o755);

process.env.PATH = `${bin}:${process.env.PATH}`;

// The controller's side: what a worker's requests and messages reach.
const controller = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request, server) {
    const url = new URL(request.url);

    if (url.pathname === "/worker" && server.upgrade(request, { data: undefined }))
      return undefined;
    const body = request.method === "POST" ? await request.text() : "";

    return new Response(
      `${request.method} ${url.pathname}${url.search} ${request.headers.get("authorization") ?? ""} ${body}`.trim(),
    );
  },
  websocket: {
    message(ws, message) {
      ws.send(`controller got ${message}`);
    },
  },
});

process.env.FAKE_PORT = String(controller.port);

const options = {
  units,
  url: `http://127.0.0.1:${controller.port}`,
  group: () => process.getgid!(),
};

const result = await Effect.runPromise(
  Effect.gen(function* () {
    const code = yield* Effect.scoped(
      Agent.runInUnit(options, {
        _tag: "Start",
        job: "0a1b",
        token: "secret",
        pool: "pr",
        project: "app",
        // localhost resolves to ::1 first, where the controller's stand-in doesn't listen.
        egress: { allow: ["registry.npmjs.org"], allowPrivate: [`localhost:${controller.port}`] },
      }),
    );

    const kept = existsSync(join(units, "0a1b"));

    // An evaluation's worker asks the agent to push its derivations, which the agent's own store key does.
    const evaluationCode = yield* Effect.scoped(
      Agent.runInUnit(
        {
          ...options,
          push: (drvs, signal, roots) =>
            Effect.runPromise(
              Agent.push("ssh-ng://nix-ssh@controller", drvs, roots).pipe(
                Effect.provideService(Roots.Registered, registry),
                Effect.provide(BunServices.layer),
              ),
              { signal },
            ).catch(() => ({ ok: false, message: "ended" })),
        },
        {
          _tag: "Start",
          job: "e0e0",
          token: "t",
          pool: "pr",
          egress: { allow: [], allowPrivate: [] },
          evaluation: true,
        },
      ),
    );

    // A build's worker asks the agent to publish the outputs of the derivation its job builds.
    const buildCode = yield* Effect.scoped(
      Agent.runInUnit(
        {
          ...options,
          publish: (drv) => Promise.resolve({ ok: true, message: `published ${drv}'s outputs` }),
        },
        {
          _tag: "Start",
          job: "b0b0",
          token: "t",
          pool: "pr",
          egress: { allow: [], allowPrivate: [] },
          build: "/nix/store/00000000000000000000000000000000-app.drv",
        },
      ),
    );

    // A publish that still runs when its job ends ends with it.
    let publishEnded = false;

    yield* Effect.scoped(
      Agent.runInUnit(
        {
          ...options,
          // Its command takes a while to exit once the job ended.
          publish: (_drv, signal) =>
            new Promise((resolve) => {
              writeFileSync(join(out, "publishing"), "");
              signal.addEventListener("abort", () =>
                setTimeout(() => {
                  publishEnded = true;
                  resolve({ ok: false, message: "ended" });
                }, 200),
              );
            }),
        },
        {
          _tag: "Start",
          job: "b1b1",
          token: "t",
          pool: "pr",
          egress: { allow: [], allowPrivate: [] },
          build: "/nix/store/00000000000000000000000000000000-app.drv",
        },
      ),
    );
    // The job ends only once its publish did.
    const publishEndedWithJob = publishEnded;

    const pushedWith = readFileSync(join(out, "nix"), "utf8").trim();
    // The slow push ended with the job.
    const slow = Number(readFileSync(join(out, "nix-slow.pid"), "utf8"));
    let slowAlive = true;

    for (let waited = 0; slowAlive && waited < 5000; waited += 50) {
      try {
        process.kill(slow, 0);
        yield* Effect.sleep("50 millis");
      } catch {
        slowAlive = false;
      }
    }

    // An agent that admits by its host's memory runs it in the pool's uncapped unit.
    const stopping = yield* Effect.forkChild(
      Effect.scoped(
        Agent.runInUnit(
          { ...options, uncapped: true },
          { _tag: "Start", job: "5709", token: "t", pool: "trusted" },
        ),
      ),
    );

    while (!existsSync(join(out, "5709.json"))) yield* Effect.sleep("20 millis");
    yield* Fiber.interrupt(stopping);

    const unitCalls = readFileSync(join(out, "calls"), "utf8")
      .trim()
      .split("\n")
      .filter((call) => !/@(e0e0|b0b0|b1b1)\./.test(call));

    rmSync(join(out, "calls"));

    // A host's sandbox gets the job directory's canonical path, which a profile can match, behind a link.
    const linked = join(root, "linked");
    symlinkSync(units, linked);
    // The first stops fail: a pool's next job waits until one succeeded.
    writeFileSync(join(out, "fail"), "stop pr\nstop pr 5a1d");

    const inSandbox = {
      ...options,
      units: linked,
      sandbox: yield* Agent.startSandbox(join(bin, "sandbox"), ["calder", "main.ts"]),
    };

    const sandboxCode = yield* Effect.scoped(
      Agent.runInUnit(inSandbox, {
        _tag: "Start",
        job: "5a1d",
        token: "sandboxed",
        pool: "pr",
        egress: { allow: [], allowPrivate: [] },
      }),
    );

    // A second job of the pool waits until the first one is gone.
    const first = yield* Effect.forkChild(
      Effect.scoped(
        Agent.runInUnit(inSandbox, { _tag: "Start", job: "0b0b", token: "t", pool: "pr" }),
      ),
    );

    while (!existsSync(join(out, "0b0b.json"))) yield* Effect.sleep("20 millis");

    const second = yield* Effect.forkChild(
      Effect.scoped(
        Agent.runInUnit(inSandbox, { _tag: "Start", job: "0c0c", token: "t", pool: "pr" }),
      ),
    );

    yield* Effect.sleep("300 millis");
    const whileFirstRan = readFileSync(join(out, "calls"), "utf8").trim().split("\n");
    writeFileSync(join(out, "go"), "");
    yield* Fiber.join(first);
    yield* Fiber.join(second);

    // A cancelled job's worker gets SIGTERM and time to stop before the host's stop kills what is left.
    const cancelled = yield* Effect.forkChild(
      Effect.scoped(
        Agent.runInUnit(inSandbox, { _tag: "Start", job: "0d0d", token: "t", pool: "pr" }),
      ),
    );

    while (!existsSync(join(out, "0d0d.json"))) yield* Effect.sleep("20 millis");
    yield* Fiber.interrupt(cancelled);

    return {
      code,
      evaluation: {
        code: evaluationCode,
        found: JSON.parse(readFileSync(join(out, "e0e0.json"), "utf8")),
        pushedWith,
        slowAlive,
      },
      build: {
        code: buildCode,
        found: JSON.parse(readFileSync(join(out, "b0b0.json"), "utf8")),
        publishEnded: publishEndedWithJob,
      },
      kept,
      keptStopped: existsSync(join(units, "5709")),
      pr: JSON.parse(readFileSync(join(out, "0a1b.json"), "utf8")),
      trusted: JSON.parse(readFileSync(join(out, "5709.json"), "utf8")),
      calls: unitCalls,
      sandbox: {
        code: sandboxCode,
        kept: existsSync(join(units, "5a1d")),
        stoppedAfterWorker: readFileSync(join(out, "0d0d.stop"), "utf8") === "true",
        found: JSON.parse(readFileSync(join(out, "5a1d.json"), "utf8")),
        whileFirstRan: whileFirstRan.map((call) => call.replace(realpathSync(units), "<units>")),
        calls: readFileSync(join(out, "calls"), "utf8")
          .trim()
          .split("\n")
          .map((call) => call.replace(realpathSync(units), "<units>")),
      },
    };
  }).pipe(Effect.provide(BunServices.layer)),
);

console.log(JSON.stringify(result));

await controller.stop(true);

rmSync(root, { recursive: true, force: true });

process.exit(0);
