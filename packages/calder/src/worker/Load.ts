import { Calder, type Step } from "@calder-ci/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { join } from "node:path";
import * as Build from "#/Build.ts";

export class LoadFailed extends Schema.TaggedError<LoadFailed>("calder/LoadFailed")("LoadFailed", {
  message: Schema.String,
}) {}

/** Imports the revision's `.calder/ci.ts` and returns its default export. */
export const project = (pipelineDir: string) =>
  Effect.tryPromise({
    try: () => import(join(pipelineDir, "ci.ts")) as Promise<{ readonly default?: unknown }>,
    catch: (error) =>
      LoadFailed.make({
        message: `.calder/ci.ts failed to load with Calder build ${Build.id}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      }),
  }).pipe(
    Effect.flatMap((module) =>
      Calder.isProject(module.default)
        ? Effect.succeed(module.default)
        : Effect.fail(
            LoadFailed.make({
              message: ".calder/ci.ts must `export default Calder.project({ ... })`",
            }),
          ),
    ),
  );

export const step = (project: Calder.Project, name: string) =>
  Calder.universe(project).pipe(
    Effect.mapError((e) => LoadFailed.make({ message: e.message })),
    Effect.flatMap((all): Effect.Effect<Step.Any, LoadFailed> => {
      const found = all.get(name);

      return found === undefined
        ? Effect.fail(LoadFailed.make({ message: `no step named "${name}" in .calder/ci.ts` }))
        : Effect.succeed(found);
    }),
  );
