# The sandbox of a Calder worker unit of `pool`, on the controller's host (controller.nix) and on an
# agent's that starts its jobs in units (`calder agent --units`, agent.nix): the pool's own user, and
# for pull requests no network but the egress proxy's socket. `state` is what it gets of its project's
# state (project-state.nix); `slice` is the one every job shares, and `private` the directory with every
# job's own, of which it sees only `own`.
#
# `memory` is what an agent's jobs may hold together (agent.nix `memory`). The controller may give one
# job all of it, so each job's unit may grow to it, and is killed 1 GiB past it, as the fixed limits
# below are; a slice above may cap it sooner. At the fixed 6G, t3code's `static` (7.5 GiB) swapped into
# its 30-minute timeout on dev-hauke, whose agent offers 7.5 GiB (5 Dec).
#
# Without `limits`, a job's unit has no memory limit of its own: the host admits jobs by its free memory
# (agent.nix and controller.nix `headroom`), and one may grow into whatever is free. It still swaps at most
# 1 GiB, so a runaway job meets the OOM killer, which kills jobs first (OOMScoreAdjust below), instead of
# pushing the host into swap: tower has 32 GiB of it on disk. `memory` then only sizes the job's
# evaluator, which an agent derives from its `reach` (agent.nix).
{
  pkgs,
  pool,
  state,
  private,
  own,
  slice ? "calder-jobs.slice",
  memory ? null,
  limits ? true,
}:
let
  # Pull requests', a fork's or a same repository's; the trusted pool and the default branch's have the network.
  sandboxed = builtins.elem pool [
    "pr"
    "fork"
  ];
  # An evaluator stops at 80% of MemoryHigh and a new one goes on; a large flake's pull requests evaluate
  # in calder-job-pr-large@ (a project's largeEvaluations). At 3.5G a pull request's desktop build of an
  # Electron app thrashed for 30 minutes (61 GB read from disk, 1.5 minutes of CPU).
  memoryLimits =
    if !limits then
      {
        MemorySwapMax = "1G";
        # Its evaluator still stops at 80% of this and goes on in a new one (worker/Resolve.ts
        # `jobMemory`), as at a capped unit's MemoryHigh; 7G is the large units' MemoryHigh.
        Environment = "CALDER_JOB_MEMORY=${
          toString (if memory != null then memory else 7 * 1024 * 1024 * 1024)
        }";
      }
    else
      {
        MemoryHigh =
          if memory != null then
            memory
          else if sandboxed then
            "6G"
          else
            "7G";
        MemoryMax =
          if memory != null then
            memory + 1024 * 1024 * 1024
          else if sandboxed then
            "7G"
          else
            "8G";
        MemorySwapMax = "1G";
      };
in
memoryLimits
// {
  User = "calder-${pool}";
  Group = "calder-${pool}";
  KillMode = "control-group";
  TimeoutStopSec = 30;
  RuntimeMaxSec = "4h";
  # All jobs share one slice, which the host sizes.
  Slice = slice;
  # The kernel's OOM killer takes a job before anyone's session, which an agent like T3 runs at 800.
  # A job that died on an agent runs again on the controller (Runs.ts `attempt`).
  OOMScoreAdjust = 1000;
  # Trusted jobs are mostly default-branch runs, whose evaluations and deploys every change waits
  # for; pull requests' jobs yield to them.
  CPUWeight = if sandboxed then 20 else 100;
  IOWeight = 10;
  Nice = 10;
  NoNewPrivileges = true;
  # Pull requests reach the network only through the egress allowlist.
  PrivateNetwork = sandboxed;
  PrivateTmp = true;
  # Shared memory outlives a job as files in /tmp do.
  PrivateIPC = true;
  # A job sees only its own processes. Every job of a pool runs as the pool's user, which may read
  # another job's files, its token included, through /proc/<pid>/root. The units start the worker
  # under tini, the namespace's PID 1, which reaps the processes a step orphaned and passes a stop's
  # SIGTERM on; a worker as PID 1 would leave them as zombies, which keep its wait for a step's process
  # group going until it gives up.
  PrivatePIDs = true;
  ProtectHome = true;
  ProtectSystem = "strict";
  # Of what its pool's user may read, only the job's own: other jobs' tokens are beside its own, and other
  # projects' homes and workspaces beside its project's.
  TemporaryFileSystem = [
    "${private}:ro"
    "/dev/shm:mode=1777"
  ]
  ++ state.service.TemporaryFileSystem;
  BindReadOnlyPaths = [ own ] ++ state.service.BindReadOnlyPaths;
  inherit (state.service) BindPaths;
}
// pkgs.lib.optionalAttrs sandboxed {
  # With only loopback, Chromium reports `navigator.onLine` false, though the egress proxy reaches the
  # web, and an offline-first app under test never syncs. A dummy link that is up makes it report
  # online; it has only its own link-local address and no route out. `!` runs it as root inside the
  # unit's network namespace.
  ExecStartPre = [
    "!${pkgs.iproute2}/bin/ip link add sandbox0 type dummy"
    "!${pkgs.iproute2}/bin/ip link set sandbox0 up"
  ];
}
