import { Preset } from "@schnau/oxlint";
import { defineConfig } from "vite-plus";

// A made-up repository the website shows verbatim (site/js/source.js), with its own lockfile.
const example = "site/example/**";

const tests = "packages/*/test/**";

export default defineConfig({
  fmt: {
    ignorePatterns: [
      example,
      // Written by site/scripts/plans.py.
      "site/js/plans.js",
      // Written by `calder gen`, which writes them again whenever the flake's outputs change.
      ".calder/flake.ts",
      ".calder/tsconfig.json",
      // The website's pages, laid out by hand and served as they are. Reflowing them would move the
      // whitespace between inline elements, which the browser renders.
      "site/*.html",
    ],
    sortPackageJson: {},
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
  },
  lint: {
    extends: [
      Preset.base({ ownPackages: ["@calder-ci/"] }),
      Preset.effect(),
      Preset.react({ files: ["packages/ui/src/**"] }),
    ],
    ignorePatterns: [...Preset.ignorePatterns, example],
    rules: {
      // The UI's fonts and stylesheet load by import.
      "import/no-unassigned-import": ["error", { allow: ["**/*.css"] }],

      // Taking a field out by destructuring the rest (`({ tag: _, ...rest }) => rest`) is the point.
      "eslint/no-unused-vars": ["error", { ignoreRestSiblings: true }],

      // Calder's modules are namespaces that index.ts re-exports and callers import with `* as`.
      // Moving every module to the self-export form is a restructure of its own. 790 findings, 297
      // in tests.
      "schnau/module-shape": "off",

      // Effect.fn opens a span and captures a stack trace on every call. Which of the 220 functions,
      // 211 of them in the controller and worker, deserve that is a decision of its own.
      // https://github.com/HaukeSchnau/nix-infra-modules/blob/main/packages/oxlint/src/rules/prefer-effect-fn.ts
      "schnau/prefer-effect-fn": "off",

      // The log lines name the project, run and commit they are about, and the alerts' runbooks
      // grep the journal for them (nix/modules/alerts.nix). 67 findings.
      // https://github.com/HaukeSchnau/nix-infra-modules/blob/main/packages/oxlint/src/rules/constant-log-message.ts
      "schnau/constant-log-message": "off",

      // The tags cross the worker protocol, the UI's RPC and the journal, and core's PlanError is
      // the SDK's. Renaming them needs a compatibility bump (Protocol.ts). 17 findings.
      // https://github.com/HaukeSchnau/nix-infra-modules/blob/main/packages/oxlint/src/rules/tagged-error-name.ts
      "schnau/tagged-error-name": "off",

      // 66 comments run past four lines: the controller's and worker's notes on scheduling, leases,
      // footprints and the sandbox. Shortening each without losing its constraint is an edit of its
      // own, which can drop the 41 section dividers and 6 PR numbers too.
      // https://github.com/HaukeSchnau/nix-infra-modules/blob/main/packages/oxlint/src/rules/no-low-value-comments.ts
      "schnau/no-low-value-comments": "off",

      // Truthiness checks on optional strings, numbers and nodes, most of them in the UI (412) and
      // the website (297). Rewriting each as an explicit comparison is a refactor of its own. 860
      // findings.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/strict-boolean-expressions.md
      "effecttsgo/strict-boolean-expressions": "off",

      // Calder's plans, events, results and reports are plain `_tag` data that crosses the worker
      // protocol and the journal as JSON, not Schema or Data classes. 337 findings.
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/effect/rules/no-manual-tagged-construction.ts
      "anti-slop-effect/no-manual-tagged-construction": "off",

      // Index lookups, regex groups and map reads the code has already checked, 211 of them in src.
      // Each needs a check or an Option in its place. 322 findings.
      // https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-non-null-assertion.html
      "typescript/no-non-null-assertion": "off",

      // The casts are decoded JSON, test fakes and the worker's step values. Replacing them with
      // schemas or narrowing is a refactor of its own: 187 unsafe assertions and 56 chained through
      // `unknown` (50 in tests).
      // https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-unsafe-type-assertion.html
      "typescript/no-unsafe-type-assertion": "off",
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-chained-type-assertions.ts
      "anti-slop/no-chained-type-assertions": "off",

      // `unknown` errors come from the platform's process, file and socket calls, and in tests from
      // Effects that run as promises. Typing them needs an error of their own per call. 160
      // findings, 141 in tests.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/any-unknown-in-error-context.md
      "effecttsgo/any-unknown-in-error-context": "off",

      // exactOptionalPropertyTypes (tsconfig.base.json) rejects an explicit `undefined`, so an
      // optional field is spread in only when it is set. 152 findings.
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-conditional-empty-object-spread.ts
      "anti-slop/no-conditional-empty-object-spread": "off",

      // Switching the API's and the journal's numbers to `Schema.Finite` changes what they decode,
      // so it waits for a pass of its own. 121 findings.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/schema-number.md
      "effecttsgo/schema-number": "off",

      // The worker's values, the CLI's arguments and the UI's JSON take strings, numbers or
      // objects and tell them apart with `typeof`. 76 findings.
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-runtime-typeof.ts
      "anti-slop/no-runtime-typeof": "off",

      // A shape is part of the domain in the UI: the outline of a step's part in the drawing (34 of
      // 39 findings). `ConfigShape` is `Context.Service`'s shape.
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-shape-in-symbol-names.ts
      "anti-slop/no-shape-in-symbol-names": "off",

      // The flagged values are boundaries: JSON a step returns or a worker reads, values encoded for
      // the journal, and a decoder's input. 29, 22, 21 and 10 findings.
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-known-value-widening.ts
      "anti-slop/no-known-value-widening": "off",
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-unsafe-dictionary-type.ts
      "anti-slop/no-unsafe-dictionary-type": "off",
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-unknown-parameters.ts
      "anti-slop/no-unknown-parameters": "off",
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-unknown-returns.ts
      "anti-slop/no-unknown-returns": "off",

      // A service key is the string Effect looks a service up by. Renaming the 26 findings to the
      // file path is churn without a bug behind it.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/deterministic-keys.md
      "effecttsgo/deterministic-keys": "off",

      // 226 of the 252 findings are tests that hand a yielded value straight to `expect`.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/yield-in-call-argument.md
      "effecttsgo/yield-in-call-argument": "off",

      // Nested calls such as `Schema.optional(Schema.String)` read as well as their pipe form, and
      // the rule has no autofix. 60 findings.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/missed-pipeable-opportunity.md
      "effecttsgo/missed-pipeable-opportunity": "off",

      // Each of the 51 `forEach` and `all` calls needs its concurrency decided, mostly in the
      // controller, where the order of journal writes and Gitea calls matters.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/missing-concurrency-option.md
      "effecttsgo/missing-concurrency-option": "off",

      // A cast it calls unnecessary still steers the inference of the generic call around it:
      // removing the 32, as its autofix does, broke 76 type checks, most in the worker's Resolve.ts.
      // https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-unnecessary-type-assertion.html
      "typescript/no-unnecessary-type-assertion": "off",

      // Iterator helpers would fit, but each of the 32 chains needs its callbacks' index and array
      // arguments checked by hand.
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-array-filter-map.ts
      "anti-slop/no-array-filter-map": "off",

      // The 6 regexes match terminal escapes and NUL bytes in logs and paths on purpose.
      // https://oxc.rs/docs/guide/usage/linter/rules/eslint/no-control-regex.html
      "eslint/no-control-regex": "off",

      // `then` is Environments' option for what runs after a deploy, which every ci.ts names. 3
      // findings.
      // https://oxc.rs/docs/guide/usage/linter/rules/unicorn/no-thenable.html
      "unicorn/no-thenable": "off",

      // The CLI's commands fail with plain Errors, which main.ts prints before it exits. 9 findings,
      // 3 of them in tests.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/global-error-in-effect-failure.md
      "effecttsgo/global-error-in-effect-failure": "off",

      // Default sorts of `[key, value]` entries order what Calder hashes into task keys. A
      // comparator that orders any pair differently changes those keys and drops every cached
      // result. 10 findings.
      // https://oxc.rs/docs/guide/usage/linter/rules/typescript/require-array-sort-compare.html
      "typescript/require-array-sort-compare": "off",

      // Fields of JSON lines from Nix and Bun, and errors in log messages, which `String()` and
      // template literals print as they come. 8 and 8 findings.
      // https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-base-to-string.html
      "typescript/no-base-to-string": "off",
      // https://oxc.rs/docs/guide/usage/linter/rules/typescript/restrict-template-expressions.html
      "typescript/restrict-template-expressions": "off",

      // Each of the 3 loops ends when something else in its condition changes: a map of running
      // builds, a directory walked upwards, a file another process writes.
      // https://oxc.rs/docs/guide/usage/linter/rules/eslint/no-unmodified-loop-condition.html
      "eslint/no-unmodified-loop-condition": "off",

      // Callbacks that Bun or a Worker calls outside any fiber log or reset state through
      // `Effect.runFork`. 2 findings.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/run-effect-inside-effect.md
      "effecttsgo/run-effect-inside-effect": "off",

      // The 4 catch errors whose tags and reasons span several error types at once, such as every
      // failure of a flake's evaluation but TooLarge, which `catchTag` can't name.
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/effect/rules/no-manual-effect-error-tag.ts
      "anti-slop-effect/no-manual-effect-error-tag": "off",

      // Resolve.ts's nested generator returns early, so it can't be inlined. 1 finding, and 1 of
      // `try`/`catch` around the lock file's exclusive create, which retries on EEXIST, and 1 of a
      // `catch` that keeps the parse error as it is for the step's message.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/nested-effect-gen-yield.md
      "effecttsgo/nested-effect-gen-yield": "off",
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/try-catch-in-effect-gen.md
      "effecttsgo/try-catch-in-effect-gen": "off",
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/unknown-in-effect-catch.md
      "effecttsgo/unknown-in-effect-catch": "off",
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/unnecessary-pipe-chain.md
      "effecttsgo/unnecessary-pipe-chain": "off",

      // `stopped` checks for a key across the union of a job's outcomes, and test fixtures print
      // whatever JSON they are given. 5 findings, 4 in tests.
      // https://github.com/dmmulroy/anti-slop/blob/13909c9/src/rules/no-object-parameters.ts
      "anti-slop/no-object-parameters": "off",

      // It flags a Worker's `postMessage`, which takes no target origin. 1 finding.
      // https://oxc.rs/docs/guide/usage/linter/rules/unicorn/require-post-message-target-origin.html
      "unicorn/require-post-message-target-origin": "off",

      // `Web.verify` returns the payload its signature vouches for, typed by its caller
      // (`verify<Session>`), and `manual`'s overload keeps its inputs' literal type. 2 findings, and
      // 2 in core/test/types.ts, where `Equal`'s type parameters compare types exactly.
      // https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-unnecessary-type-parameters.html
      "typescript/no-unnecessary-type-parameters": "off",

      // Catchup's `make` returns the sweep for the layer to run on a schedule, and tests return the
      // Effect the harness runs once a run reaches it. 1 finding and 4 in tests.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/return-effect-in-gen.md
      "effecttsgo/return-effect-in-gen": "off",

      // A brand changes the error classes' types, and the worker protocol builds them from JSON.
      // 15 findings.
      // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/schema-class-missing-brand.md
      "effecttsgo/schema-class-missing-brand": "off",
    },
    overrides: [
      {
        // `Step<any, any, any, any, any>` stands for every step, and conditional types `infer` one
        // parameter against it. `unknown` or `never` there fails on the parameters' variance. 115
        // findings.
        // https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-explicit-any.html
        files: ["packages/core/src/**", "packages/std/src/**"],
        rules: { "typescript/no-explicit-any": "off" },
      },
      {
        // Calder's sources run on Bun, which rejects the `#/` subpath imports that Node accepts (Bun
        // 1.4.5 too). Once Bun resolves them, the 63 imports in src move to `#/` like the tests'.
        // https://oxc.rs/docs/guide/usage/linter/rules/import/no-relative-parent-imports.html
        files: ["packages/*/src/**", "packages/calder/test/bun/**"],
        rules: { "import/no-relative-parent-imports": "off" },
      },
      {
        // The worker hands its environment to Nix and git and sets variables for them, main.ts reads
        // the variables its systemd units set, and tests set them for the processes they start. 94
        // findings, 53 in tests.
        // https://oxc.rs/docs/guide/usage/linter/rules/node/no-process-env.html
        files: ["packages/calder/**", "packages/ui/mock/**", tests],
        rules: { "node/no-process-env": "off" },
      },
      {
        // `cmd` and Alchemy's options fail where a ci.ts defines its steps, outside any Effect, and
        // the tests narrow a step's definition by throwing. 6 findings and 15 in tests.
        // https://github.com/HaukeSchnau/nix-infra-modules/blob/main/packages/oxlint/src/rules/no-throwing-errors.ts
        files: ["packages/core/src/Cmd.ts", "packages/std/src/Alchemy.ts", tests],
        rules: { "schnau/no-throwing-errors": "off" },
      },
      {
        // The worker runs each project's own steps and layer, whose error and service types it
        // can't know, and so does a test that runs a planned step's body. 2 and 1 findings.
        // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/unsafe-effect-type-assertion.md
        files: ["packages/calder/src/worker/Steps.ts", "packages/std/test/project.test.ts"],
        rules: { "effecttsgo/unsafe-effect-type-assertion": "off" },
      },
      {
        // Vite's default build target still includes browsers without `toSorted` and `toReversed`
        // (Firefox before 115), and the website ships as it is. The UI and the website sort fresh
        // arrays in place.
        // https://oxc.rs/docs/guide/usage/linter/rules/unicorn/no-array-sort.html
        files: ["packages/ui/src/**", "site/**"],
        rules: { "unicorn/no-array-sort": "off", "unicorn/no-array-reverse": "off" },
      },
      {
        files: ["packages/ui/src/**"],
        rules: {
          // The UI's components keep their own state and effects, 53 hook calls in all. Moving
          // them into custom hooks restructures every view.
          // https://github.com/HaukeSchnau/nix-infra-modules/blob/main/packages/oxlint/src/rules/no-ad-hoc-state-or-effects.ts
          "schnau/no-ad-hoc-state-or-effects": "off",

          // The command palette and the segmented controls follow ARIA's listbox, dialog and group
          // patterns on styled divs and spans. Native elements change their layout, which needs a
          // pass with screenshots. 7, 3, 3 and 2 findings.
          // https://oxc.rs/docs/guide/usage/linter/rules/jsx_a11y/prefer-tag-over-role.html
          "jsx-a11y/prefer-tag-over-role": "off",
          // https://oxc.rs/docs/guide/usage/linter/rules/jsx_a11y/no-static-element-interactions.html
          "jsx-a11y/no-static-element-interactions": "off",
          // https://oxc.rs/docs/guide/usage/linter/rules/jsx_a11y/click-events-have-key-events.html
          "jsx-a11y/click-events-have-key-events": "off",
          // https://oxc.rs/docs/guide/usage/linter/rules/jsx_a11y/no-noninteractive-element-to-interactive-role.html
          "jsx-a11y/no-noninteractive-element-to-interactive-role": "off",

          // Effects that follow the end of a log list on purpose re-run when its length changes,
          // and the graph's layout is memoized by its shape, not by each step's status. 6, 4 and 3
          // findings.
          // https://oxc.rs/docs/guide/usage/linter/rules/react/exhaustive-effect-dependencies.html
          "react/exhaustive-effect-dependencies": "off",
          // https://oxc.rs/docs/guide/usage/linter/rules/react/memo-dependencies.html
          "react/memo-dependencies": "off",
          // https://oxc.rs/docs/guide/usage/linter/rules/react/use-memo.html
          "react/use-memo": "off",

          // Log lines and chart bars have no id: the lists only grow, so the index is the identity.
          // 5 findings.
          // https://oxc.rs/docs/guide/usage/linter/rules/react/no-array-index-key.html
          "react/no-array-index-key": "off",
        },
      },
      {
        // `Kv`'s rows are `[label, value]` pairs, which jsx-key reads as a list of elements. `Kv`
        // keys each row by its label. 18 findings.
        // https://oxc.rs/docs/guide/usage/linter/rules/react/jsx-key.html
        files: ["packages/ui/src/run.tsx"],
        rules: { "react/jsx-key": "off" },
      },
      {
        files: [tests],
        rules: {
          // The controller's and worker's tests run real processes, sockets and SQLite on the real
          // clock, poll for the state they wait for, and give the tests that run Nix more time.
          // Moving them to the TestClock and events rewrites the harness. 30, 19 and 7 findings.
          // https://github.com/HaukeSchnau/nix-infra-modules/blob/main/packages/oxlint/src/rules/no-real-time-wait-in-tests.ts
          "schnau/no-real-time-wait-in-tests": "off",
          // https://github.com/HaukeSchnau/nix-infra-modules/blob/main/packages/oxlint/src/rules/no-wall-clock-in-tests.ts
          "schnau/no-wall-clock-in-tests": "off",
          // https://github.com/HaukeSchnau/nix-infra-modules/blob/main/packages/oxlint/src/rules/no-test-timeout-or-unreasoned-skip.ts
          "schnau/no-test-timeout-or-unreasoned-skip": "off",

          // An Action's body is a generator even when it yields nothing, and core/test/types.ts
          // holds statements that exist for the type errors they produce. 3 and 1 findings.
          // https://oxc.rs/docs/guide/usage/linter/rules/eslint/require-yield.html
          "eslint/require-yield": "off",
          // https://oxc.rs/docs/guide/usage/linter/rules/eslint/no-unused-expressions.html
          "eslint/no-unused-expressions": "off",
          // A stub service method dies when called. 1 finding.
          // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/lazy-effect.md
          "effecttsgo/lazy-effect": "off",
          // The second provide supplies the capture layer to the first one's construction. 1
          // finding.
          // https://github.com/Effect-TS/tsgo/blob/main/docs/rules/multiple-effect-provide.md
          "effecttsgo/multiple-effect-provide": "off",
        },
      },
    ],
  },
});
