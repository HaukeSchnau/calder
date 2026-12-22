import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job as JobSpec } from "#/Protocol.ts";
import { Job } from "#/worker/Client.ts";
import { pipelineDir } from "#/worker/Main.ts";

const processes = BunChildProcessSpawner.layer.pipe(
  Layer.provide([BunFileSystem.layer, BunPath.layer]),
);

describe("a revision's pipeline on an agent", () => {
  it.live("is extracted once and linked to the SDK of the Calder that runs it now", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "calder-revision-sdk-"));
      const repo = join(dir, "repo");
      const workspaces = join(dir, "workspaces");
      const [before, after] = [join(dir, "sdk-before"), join(dir, "sdk-after")];

      for (const d of [repo, join(repo, ".calder"), workspaces, before, after]) mkdirSync(d);

      writeFileSync(join(repo, ".calder", "ci.ts"), 'export default "$Format:%H$"\n');
      writeFileSync(
        join(repo, ".gitattributes"),
        "/* export-ignore\n/.calder/ci.ts export-subst\n",
      );

      const git = (...args: Array<string>) =>
        execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
          encoding: "utf8",
        }).trim();

      git("init", "-q");
      git("add", ".");
      git("commit", "-q", "-m", "pipeline");

      const spec = {
        run: { project: "app", revision: git("rev-parse", "HEAD"), mirror: repo },
      } as unknown as Extract<JobSpec, { _tag: "Step" }>;

      const self = {
        id: "job",
        token: "token",
        remote: { url: "http://calder.test", workspaces },
      } as unknown as Job["Service"];

      const extract = (sdk: string) =>
        pipelineDir(spec, sdk).pipe(Effect.provideService(Job, self), Effect.provide(processes));

      // What an extraction that missed ci.ts left.
      mkdirSync(join(workspaces, ".revs", "app", spec.run.revision, ".calder"), {
        recursive: true,
      });

      const first = yield* extract(before);
      expect(readFileSync(join(first, "ci.ts"), "utf8")).toBe('export default "$Format:%H$"\n');
      expect(readlinkSync(join(first, "node_modules"))).toBe(before);

      // Without the repository, a second extraction would fail: the copy is reused, only its link moves.
      rmSync(repo, { recursive: true });
      const second = yield* extract(after);
      expect(second).toBe(first);
      expect(readlinkSync(join(second, "node_modules"))).toBe(after);
      expect(readdirSync(join(workspaces, ".revs", "app"))).toEqual([spec.run.revision]);
    }),
  );
});
