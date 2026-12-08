import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";
import { Gitea } from "#/controller/Gitea.ts";
import * as Statuses from "#/controller/Statuses.ts";
import { unused } from "./drive.ts";
import { layer as sqlite } from "./sqlite.ts";

vi.mock("@effect/sql-sqlite-bun", () => ({}));

describe("the status outbox", () => {
  it.live(
    "sends a context Gitea couldn't take again after its backoff, without holding up the others",
    () =>
      Effect.gen(function* () {
        const sent: Array<{ readonly at: number; readonly status: string }> = [];
        let refused = false;

        const gitea = Layer.succeed(Gitea)({
          status: (_repo, _sha, status) =>
            Effect.suspend(() => {
              const at = Date.now();

              // Gitea doesn't answer the first status of calder/a.
              if (status.context === "calder/a" && !refused) {
                refused = true;
                sent.push({ at, status: "unanswered" });

                return Effect.fail(
                  new Error("no answer") as unknown as HttpClientError.HttpClientError,
                );
              }

              sent.push({ at, status: `${status.context} ${status.state}` });

              return Effect.void;
            }),
          requiredChecks: unused,
          head: unused,
          pullTitle: unused,
          comment: unused,
          dispatch: unused,
          repos: unused,
          hasFile: unused,
          fullName: unused,
          pull: unused,
          mergedPull: unused,
          updatePull: unused,
          mergePull: unused,
          openPulls: unused,
          closedPulls: unused,
        });

        const began = Date.now();

        yield* Effect.gen(function* () {
          const statuses = yield* Statuses.Statuses;

          const post = (context: string, state: "pending" | "success") =>
            statuses.post("schnau/app", "5".repeat(40), {
              context,
              state,
              description: state,
              targetUrl: "http://calder.test",
            });

          yield* post("calder/a", "pending");
          yield* post("calder/a", "success");
          yield* post("calder/b", "success");
          yield* statuses.drained;
        }).pipe(
          Effect.provide(Statuses.layer.pipe(Layer.provide(gitea))),
          Effect.timeout("5 seconds"),
        );

        const statuses = sent.map((s) => s.status);
        // b went at once; a's two statuses went in order once a's backoff passed, and nothing else was tried.
        expect(statuses).toEqual([
          "unanswered",
          "calder/b success",
          "calder/a pending",
          "calder/a success",
        ]);
        expect(sent[1]!.at - began).toBeLessThan(500);
        expect(sent[2]!.at - sent[0]!.at).toBeGreaterThanOrEqual(900);
      }).pipe(Effect.provide(sqlite)),
    10_000,
  );
});
