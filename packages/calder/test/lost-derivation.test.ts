import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Event, Flake, Nix } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job as JobSpec } from "#/Protocol.ts";
import { Job } from "#/worker/Client.ts";
import * as Steps from "#/worker/Steps.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

const self = {
  remote: null,
  emit: () => Effect.void,
  log: () => Effect.void,
  redact: (text: string) => text,
} as unknown as Job["Service"];

const drv = "/nix/store/00000000000000000000000000000000-app.drv";

const job = {
  run: {
    id: "app-1",
    project: "app",
    revision: "a".repeat(40),
    event: Event.push("main"),
    flake: "git+file:///mirror?rev=a",
  },
  derivation: drv,
} as unknown as Extract<JobSpec, { _tag: "Step" }>;

const app = Nix.build(Flake.attr("packages.x86_64-linux.app"), { name: "app" });

describe("a build whose derivation the store lost", () => {
  it.live("evaluates its attribute again and builds once more", () =>
    Effect.gen(function* () {
      const bin = mkdtempSync(join(tmpdir(), "calder-lost-"));
      // Nix as srv-2's had it after its garbage collector deleted the plan's derivation: the build
      // can't find it until an evaluation writes it back.
      writeFileSync(
        join(bin, "nix"),
        `#!/usr/bin/env bash
echo "$1" >> ${bin}/calls
if [ "$1" = eval ]; then touch ${bin}/evaluated; printf '%s' ${drv}; exit 0; fi
if [ ! -e ${bin}/evaluated ]; then
  echo "@nix {\\"action\\":\\"msg\\",\\"level\\":0,\\"msg\\":\\"error: failed to obtain derivation of '${drv}'\\"}" >&2
  exit 1
fi
echo /nix/store/00000000000000000000000000000000-app
`,
        { mode: 0o755 },
      );
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;

      const result = yield* Steps.build(job, app, "packages.x86_64-linux.app").pipe(
        Effect.provideService(Job, self),
        Effect.provide(processes),
        Effect.ensuring(Effect.sync(() => void (process.env.PATH = path))),
      );

      expect(result._tag).toBe("Passed");
      expect(readFileSync(join(bin, "calls"), "utf8")).toBe("build\neval\nbuild\n");
    }),
  );
});

describe("a build that couldn't reach its builder", () => {
  it.live("fails as an infrastructure failure, naming the builder", () =>
    Effect.gen(function* () {
      const bin = mkdtempSync(join(tmpdir(), "calder-ssh-"));
      // Nix as srv-2's had it in infra-887, when the SSH connection to the Mac builder dropped.
      writeFileSync(
        join(bin, "nix"),
        `#!/usr/bin/env bash
echo "@nix {\\"action\\":\\"msg\\",\\"level\\":0,\\"msg\\":\\"cannot build on 'ssh-ng://hauke@100.83.228.36': error: failed to start SSH connection to '100.83.228.36'\\"}" >&2
echo "@nix {\\"action\\":\\"msg\\",\\"level\\":0,\\"msg\\":\\"error: Cannot build '${drv}'. Reason: platform mismatch\\"}" >&2
exit 1
`,
        { mode: 0o755 },
      );
      const path = process.env.PATH;
      process.env.PATH = `${bin}:${path}`;

      const result = yield* Steps.build(job, app, "packages.x86_64-linux.app").pipe(
        Effect.provideService(Job, self),
        Effect.provide(processes),
        Effect.ensuring(Effect.sync(() => void (process.env.PATH = path))),
      );

      expect(result._tag).toBe("Failed");
      expect(result._tag === "Failed" ? [result.tag, result.message] : null).toEqual([
        "Infrastructure",
        "nix build packages.x86_64-linux.app failed: the builder 100.83.228.36 could not be reached: failed to start SSH connection",
      ]);
    }),
  );
});

const fakeNix = (script: string) =>
  Effect.gen(function* () {
    const bin = mkdtempSync(join(tmpdir(), "calder-nix-"));
    writeFileSync(join(bin, "nix"), `#!/usr/bin/env bash\n${script}`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;

    return yield* Steps.build(job, app, "packages.x86_64-linux.app").pipe(
      Effect.provideService(Job, self),
      Effect.provide(processes),
      Effect.ensuring(Effect.sync(() => void (process.env.PATH = path))),
    );
  });

/** A line of Nix's internal JSON log on stderr. */
const nixLine = (json: object) => `echo '@nix ${JSON.stringify(json)}' >&2`;

describe("a build that failed for real", () => {
  it.live("isn't an infrastructure failure because its own log mentions a lost connection", () =>
    Effect.gen(function* () {
      // A VM test that printed "Broken pipe" and then timed out.
      const result = yield* fakeNix(
        [
          nixLine({ action: "result", id: 1, type: 101, fields: ["vm: write: Broken pipe"] }),
          nixLine({
            action: "msg",
            level: 0,
            msg: `error: Cannot build '${drv}'.\n       Reason: 1 dependency failed.`,
          }),
          "exit 1",
        ].join("\n"),
      );

      expect(result._tag === "Failed" ? result.tag : result._tag).toBe("BuildFailed");

      const timedOut = yield* fakeNix(
        [
          nixLine({ action: "result", id: 1, type: 101, fields: ["vm: write: Broken pipe"] }),
          nixLine({ action: "msg", level: 0, msg: "error: timed out after 3600 seconds" }),
          "exit 1",
        ].join("\n"),
      );

      expect(timedOut._tag === "Failed" ? timedOut.tag : timedOut._tag).toBe("BuildFailed");
    }),
  );

  it.live(
    "isn't an infrastructure failure when evaluating a lost derivation again gives another one",
    () =>
      Effect.gen(function* () {
        const result = yield* fakeNix(
          [
            `if [ "$1" = eval ]; then printf '%s' /nix/store/11111111111111111111111111111111-app.drv; exit 0; fi`,
            nixLine({
              action: "msg",
              level: 0,
              msg: `error: failed to obtain derivation of '${drv}'`,
            }),
            "exit 1",
          ].join("\n"),
        );

        expect(result._tag === "Failed" ? result.tag : result._tag).toBe("BuildFailed");
      }),
  );
});

/** Nix printing `json` on stderr in its internal JSON log, then failing. */
const failingNix = (json: ReadonlyArray<object>) =>
  Effect.gen(function* () {
    const bin = mkdtempSync(join(tmpdir(), "calder-nix-"));
    writeFileSync(join(bin, "stderr"), json.map((j) => `@nix ${JSON.stringify(j)}\n`).join(""));
    writeFileSync(join(bin, "nix"), `#!/usr/bin/env bash\ncat ${bin}/stderr >&2\nexit 1\n`, {
      mode: 0o755,
    });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    const lines: Array<string> = [];

    const result = yield* Steps.build(job, app, "packages.x86_64-linux.app").pipe(
      Effect.provideService(Job, {
        ...self,
        log: (_stream: string, text: string) => Effect.sync(() => void lines.push(text)),
      } as unknown as Job["Service"]),
      Effect.provide(processes),
      Effect.ensuring(Effect.sync(() => void (process.env.PATH = path))),
    );

    return { result, lines };
  });

const cannotBuild = (derivation: string, reason: string) => ({
  action: "msg",
  level: 0,
  msg: `error: Cannot build '${derivation}'.\n       Reason: ${reason}.`,
});

describe("a build whose dependency failed", () => {
  it.live("names the dependency and ends its log with what Nix said of it and its last lines", () =>
    Effect.gen(function* () {
      const dep = "/nix/store/11111111111111111111111111111111-app-npm-deps.drv";
      const other = "/nix/store/22222222222222222222222222222222-docs.drv";
      const mismatch = `error: build of '${dep}' on 'ssh-ng://hauke@tower' failed: hash mismatch in fixed-output derivation '${dep}':\n         specified: sha256-1Onm\n            got:    sha256-b5tx`;

      // As tower's in fleet-1502, where every derivation that needed the dependency said only that.
      const { result, lines } = yield* failingNix([
        { action: "start", id: 1, type: 105, fields: [dep], text: "" },
        { action: "start", id: 2, type: 105, fields: [other], text: "" },
        { action: "result", id: 1, type: 101, fields: ["npm ci"] },
        { action: "result", id: 2, type: 101, fields: ["rendering the docs"] },
        { action: "result", id: 1, type: 101, fields: ["patching script interpreter paths"] },
        { action: "stop", id: 1 },
        { action: "msg", level: 0, msg: mismatch },
        cannotBuild(dep, "builder failed with exit code 1"),
        ...Array.from({ length: 50 }, (_, i) =>
          cannotBuild(
            `/nix/store/${String(i).padStart(32, "3")}-needs-it.drv`,
            "1 dependency failed",
          ),
        ),
        cannotBuild(drv, "1 dependency failed"),
      ]);

      expect(result._tag === "Failed" ? [result.tag, result.message] : null).toEqual([
        "BuildFailed",
        `nix build packages.x86_64-linux.app failed: ${dep} failed to build`,
      ]);
      expect(lines.slice(-6)).toEqual([
        `${dep} failed to build:`,
        mismatch,
        `error: Cannot build '${dep}'.\n       Reason: builder failed with exit code 1.`,
        "the last 2 lines of its log:",
        "> npm ci",
        "> patching script interpreter paths",
      ]);
    }),
  );

  it.live("repeats no lines that Nix already gave with the dependency's failure", () =>
    Effect.gen(function* () {
      const dep = "/nix/store/11111111111111111111111111111111-app-tests.drv";

      // Older Nix writes "last" in lower case.
      for (const header of ["Last 1 log lines:", "last 1 log lines:"]) {
        const failure = `error: Cannot build '${dep}'.\n       Reason: builder failed with exit code 3.\n       ${header}\n       > boom`;

        const { lines } = yield* failingNix([
          { action: "start", id: 1, type: 105, fields: [dep], text: "" },
          { action: "result", id: 1, type: 101, fields: ["boom"] },
          { action: "msg", level: 0, msg: failure },
          cannotBuild(drv, "1 dependency failed"),
        ]);

        expect(lines.slice(-2)).toEqual([`${dep} failed to build:`, failure]);
      }
    }),
  );

  it.live("names a dependency whose log went over Nix's limit", () =>
    Effect.gen(function* () {
      const dep = "/nix/store/11111111111111111111111111111111-app-chatty.drv";

      const { result } = yield* failingNix([
        // An unreachable builder beside it, whose build fell back to this host.
        {
          action: "msg",
          level: 1,
          msg: "warning: cannot build on 'ssh-ng://hauke@tower': error: failed to start SSH connection to 'tower'",
        },
        {
          action: "msg",
          level: 0,
          msg: `error: building derivation '${dep}' killed after writing more than 100 bytes of log output`,
        },
        cannotBuild(drv, "1 dependency failed"),
      ]);

      expect(result._tag === "Failed" ? result.message : null).toBe(
        `nix build packages.x86_64-linux.app failed: ${dep} failed to build`,
      );
    }),
  );

  it.live("says no more when the derivation itself failed", () =>
    Effect.gen(function* () {
      const { result, lines } = yield* failingNix([
        { action: "start", id: 1, type: 105, fields: [drv], text: "" },
        { action: "result", id: 1, type: 101, fields: ["tests failed"] },
        cannotBuild(drv, "builder failed with exit code 1"),
      ]);

      expect(result._tag === "Failed" ? result.message : null).toBe(
        "nix build packages.x86_64-linux.app failed",
      );
      expect(lines.at(-1)).toContain(`Cannot build '${drv}'`);
    }),
  );
});
