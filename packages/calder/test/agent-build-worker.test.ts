import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Event, Flake, Nix } from "@calder-ci/core";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job as JobSpec } from "#/Protocol.ts";
import { Job } from "#/worker/Client.ts";
import * as Steps from "#/worker/Steps.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

const drv = "/nix/store/00000000000000000000000000000000-app.drv";
const out = "/nix/store/00000000000000000000000000000000-app";

const job = {
  run: {
    id: "app-1",
    project: "app",
    revision: "a".repeat(40),
    event: Event.push("main"),
    flake: "",
  },
  derivation: drv,
} as unknown as Extract<JobSpec, { _tag: "Step" }>;

const app = Nix.build(Flake.attr("packages.x86_64-linux.app"), { name: "app" });

/**
 * Builds `app` as an agent's worker that runs its host's publish command itself, with Nix as `nix` says and a
 * store that holds the derivation once `cached` or when `has`. Returns the result, what it logged, and what the
 * controller and the publish command were asked.
 */
const onAgent = ({
  nix = `echo ${out}`,
  has = false,
  publish = "exit 0",
  cacheDerivation = Effect.void as Effect.Effect<void, unknown>,
}: {
  readonly nix?: string;
  readonly has?: boolean;
  readonly publish?: string;
  readonly cacheDerivation?: Effect.Effect<void, unknown>;
}) =>
  Effect.gen(function* () {
    const bin = mkdtempSync(join(tmpdir(), "calder-agent-build-"));

    const write = (name: string, script: string) =>
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });

    write("nix", `echo nix "$@" >> ${bin}/calls\n${nix}`);
    write(
      "nix-store",
      `echo nix-store "$@" >> ${bin}/calls
case "$1" in
  --check-validity) [ "$2" = --print-invalid ] && exit 0; [ -e ${bin}/cached ] || [ ${has} = true ] ;;
  --query) echo ${out} ;;
esac`,
    );
    write("publish", `echo publish "$@" >> ${bin}/calls\n${publish}`);

    const logged: Array<string> = [];
    const asked: Array<string> = [];

    const self = {
      id: "job",
      token: "token",
      remote: { url: "http://calder.test", workspaces: bin, publish: join(bin, "publish") },
      client: {
        cacheDerivation: ({ job }: { readonly job: string }) =>
          Effect.sync(() => {
            asked.push(job);
            writeFileSync(join(bin, "cached"), "");
          }).pipe(Effect.andThen(cacheDerivation)),
      },
      emit: () => Effect.void,
      log: (_: string, text: string) => Effect.sync(() => void logged.push(text)),
      redact: (text: string) => text,
    } as unknown as Job["Service"];

    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;

    const result = yield* Steps.build(job, app, "packages.x86_64-linux.app").pipe(
      Effect.provideService(Job, self),
      Effect.provide(processes),
      Effect.ensuring(Effect.sync(() => void (process.env.PATH = path))),
    );

    const calls = existsSync(join(bin, "calls"))
      ? readFileSync(join(bin, "calls"), "utf8").trim().split("\n")
      : [];

    return { result, logged, asked, calls };
  });

describe("a build on an agent", () => {
  it.live(
    "has the controller put a derivation its store lacks into the binary cache, builds it, and publishes its outputs",
    () =>
      Effect.gen(function* () {
        const { result, asked, calls } = yield* onAgent({});

        expect(result).toMatchObject({ _tag: "Passed", value: out });
        expect(asked).toEqual(["job"]);
        expect(calls).toEqual([
          `nix-store --check-validity ${drv}`,
          // The controller put it in the cache before this host fetches it.
          `nix --extra-experimental-features nix-command build --no-link -- ${drv}`,
          `nix build --no-link --print-out-paths --log-format internal-json -L -- ${drv}^*`,
          `nix-store --query --outputs ${drv}`,
          `nix-store --check-validity --print-invalid ${out}`,
          `publish ${out}`,
        ]);
      }),
  );

  it.live("builds a derivation its store holds without asking the controller", () =>
    Effect.gen(function* () {
      const { result, asked } = yield* onAgent({ has: true });

      expect(result._tag).toBe("Passed");
      expect(asked).toEqual([]);
    }),
  );

  it.live(
    "ends without a result when its outputs couldn't be published, so the controller builds it",
    () =>
      Effect.gen(function* () {
        const { result } = yield* onAgent({
          has: true,
          publish: "echo 'srv-1 unreachable' >&2; exit 1",
        });

        expect(result).toEqual({
          _tag: "Died",
          message: "publishing the outputs to the binary cache failed: srv-1 unreachable",
        });
      }),
  );

  it.live(
    "ends without a result when Nix here couldn't build it, so the controller builds it",
    () =>
      Effect.gen(function* () {
        const { result, calls } = yield* onAgent({
          has: true,
          nix: `echo '@nix {"action":"msg","level":0,"msg":"error: Cannot build '"'"'${drv}'"'"'.\\nReason: missing system features\\nRequired features: {kvm}\\nAvailable features: {}"}' >&2; exit 1`,
        });

        expect(result).toEqual({
          _tag: "Died",
          message:
            "on this agent: nix build packages.x86_64-linux.app failed: no builder here has the system features kvm",
        });
        // Nothing to publish.
        expect(calls.some((c) => c.startsWith("publish"))).toBe(false);
      }),
  );

  it.live("fails as the build failed, which the controller doesn't build again", () =>
    Effect.gen(function* () {
      const { result } = yield* onAgent({
        has: true,
        nix: `echo '@nix {"action":"msg","level":0,"msg":"error: builder for '"'"'${drv}'"'"' failed with exit code 2"}' >&2; exit 1`,
      });

      expect(result._tag === "Failed" ? result.tag : result._tag).toBe("BuildFailed");
    }),
  );

  it.live("ends without a result when this host couldn't fetch its derivation from the cache", () =>
    Effect.gen(function* () {
      const { result, calls } = yield* onAgent({
        nix: `if [ "$1" = --extra-experimental-features ]; then echo "error: path '${drv}' is required, but there is no substituter that can build it" >&2; exit 1; fi; echo ${out}`,
      });

      expect(result).toEqual({
        _tag: "Died",
        message: `this host couldn't fetch ${drv} from the binary cache: error: path '${drv}' is required, but there is no substituter that can build it`,
      });
      expect(calls.some((c) => c.startsWith("nix build"))).toBe(false);
    }),
  );

  it.live(
    "ends without a result when the controller couldn't put its derivation in the cache",
    () =>
      Effect.gen(function* () {
        const { result, calls } = yield* onAgent({
          cacheDerivation: Effect.die(new Error("srv-1 unreachable")),
        });

        expect(result._tag).toBe("Died");
        expect(result._tag === "Died" ? result.message : "").toMatch(
          new RegExp(`^the controller couldn't put ${drv} in the binary cache: `),
        );
        expect(calls.some((c) => c.startsWith("nix build"))).toBe(false);
      }),
  );
});
