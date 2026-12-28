# NixOS and darwin modules

Calder's flake exports what runs Calder on a host. Your own settings, such as addresses, secrets'
files, slot counts and ids, go in the modules' options; nothing in them names a particular fleet.

| Output                       | Option                        | Runs                                                                                                                                                                                                                          |
| ---------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nixosModules.controller`    | `services.calder.controller`  | The controller (`calder.service`), its worker template units `calder-job-<pool>@`, their users, polkit rule and state under `/var/lib/calder`; with `retention.enable`, the daily workspace retention                         |
| `nixosModules.agent`         | `services.calder.agent`       | An agent (`calder agent --units`) that starts each job in this host's `calder-job-<pool>@` unit, sandboxed like the controller's, with an hourly retention per project, and with `deploys` switches this host for Deploy.host |
| `nixosModules.switch`        | `services.calder.switch`      | `calder-switch <system>`, which a deploying agent passes as `--switch`; the agent module imports it                                                                                                                           |
| `nixosModules.rollbackDrill` |                               | A unit that fails, for a drill system whose deploy must go back                                                                                                                                                               |
| `darwinModules.deployAgent`  | `services.calder.deployAgent` | An agent that only deploys this Mac, in the primary user's launchd domain                                                                                                                                                     |
| `darwinModules.switch`       | `services.calder.switch`      | The Mac's `calder-switch`: a root launchd daemon takes the system from a queue only `user` may write                                                                                                                          |
| `darwinModules.linuxVm`      | `services.calder.linuxVm`     | An aarch64-linux NixOS guest whose agent takes the controller's Linux jobs while the Mac has room (linux-vm-governor.py)                                                                                                      |
| `lib.agentFollow`            |                               | `calder-agent-follow`, which starts an agent on the controller's Calder (below)                                                                                                                                               |
| `lib.alerts`                 |                               | vmalert rule groups: `logs` for VictoriaLogs, `metrics` for the controller's gauges                                                                                                                                           |

## Controller

The controller holds every secret and runs no user code. Planning, tasks and actions run as
`calder-pr` (same-repo pull requests), `calder-fork`, `calder-trusted` (pushes, schedules, manual
runs) or `calder-default-branch` in template units, and polkit lets `calder` start and stop those
units only. Pull-request workers run with `PrivateNetwork=yes` and reach the network only through
the controller's egress proxy, which allows `egress.allow` on public addresses and
`egress.allowPrivate` on any. A project's `reach` names the hosts its pull requests' preview tasks may
reach on any address over HTTPS, through an agent's proxy only (Task `reach`).

```nix
{
  imports = [ calder.nixosModules.controller ];
  services.calder.controller = {
    enable = true;
    port = 18110;
    url = "https://ci.example.org";
    publicUrl = "https://calder.example.org/app";
    web = { port = 18111; pds = "https://pds.example.org"; users = [ "did:plc:…" ]; };
    gitea = { url = "https://git.example.org"; tokenFile = "/run/secrets/gitea-token"; webhookSecretFile = "/run/secrets/webhook"; };
    promotionTokenFile = "/run/secrets/promotion-token";
    agentKeyFile = "/run/secrets/agent-key";
    owners = [ "alice" ];
    cache.url = "https://cache.example.org";
    slots = { plans = 2; builds = 2; tasks = 2; actions = 4; };
    projects.app = { repo = "alice/app"; defaultBranch = "main"; secrets.cloudflare = "cloudflare-env"; };
    secretFiles.cloudflare-env = "/run/secrets/cloudflare-env";
  };
}
```

The module opens no port and serves no website: put a proxy in front of `web.port` at `publicUrl`,
let agents reach `port`, and serve `agentsDir` (below). A switch restarts the controller after
activation. The next controller takes over the plans, actions and agents' jobs that run, and what
nobody adopts starts over, such as a push's plan that only reads ci.ts. `idle` exits 0 while a
restart would cut nothing off, so a host can hold the restart until then. `ids` fixes the users' and
groups' ids, so the state keeps its owners on a new system.

`operator.tokenFile` holds the token that `calder merge`, `check`, `trigger`, `rerun`, `cancel` and
`audit` carry. Put the same token into `~/.config/calder/token` of the users who run them, readable by
them alone. `operator.calls = "log"` only writes a line per call without it, which starts with
`operator call`.

Each pool keeps a home and workspaces for each project, in `projects/<pool>/<project>/` of the state
directory, on agents of `/var/lib/calder-jobs`. A job's unit has its project's two at the paths of the
pool's own, `home/<pool>` and `workspaces/<pool>`, and sees no other project's (project-state.nix). Its shared
memory is its own too. A project's first job on a host starts with empty caches. `home/<pool>` and
`workspaces/<pool>` themselves serve jobs of a controller or an agent from before this, until it restarts. Nothing
cleans them up on an agent's host any more, so delete what is in them once every job there started after it.

On the controller's host a job sees nothing else of the state directory but the mirrors of its own project and of its
flake's inputs, which the controller lists beside the job's token (`<job>.mirrors`), and its project's extracted
pipelines, both read-only.

Workers take a shared lease (`flock --shared /run/lock/calder-workspaces.lock`) while retention is
on. Retention removes generated slots and dependency snapshots unused for seven days, by their
modification time, which the worker sets whenever a job opens a slot. It takes the exclusive lease
without waiting and skips while workers are busy.

## Agents follow the controller

Agents run the controller's Calder, not their own host's, since a worker evaluates `ci.ts` with its
agent's SDK. The controller writes `agentsDir/agents.json`, the store paths of `agentPackages` by
system, when it starts; serve it at the URL agents' `agentsUrl` names, and publish those paths to a
binary cache agents substitute from. An agent starts through `calder-agent-follow run`, which
fetches its platform's path, or starts `package` while it can't. Every 30 seconds
`calder-agent-follow check` restarts the agent onto a new build once no job runs.

## Agents and deploys

A NixOS agent with `slots > 0` creates the pools' users (`poolIds` fixes their ids, such as the
controller's), runs each job in its pool's unit below `<slice>-jobs`, and keeps the agent, Nix's
build users and trusted jobs off the host's own addresses and private networks with iptables, apart
from `firewall.allowedIPv6Networks`. With `memory`, the controller gives it a job only while the job's
expected peak fits beside the running jobs' (`each` for a job it knows nothing of), so `slots` can be
higher than the largest jobs would allow. With `headroom` as well, it reports its host's free memory and
memory pressure, the controller gives it a job beside others only while the host has room for it, and `reach`
places jobs; its jobs then run in their pool's uncapped unit, which the module defines beside the capped one
that an older Calder starts. The controller's `headroom` does the same for its own jobs. `memoryGate` offers only the slots whose jobs fit beside a reserve (agent-slots.py). With `slots = 0` and `deploys.enable` it only deploys the host. With
`builds`, it also takes that many of the controller's builds of its platform at once, in its jobs' units,
which the host's Nix daemon builds outside the jobs' slice, and `publish`, the host's command that puts
paths into the binary cache, publishes their outputs; it runs as the agent's user. With `buildMinFree`,
it skips new builds while `/nix/store` has fewer free bytes than that, leaving running builds, normal
jobs, evaluations and deploys unaffected until space returns. With `reservedBuildMinFree` set lower than
`buildMinFree`, controller Nix builds that hold a reservation on the host still run down to that floor.

Its retention (`retention`, on by default) runs hourly for each project in each pool, as the pool's user in a unit
that sees the project's home and workspaces alone (`calder-jobs-retention-<pool>@<project>`), at an instant no job
of the project runs: each job holds a shared lock on its project's workspaces and retention takes it alone, so a
job that starts meanwhile waits for it. It takes one project after the other, and those in use wait up to 12 hours
for such an instant without holding up the rest. It
removes the slots no job opened for `retention.days` (3), each project's slots past `retention.keep`
(the agent's `slots`, which the controller numbers each agent's jobs within), the pipelines extracted (`.revs`) longer
ago, the projects left without a slot, the shell and derivation roots of jobs that died, then the pnpm store's
files no slot links any more, and every `retention.homeDays` (7) empties the project's home, which
holds only caches. Slots are most of the space, through the store their `node_modules` link
into: on 2026-12-04 a slot was either opened again within two days or not for four or more.

A deploy takes the host's deploy lease, realises the system, switches through `calder-switch` and
goes back to the system the host ran unless the step's probes pass. A switch leaves a NixOS agent
running (`restartIfChanged = false`); `idle` says when restarting it onto new settings cuts off no
job. On a Mac the agent's plist names a fixed start script, so a switch leaves it running too; its
`start`, `started` and `idle` say when it runs an outdated script and may restart.

## Checks

`checks.<system>.calder-agent-retention`, `calder-agent-slots`, `calder-linux-vm` and `calder-workspace-retention` run the
helpers' unit tests. `checks.x86_64-linux.calder-switch` boots a VM whose agent user switches through
`calder-switch` and back, and `calder-job-sandbox` one whose job reads its own token and no other job's
of its pool, has its own project's home, workspaces and shared memory and no other's, and whose pull request's job has a link up beside loopback but no route out. `calder-agent-sandbox` boots one of an agent's host, where a job's unit and a project's
retention see that project's files alone. All three need KVM.
