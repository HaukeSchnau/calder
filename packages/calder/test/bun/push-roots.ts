// Run by push-roots.test.ts under Bun, whose sockets ControllerProxy serves with and vitest's Node lacks:
// pushes through a job's socket as its worker would (ControllerProxy `serve`, Agent `push`), with
// fake-nix.ts as `nix`, and prints what happened.
import { BunServices } from "@effect/platform-bun";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Agent from "#/Agent.ts";
import * as ControllerProxy from "#/ControllerProxy.ts";
import * as Roots from "#/Roots.ts";

const root = mkdtempSync(join(tmpdir(), "calder-push-roots-"));
const bin = join(root, "bin");
const registry = join(root, "registry");
const roots = join(root, "job", "pushed");

for (const dir of [bin, registry, join(root, "job")]) mkdirSync(dir);

writeFileSync(
  join(bin, "nix"),
  `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "fake-nix.ts")} "$@"\n`,
);

chmodSync(join(bin, "nix"), 0o755);

process.env.PATH = `${bin}:${process.env.PATH}`;

process.env.FAKE_OUT = root;

process.env.FAKE_REGISTRY = registry;

const drv = (name: string) => `/nix/store/00000000000000000000000000000000-${name}.drv`;

const held = () =>
  Effect.runSync(Roots.held(roots).pipe(Effect.provideService(Roots.Registered, registry)));

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

const scope = Scope.makeUnsafe();
const socket = join(root, "job", "controller.sock");

// The job's socket, as Agent `runInUnit` serves it, with the push's roots in the job's directory.
await Effect.runPromise(
  ControllerProxy.serve(socket, "http://127.0.0.1:1", {
    push: (drvs, signal) =>
      Effect.runPromise(
        Agent.push("ssh-ng://nix-ssh@controller", drvs, roots).pipe(
          Effect.provideService(Roots.Registered, registry),
          Effect.provide(BunServices.layer),
        ),
        { signal },
      ).catch(() => ({ ok: false, message: "ended" })),
  }).pipe(Scope.provide(scope)),
);

const ask = (method: string, body?: string) =>
  fetch("http://localhost/push", {
    unix: socket,
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body }),
  }).then(async (answer) => `${answer.status} ${await answer.text()}`);

const probed = await ask("GET");
const unrootable = await ask("POST", JSON.stringify({ drvs: [drv("unrootable")] }));
const copiedUnrootable = existsSync(join(root, "nix"));

// A copy that ignores SIGTERM runs when the job ends.
ask("POST", JSON.stringify({ drvs: [drv("slow-stubborn")] })).catch(() => {});

while (!existsSync(join(root, "nix-slow.pid"))) await Bun.sleep(20);

const pid = Number(readFileSync(join(root, "nix-slow.pid"), "utf8"));
const heldDuring = held().has(drv("slow-stubborn"));
const started = Date.now();

await Effect.runPromise(Scope.close(scope, Exit.void));

console.log(
  JSON.stringify({
    probed,
    unrootable,
    copiedUnrootable,
    heldDuring,
    endSeconds: (Date.now() - started) / 1000,
    aliveAfterEnd: alive(pid),
    rootsAfterEnd: existsSync(roots),
  }),
);
