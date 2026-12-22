import { describe, expect, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Telemetry from "#/controller/Telemetry.ts";
import { layer as visibility, logger, Visibility } from "#/controller/Visibility.ts";
import { config } from "./config.ts";
import { satori, tangled } from "./knot.ts";

const hidden = "did:plc:hiddenhiddenhiddenhidden";

/** What leaves the host while `use` runs, and the directory of what stays: a controller of a public, a private and a Gitea project. */
const running = <A, E>(
  use: Effect.Effect<A, E, Visibility | Telemetry.Telemetry>,
  options: { readonly private?: boolean } = {},
) =>
  Effect.gen(function* () {
    const stateDir = mkdtempSync(join(tmpdir(), "calder-state-"));
    const journal: Array<string> = [];
    const collected: Array<string> = [];

    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.body._tag === "Uint8Array")
          collected.push(new TextDecoder().decode(request.body.body));

        return HttpClientResponse.fromWeb(request, Response.json([]));
      }),
    );

    const console = {
      ...globalThis.console,
      log: (...line: ReadonlyArray<unknown>) => void journal.push(line.join(" ")),
    };

    const result = yield* Effect.gen(function* () {
      const known = yield* Visibility;
      known.name("satori", satori);
      known.name("hidden", hidden);
      known.name("gitea", "schnau/gitea");
      known.publish(satori);
      const result = yield* use;
      yield* TestClock.adjust("3 seconds");

      return result;
    }).pipe(
      Effect.provide(
        logger.pipe(
          Layer.provideMerge(Telemetry.layer),
          Layer.provideMerge(
            config({
              stateDir,
              tangled,
              telemetry: {
                otlp: "http://otlp.test",
                logs: "http://hub.test",
                traces: null,
                private: options.private === true,
              },
            }),
          ),
          Layer.provide(Layer.succeed(HttpClient.HttpClient)(client)),
        ),
      ),
      Effect.provideService(Console.Console, console),
    );

    const dir = join(stateDir, "private");

    return {
      result,
      journal,
      collected: collected.join("\n"),
      dir,
      here: existsSync(dir)
        ? readdirSync(dir)
            .map((name) => readFileSync(join(dir, name), "utf8"))
            .join("")
        : "",
    };
  });

const output = (project: string, step: string, text: string) =>
  Effect.flatMap(Telemetry.Telemetry, ({ log }) =>
    log({
      parent: { traceId: "t", spanId: "s" },
      timestamp: 1,
      text,
      level: "info",
      attributes: {
        "calder.project": project,
        "calder.run": `${project}-1`,
        "calder.step": step,
        "calder.stream": "stdout",
      },
    }),
  );

describe("the journal", () => {
  it.effect.each([
    "enrolled did:plc:hiddenhiddenhiddenhidden as hidden",
    "push to secret-branch of hidden@0123456789ab",
    "driving hidden-12 failed",
    "looking at did:plc:hiddenhiddenhiddenhidden failed",
    "git --git-dir /var/lib/calder/mirrors/hidden.git fetch exited with 128",
    // One the controller hasn't heard of yet.
    "enrolled did:plc:unheardunheardunheardunh as other",
  ])("gets no line that names a private repository: %s", (line) =>
    Effect.gen(function* () {
      const { journal, here } = yield* running(Effect.logInfo(line));
      expect(journal).toEqual([]);
      expect(here).toContain(line);
    }),
  );

  it.effect("gets no failure whose cause names one", () =>
    Effect.gen(function* () {
      const { journal, here } = yield* running(
        Effect.die(new Error("no pull request of hidden")).pipe(
          Effect.catchCause((cause) => Effect.logWarning("commenting failed", cause)),
        ),
      );

      expect(journal).toEqual([]);
      expect(here).toContain("commenting failed");
    }),
  );

  it.effect("gets every other line, as Effect writes it", () =>
    Effect.gen(function* () {
      const lines = [
        `enrolled ${satori} as satori.`,
        "push to main of satori@0123456789ab",
        "push to main of gitea@0123456789ab",
        "agent tower connected",
        "somethinghidden",
      ];

      const { journal, dir } = yield* running(
        Effect.forEach(lines, (line) => Effect.logInfo(line)),
      );

      expect(journal.map((line) => line.replace(/^\[.*?\] INFO \(#\d+\): /, ""))).toEqual(lines);
      expect(existsSync(dir)).toBe(false);
    }),
  );
});

describe("the collector", () => {
  it.effect("gets nothing of a private repository's runs, whose output reads back from here", () =>
    Effect.gen(function* () {
      const { result, collected, dir } = yield* running(
        Effect.gen(function* () {
          const telemetry = yield* Telemetry.Telemetry;
          yield* output("hidden", "secret-step", "secret output");
          yield* output("hidden", "other-step", "more output");
          yield* output("satori", "test", "public output");
          yield* output("gitea", "test", "gitea's output");

          for (const project of ["hidden", "satori"]) {
            yield* telemetry.exportSpan({
              traceId: "t",
              spanId: "s",
              parentId: null,
              name: `${project} #1`,
              start: 0,
              end: 1,
              error: false,
              attributes: { "calder.project": project },
            });
          }

          yield* telemetry.gauge(
            "calder.failing_runs",
            "",
            ["hidden", "satori"].map((project) => ({ attributes: { project }, value: 1 })),
          );
          yield* TestClock.adjust("3 seconds");
          (yield* Visibility).write("hidden-1", ['{"timestamp":2,"sev']);

          return {
            step: yield* telemetry.logs({ run: "hidden-1", step: "secret-step" }),
            run: yield* telemetry.logs({ run: "hidden-1" }),
          };
        }),
      );

      expect(collected).toContain("public output");
      expect(collected).toContain("gitea's output");
      expect(collected).toContain("satori #1");
      expect(collected).toContain("calder.failing_runs");
      expect(collected).not.toMatch(/hidden|secret|more output/);
      expect(result.step.lines).toEqual([
        {
          step: "secret-step",
          shard: null,
          stream: "stdout",
          level: "info",
          timestamp: 1,
          text: "secret output",
        },
      ]);
      expect(result.run.lines.map(({ text }) => text)).toEqual(["secret output", "more output"]);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }),
  );
});

describe("what stays here", () => {
  it.effect("leaves with the rest where the configuration says so", () =>
    Effect.gen(function* () {
      const { journal, collected, dir } = yield* running(
        Effect.andThen(Effect.logInfo("driving hidden-1"), output("hidden", "step", "output")),
        { private: true },
      );

      expect(journal).toHaveLength(1);
      expect(collected).toContain("hidden-1");
      expect(existsSync(dir)).toBe(false);
    }),
  );

  it.effect("goes after the retention", () =>
    Effect.gen(function* () {
      const { dir } = yield* running(output("hidden", "step", "output"));
      const file = join(dir, "hidden-1.log");

      const start = TestClock.adjust("1 second").pipe(
        Effect.provide(
          Layer.fresh(visibility).pipe(
            Layer.provide(config({ stateDir: join(dir, ".."), retention: { days: 30 } })),
          ),
        ),
      );

      yield* start;
      expect(existsSync(file)).toBe(true);
      utimesSync(file, 0, 0);
      yield* start;
      expect(existsSync(file)).toBe(false);
    }),
  );
});
