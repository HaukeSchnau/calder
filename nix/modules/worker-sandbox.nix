# The sandbox of a Calder worker unit of `pool`, on the controller's host (controller.nix) and on an
# agent's that starts its jobs in units (`calder agent --units`, agent.nix): the pool's own user, and
# for pull requests no network but the egress proxy's socket. `writable` are the pool's home and
# workspaces; `slice` is the one every job shares.
{
  pool,
  writable,
  slice ? "calder-jobs.slice",
}:
let
  # Pull requests', a fork's or a same repository's; the trusted pool and the default branch's have the network.
  sandboxed = builtins.elem pool [
    "pr"
    "fork"
  ];
in
{
  User = "calder-${pool}";
  Group = "calder-${pool}";
  KillMode = "control-group";
  TimeoutStopSec = 30;
  RuntimeMaxSec = "4h";
  # All jobs share one slice, which the host sizes. An evaluator stops at 80% of MemoryHigh and a new
  # one goes on; a large flake's pull requests evaluate in calder-job-pr-large@ (a project's
  # largeEvaluations). At 3.5G a pull request's desktop build of an Electron app thrashed for 30
  # minutes (61 GB read from disk, 1.5 minutes of CPU).
  Slice = slice;
  MemoryHigh = if sandboxed then "6G" else "7G";
  MemoryMax = if sandboxed then "7G" else "8G";
  MemorySwapMax = "1G";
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
  ProtectHome = true;
  ProtectSystem = "strict";
  ReadWritePaths = writable;
}
