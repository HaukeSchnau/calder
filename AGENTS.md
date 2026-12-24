# Calder

The README explains how Calder works. These are the traps agents walked into anyway.

## Three ways to hurt yourself

1. **Calling a merged change live, or merging one that isn't ready to be.** A merge goes to production by itself:
   main's step `go-live` has fleet bump its `flake.lock` in a pull request that merges once fleet's checks pass
   (fleet's `services/calder/README.md`). Expect half an hour to an hour, and more when `nix/modules` changed, which
   rebuilds every host. One bump goes at a time. Fleet's main run then restarts the controller as it switches
   srv-2, and agents move to the new build only after it. A restart takes
   over the plans, actions and agents' jobs that run, but a push's plan that only reads ci.ts, the nightly audit
   and merges' generate jobs start over, and a deploy whose agent stays away for 30 minutes is lost. srv-2 goes
   back when the controller doesn't come up, onto the database the new one migrated, so a migration may only add:
   drop or rename what the version before reads in a later one. A change that needs one in fleet, such as a
   new option, waits red until a pull request there bumps `calder` and `calder-controller` with it. A restart by
   hand for a security fix that can't wait still needs a window from Hauke. Before you call a change live, read
   the controller's pid on srv-2 with `systemctl show calder -p MainPID --value` and check that its
   `/proc/<pid>/cmdline` names the store path in `systemctl show calder -p ExecStart --value`.
2. **Taking a green run or a typecheck as proof of a controller or `std` change.** The deployed controller plans
   and drives Calder's run of your pull request, so the run proves the tests and flake checks, not the new
   behavior. A `ci.ts` that typechecks against your workspace's `std` still runs under the deployed one until the
   controller restarts. A `std` older than Calder #228 drops an option it doesn't know without an error;
   since then the plan fails, naming the option and the Calder build that planned. After the restart,
   read the step's command in `calder logs <run> <step>`.
3. **Designing for hardware Hauke doesn't have.** He isn't getting another box, so Calder has to get faster on the
   machines the fleet has. srv-2 deploys through Calder like every other host, and he refused keeping it manual as
   a workaround. Calder still deploys mbp, but a sleeping or absent laptop must never hold up a run.

## Dependencies

- Vite+ bundles Vite and Vitest, so `vite` and `vitest` follow its release (the catalog and `overrides` in
  `package.json`): the UI's build, `@effect/vitest` and `vp` resolve the same copies. The Vitest override keeps
  `@effect/vitest` on the version bundled with Vite+.
- The tests run on Node and on Bun (`bun run test`, and `test` and `test-bun` in CI). The Bun pass runs
  `bun --bun node_modules/.bin/vp`, not `bun --bun vp`: through `bun run`, Bun puts itself on PATH as
  `node`, and std's scripts, which run `node -e` in projects' shells, then run on Bun. Bun as `node` drops
  the first argument after `-e`'s script (1.4.4).
