import { Calder, Files, Flake, Nix, On, Step, Task, cmd } from "@calder-ci/core";
import { Bun, Project, Vitest } from "@calder-ci/std";
import { flake } from "./flake.ts";

const shell = flake.devShells.default;
const install = Bun.install({ shell });
const tests = ["packages/*/test/**/*.test.ts"];
// Both runtimes shard the suite. Each shard otherwise starts enough workers to fill the host.
const workers = ["--maxWorkers", "2"];

/**
 * The VM tests (nix/modules/checks.nix) boot a VM, which needs KVM: the controller sends x86_64-linux
 * builds to a builder that has it. Only x86_64-linux has them, so they stay out of the controller's
 * system's checks, where a `calder gen` on x86_64-linux would list them.
 */
const vmTests = ["calder-switch", "calder-job-sandbox"];
const checks = Object.fromEntries(
  Object.entries(flake.checks).filter(([name]) => name !== "package" && !vmTests.includes(name)),
);

const calder = Nix.build(flake.checks.package, { name: "package" });

/**
 * The flake's checks build the package and the website, which a host deploys with the controller, and
 * test the modules' helpers. `vp test` runs file by file: a test file runs again only when it,
 * something it imports, the Vite+ config or a tsconfig changed.
 */
const standard = Project.standard({
  flake: { ...flake, checks },
  checks: [
    calder,
    ...vmTests.map((name) => Nix.build(Flake.attr(`checks.x86_64-linux.${name}`), { name })),
    // `test` runs vitest on Node and `test-bun` on the Bun that Calder runs on, with the same keys.
    // `bun --bun vp` would also put Bun on PATH as `node`, which std's scripts run in projects' shells.
    Vitest.files({
      name: "test-bun",
      shell,
      setup: install,
      tests,
      shards: 2,
      inputs: Files.union(
        Files.imports("vite.config.ts"),
        Files.optional(Files.glob("**/tsconfig*.json")),
      ),
      vitest: ["bun", "--bun", "node_modules/.bin/vp", "test"],
      args: ["--passWithNoTests", ...workers],
    }),
  ],
  vp: { shell, setup: install, test: { tests, shards: 2, args: workers } },
});

/** What main's runs check. */
const checked = standard.rules.flatMap((rule) =>
  rule.trigger._tag === "Push" ? rule.targets : [],
);

/**
 * Puts a merge into production: starts fleet's run that moves its flake.lock to main's newest commit that
 * passed, in a pull request Calder merges once fleet's checks pass (fleet's scripts/bump-calder). It doesn't
 * follow that run, which needs one of the controller's task slots as this step does.
 */
const goLive = Task.make("go-live", {
  run: cmd`${calder}/bin/calder trigger fleet --background --inputs ${JSON.stringify({ bump: "calder" })}`,
  after: checked,
  reuse: "never",
  offload: false,
}).pipe(Step.timeout("5 minutes"));

export default Calder.project({ rules: [...standard.rules, On.push("main", [goLive])] });
