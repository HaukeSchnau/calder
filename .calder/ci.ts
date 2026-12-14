import { Flake, Nix } from "@calder-ci/core";
import { Pnpm, Project } from "@calder-ci/std";
import { flake } from "./flake.ts";

const shell = flake.devShells.default;

/**
 * The VM tests (nix/modules/checks.nix) boot a VM, which needs KVM: the controller sends x86_64-linux
 * builds to a builder that has it. Only x86_64-linux has them, so they stay out of the controller's
 * system's checks, where a `calder gen` on x86_64-linux would list them.
 */
const vmTests = ["calder-switch", "calder-job-sandbox"];
const checks = Object.fromEntries(
  Object.entries(flake.checks).filter(([name]) => !vmTests.includes(name)),
);

/**
 * The flake's checks build the package and the website, which a host deploys with the controller, and
 * test the modules' helpers. `vp test` runs file by file: a test file runs again only when it,
 * something it imports, the Vite+ config or a tsconfig changed.
 */
export default Project.standard({
  flake: { ...flake, checks },
  checks: vmTests.map((name) => Nix.build(Flake.attr(`checks.x86_64-linux.${name}`), { name })),
  vp: {
    shell,
    setup: Pnpm.install({ shell }),
    test: { tests: ["packages/*/test/**/*.test.ts"], shards: 2 },
  },
});
