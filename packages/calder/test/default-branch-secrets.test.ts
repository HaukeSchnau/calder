import type { Domain } from "@calder-ci/api";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectConfig } from "#/controller/Config.ts";
import { placementToken } from "#/Keys.ts";
import type { PlannedStep } from "#/Protocol.ts";
import { drive, step } from "./drive.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

const file = (name: string, value: string) => {
  const path = join(mkdtempSync(join(tmpdir(), "calder-secret-")), name);
  writeFileSync(path, value);

  return path;
};

/** hopwatch's and Studienbuch's store keys are default-branch secrets; their Cloudflare token isn't. */
const project = {
  secrets: { cloudflare: file("cloudflare", "cloudflare-token") },
  defaultBranchSecrets: { "app-store-connect": file("app-store-connect", "store-key") },
};

const task = (name: string, secrets: ReadonlyArray<string>, preview = false): PlannedStep => ({
  ...step,
  name,
  kind: "task",
  needs: [],
  detail: name,
  task: {
    shell: null,
    keyBase: name,
    inputs: [],
    interpolates: [],
    shards: null,
    each: null,
    deps: "deps",
    outputs: [],
    secrets: [...secrets],
    platform: null,
    ...(preview ? { preview } : {}),
  },
});

/**
 * Runs `steps` for `event` and returns, per step that got a job, the secrets it was handed. `passed` steps
 * have a result with their key from an earlier run.
 */
const granted = (
  event: Domain.Event,
  steps: ReadonlyArray<PlannedStep>,
  passed: ReadonlyArray<string> = [],
  drives: Pick<Parameters<typeof drive>[0], "project" | "placementKey"> = { project },
) =>
  Effect.gen(function* () {
    const handed = new Map<string, Record<string, string>>();

    const ran = yield* drive({
      steps,
      event,
      ...drives,
      passed,
      result: (name, job) => {
        handed.set(name, job.secrets);

        return undefined;
      },
    });

    return { ...ran, handed };
  });

describe("a default-branch secret", () => {
  it.live("aren't handed to the setup of a task that has them", () =>
    Effect.gen(function* () {
      const install: PlannedStep = {
        ...step,
        name: "install",
        kind: "setup",
        needs: [],
        target: false,
        detail: "install",
        setup: { deps: "deps", platform: null },
      };

      const play = { ...task("play", ["app-store-connect"]), needs: ["install"] };
      const { handed } = yield* granted({ _tag: "Push", branch: "main" }, [install, play]);
      expect(Object.fromEntries(handed)).toEqual({
        install: {},
        play: { "app-store-connect": "store-key" },
      });
    }),
  );

  it.live("goes to a push to the default branch", () =>
    Effect.gen(function* () {
      const { status, handed } = yield* granted({ _tag: "Push", branch: "main" }, [
        task("testflight", ["app-store-connect"]),
      ]);

      expect(status).toBe("passed");
      expect(handed.get("testflight")).toEqual({ "app-store-connect": "store-key" });
    }),
  );

  it.live("goes to a manual run of the default branch, such as a release", () =>
    Effect.gen(function* () {
      const { handed } = yield* granted(
        { _tag: "Manual", inputs: { release: "native" }, branch: "main" },
        [task("testflight", ["app-store-connect"])],
      );

      expect(handed.get("testflight")).toEqual({ "app-store-connect": "store-key" });
    }),
  );

  it.live(
    "is refused to a push to another branch, also where a result could be reused, and its other secrets aren't",
    () =>
      Effect.gen(function* () {
        const { status, handed, steps } = yield* granted(
          { _tag: "Push", branch: "feature" },
          [task("testflight", ["app-store-connect"]), task("deploy", ["cloudflare"])],
          ["testflight"],
        );

        expect(status).toBe("failed");
        expect(handed.has("testflight")).toBe(false);
        expect(steps.get("testflight")).toMatchObject({
          status: "died",
          error: {
            message: `testflight needs the secret "app-store-connect", which only runs of main get (its pushes, schedules and manual runs), not this push to feature`,
          },
        });
        expect(handed.get("deploy")).toEqual({ cloudflare: "cloudflare-token" });
      }),
  );

  const manual: ReadonlyArray<[string, Domain.Event]> = [
    ["another branch", { _tag: "Manual", inputs: {}, branch: "feature" }],
    // From before manual runs named their branch, when one of another branch looked the same; a rerun keeps it.
    ["no branch", { _tag: "Manual", inputs: {} }],
  ];

  it.live.each(manual)("is refused to a manual run of %s", ([, event]) =>
    Effect.gen(function* () {
      const { handed, steps } = yield* granted(event, [task("testflight", ["app-store-connect"])]);

      expect(handed.has("testflight")).toBe(false);
      expect(steps.get("testflight")?.status).toBe("died");
    }),
  );

  it.live(
    "is refused to a same-repo pull request's preview, which gets the project's other secrets",
    () =>
      Effect.gen(function* () {
        const { handed, steps } = yield* granted(
          { _tag: "PullRequest", number: 5, base: "main", head: "feature", fork: false },
          [
            task("preview-store", ["app-store-connect"], true),
            task("preview", ["cloudflare"], true),
          ],
        );

        expect(handed.has("preview-store")).toBe(false);
        expect(steps.get("preview-store")).toMatchObject({
          status: "died",
          error: { message: expect.stringContaining("not this pull request #5") },
        });
        expect(handed.get("preview")).toEqual({ cloudflare: "cloudflare-token" });
      }),
  );

  it("needs the project's default branch configured, as every declared project does", () => {
    const decode = Schema.decodeUnknownExit(ProjectConfig);
    expect(decode({ repo: "schnau/app", secrets: { cloudflare: "/run/env" } })._tag).toBe(
      "Failure",
    );
    expect(decode({ repo: "schnau/app", defaultBranch: "main" })._tag).toBe("Success");
  });
});

describe("the placement token Calder derives", () => {
  const derives = { project, placementKey: "placement-key" };
  const derived = placementToken("placement-key", "app");

  const preview = {
    _tag: "PullRequest",
    number: 5,
    base: "main",
    head: "feature",
    fork: false,
  } as const;

  it.live("goes to a run of the default branch", () =>
    Effect.gen(function* () {
      const { handed } = yield* granted(
        { _tag: "Push", branch: "main" },
        [task("placement", ["placement-token"])],
        [],
        derives,
      );

      expect(handed.get("placement")).toEqual({ "placement-token": derived });
    }),
  );

  const others: ReadonlyArray<[string, Domain.Event, boolean]> = [
    ["a push to another branch", { _tag: "Push", branch: "feature" }, false],
    ["a pull request's preview", preview, true],
  ];

  it.live.each(others)("is refused to %s", ([, event, previews]) =>
    Effect.gen(function* () {
      const { handed, steps } = yield* granted(
        event,
        [task("placement", ["placement-token"], previews)],
        [],
        derives,
      );

      expect(handed.has("placement")).toBe(false);
      expect(steps.get("placement")).toMatchObject({
        status: "died",
        error: {
          message: expect.stringContaining(
            'the secret "placement-token", which only runs of main get',
          ),
        },
      });
    }),
  );

  it.live("gives way to one the project configures, which goes where its other secrets go", () =>
    Effect.gen(function* () {
      const { handed } = yield* granted(preview, [task("preview", ["placement-token"], true)], [], {
        ...derives,
        project: { secrets: { "placement-token": file("placement-token", "its-own") } },
      });

      expect(handed.get("preview")).toEqual({ "placement-token": "its-own" });
    }),
  );
});
