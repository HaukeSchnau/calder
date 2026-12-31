# Calder

CI/CD for Hauke's fleet. Pipelines are Effect TypeScript in `.calder/ci.ts`, Nix decides what needs
building, and every task result is keyed by the git trees it read, so identical work is reused
across pull requests and revisions.

## A pipeline

Most projects run the standard pipeline, which `calder gen` writes into a repository without one:

```ts
// .calder/ci.ts
import { Step, Task, cmd } from "@calder-ci/core";
import { Bun, Project } from "@calder-ci/std";
import { flake } from "./flake.ts";

const shell = flake.devShells.ci;
const install = Bun.install({ shell });

const qa = Task.make("qa", { shell, setup: install, run: cmd`just qa` }).pipe(
  Step.timeout("30 minutes"),
);

export default Project.standard({ flake, checks: [qa] });
```

Calder reads only the default export and finds the steps by following the rules, so steps need no `export`. A
step or rule given an option this Calder doesn't know fails the plan with the option's name and the
Calder build that planned, since the controller may run an older Calder than the one a `ci.ts` was written
for and would otherwise run the step without it.

Every flake check is a step, plus `checks`. Pull requests run them and build `packages.projectRelease`;
the default branch reuses identical results (also from same-repo pull requests) and promotes the release
once every check passed. `release` builds it for the controller's system. Hosts of other systems need
`releaseSystems: ["aarch64-darwin", "x86_64-linux"]`: each listed system gets a build of
`packages.<system>.projectRelease` named `release-<system>`, which Nix sends to a remote builder of that
system. `release` always builds the controller's system, so listing it is allowed but redundant: its
`release-<system>` builds the same derivation, and the promotion deploys `release`. Pull requests build them all, and the promotion gives each host the release of the system its
`/health` reports. A host whose system has none fails the promotion before any host is deployed. The
binary cache keeps the controller's system's release pinned as `<project>` and another system's as
`<project>-<system>`. With `placement`, an Alchemy stack with the release's `Fleet.Placement` (`@schnau/fleet`: its hostname, secret bindings and limits on its host, within the grant the host's configuration gives it), the default branch deploys that stack before the promotion. The stack reads the project's token from `FLEET_TOKEN_FILE` when its `secrets` map it to `placement-token`, which Calder derives for every project when the controller has a `placementKeyFile` and gives only to runs of the default branch. `afterDeploy` adds steps that run after the release is live. With `planDeploys: true`, a same-repo pull request also runs `placement-plan`, `alchemy plan` of the placement's production stage, which changes nothing, so a pull request whose deploy can't work fails before it merges; `Environments.project` and `Project.alchemy` take it too and plan each stage that pushes to the default branch deploy (`plan-<stage>`). It is off by default, since the plan reads the secrets the deploy reads, and a pull request's run would have to get them too: a placement's plan needs a `placement-token` in the project's own `secrets`. A pipeline beyond
that is a `Calder.project({ rules: [...] })` of the steps below (see `@calder-ci/std` `Project.ts`).

- **build** (`Nix.build`): a derivation of the repository's flake. Its value is the output path.
  Builds for another system than the controller's, which Nix sends to remote builders, take build
  slots of their own per system, as many per builder host of it (`/etc/nix/machines`) as the
  controller has, so a remote builder that admits nothing stalls only its system's builds.
  An agent with `--evaluations n` runs up to `n` build evaluations beside its `--slots`, each only while its host's memory has
  room for it; without it they take slots. An evaluation holds up to 5.25 GiB for minutes and one or two cores: on 25 Dec
  three of them held three of dev-hauke's four slots, while steps of seconds waited for 26 minutes.
  An agent with `--builds n` builds too: up to `n` builds of its platform at once, beside its `--slots`,
  since its host's Nix daemon builds them outside the jobs' units and `--memory`. With
  `--extra-build-memory <bytes>` it runs up to `n` more, each as a job: once no waiting job goes first, while
  one of its `--slots` is free and the bytes fit, both of which the build holds until it ends. A build of another
  system than the controller's waits for such an agent while one that takes its run's pool is connected,
  rather than for a slot here, from which Nix would send it to the same hosts through this host's store.
  One of the controller's system goes to such an agent while one has a free build slot, and waits here
  otherwise. The agent's Nix substitutes the derivation from the binary cache, into which the controller
  copies it with its closure when the agent's store lacks it, and after the build the agent's `--publish
  <command>`, such as fleet's `nix-cache-publish`, puts the outputs there. The step passes once the cache
  serves the output, which later steps read it from, here or on other hosts. What goes wrong on the agent
  other than the build itself, such as an agent that went away, a derivation it couldn't get, a system
  feature none of its host's builders has, a publish that failed or a cache that lacks the output after
  all, builds it here instead. A build with `reserve` stays here, since Nix picks its builder, and so does
  every build while the controller has no `cache.publish`.
  `reserve: { agent, memory }` is for a build that holds much memory on the host Nix builds it on, which
  an agent with `--memory` shares with its jobs, such as fleet's rebuild drill, whose VMs lock 5 GiB of
  dev-hauke's memory. Once it has its slot, the build waits until `memory` bytes fit beside the agent's
  jobs and earlier reserves (`calder status` says how much is held, by whom and what waits ahead), and
  while it runs the agent takes only jobs that fit beside it. Other builds take its slot while it waits,
  and once its memory fits it has its slot back at once, even past the pool's capacity: on 11 Dec four
  drills that took turns on one agent held all of fleet's x86_64-linux build slots for hours. While a reserve waits, the agent takes no
  job that would leave too little for it, and two reserves that don't fit together take turns. An
  evaluation may hold more than it reserved: on 4 Dec dev-hauke's evaluator was OOM-killed five times beside
  the drill's VMs. On an agent with `--headroom`, a reserve and an evaluation run side by side while the
  host's memory has room for all of both, the evaluation counted with all its evaluators may take. When they
  don't both fit, the one that asked first goes first, and a background evaluation gives way. Elsewhere
  nothing counts both, such as for an evaluator agent (`--evaluator`) on the host: once its memory fits, a
  reserve also waits for the evaluations running on the agent's host (agents send their hostname) and those
  that asked before it, and that host's agents start no later one until the reserve is released.
  Evaluations waiting for them keep waiting meanwhile instead of moving to the controller. Nix, not Calder, picks the builder, so a build with
  `reserve` must be one only the agent's host takes, such as one that requires a system feature only that
  builder offers.
  `prefer: "tower"` names the agent that should build it, such as fleet's build of the tower's own system,
  which dev-hauke built 13 times on 24 Dec, though only the tower keeps it. While that agent is connected and takes builds, the build
  waits up to 30 minutes for one of its build slots, then goes to any agent that builds its system. An agent
  that is away or refuses builds isn't waited for.
  A build that fails because Nix couldn't reach or use a builder or its store, such as a remote builder
  whose SSH connection failed or dropped in the middle of the build (Nix then says its daemon disconnected,
  and the build hook exits 1 after it) or a derivation the store lost, fails with `Infrastructure` and the cause
  (`the builder 100.83.228.36 could not be reached: failed to start SSH connection`) rather than
  `BuildFailed`. It runs again after 30 s and again after 2 minutes, without its slot while it waits, and
  its log says so; only a third such failure fails the step. A derivation that failed to build is never an
  infrastructure failure, even when an unreachable builder shows up beside it. A build that failed because a dependency
  failed to build names that dependency's derivation, and its log ends with the dependency's last 25 lines,
  which Nix printed long before the end, where each derivation that needed it says only that a dependency failed. A run's derivations, those
  of its builds and of the dev shells its plan evaluated, have garbage collector roots in
  `derivations/<run>` under the controller's state directory from when its plan or its builds' evaluation
  has them until it ends, so a build that waits hours for a slot still finds its derivation; Nix's nightly
  collection on srv-2 once deleted one that infra-909's mbp build had waited 100 minutes for. A derivation
  the store lost anyway is evaluated again before the build gives up. A build's output has its root there too,
  so a release that waits for its promotion stays. A deploy that didn't deploy, such as a promotion that
  failed, keeps the builds it reads rooted in `deploys/<project>/<step>/<run>` after its run ends, so the
  later run that deploys them, such as the rerun of the promotion, finds them in this store instead of
  fetching them from the binary cache or building them again. A host deploy keeps none: the binary cache
  keeps its system as the host's pin.
  They go once the same step of that run or a newer one deploys. A step keeps only its newest run's builds,
  since no later run deploys an older one's, and a run whose step a newer run's already held the lease keeps
  none. Runs of pull requests keep none either, and a step no run reached for `retention.days`, such as the
  deploy of a host that left the fleet, loses what it kept.
  Flake inputs that name another project's repository (`git+ssh` or `git+https` on the forge) come
  from Calder's mirror of it, in plans, builds and tasks alike, so a flake with private inputs
  evaluates without credentials, also in a pull request's sandbox. Agents fetch inputs themselves.
- **setup** (`Setup.make`, or `Pnpm.install` and `Bun.install` from `@calder-ci/std`): prepares a workspace once per key,
  which comes from its `inputs` (manifests, lockfiles, patches), toolchain and command. Tasks that
  name it (`setup: install`) wait for it and start from a copy of the prepared workspace; a key
  prepared before settles at once. A setup runs only once one of those tasks runs. When all of them
  reuse their results, it doesn't run and counts as reused: the UI, `calder status` and its commit status
  say it wasn't needed. A task that can't reuse anything (`reuse: "never"`, a schedule without reuse)
  starts its setup at once. A setup that fails leaves no key on its workspace, so the next task
  sets it up again. `keep` names what survives a task's `git clean`, `path` what goes in front of PATH.
  Kept files carry over to tasks of other revisions without entering their keys, so
  keep only caches that tools check against the sources themselves (`node_modules`, `*.tsbuildinfo`,
  `.vite`). Build output such as `dist` doesn't belong in `keep`, because a task would read what another
  revision built. `Pnpm.install` and `Bun.install` name their step `install`; a second install, say
  with another shell, needs its own `name`. With `dir` they install a directory with its own lockfile
  instead of the root, and put its `node_modules/.bin` on PATH. A setup and its tasks run on one platform, so tasks for
  another platform's agents name an install with that `platform` (`Bun.install({ platform: "x86_64-linux", name: ... })`).
  A setup without a `platform` whose tasks may run on another Linux system's agents may go there too, like
  those tasks: to such an agent with room when it starts, or to the first that frees up while it waits. The agent keeps the prepared workspace, and the setup's tasks go to it first. A
  task that runs elsewhere sets up its own workspace when it finds none prepared for its key.
- **task** (`Task.make`): a command in a dev shell, run in a persistent workspace of the repository.
  The worker enters the dev shell from the derivation the plan evaluated, the one the task's key names,
  so `nix develop` doesn't fetch and evaluate the flake again. Bash still comes from the flake's own
  `nixpkgs` input, as it does for a flake. An agent's store lacks that derivation, so an agent evaluates
  the flake. Before each task the workspace is checked out and cleaned with `git clean -ffdx`, except what its
  setup keeps, after removing the git lock files a git killed in an earlier job left (the job's unit ended its
  processes), and a fetch that fails removes those it left before it tries again. Its slot's directory gets the time as its modification time, by which the host's
  retention removes slots unused for a week on the controller and for three days on an agent. An agent's hourly
  retention also keeps only each project's first sixteen slots per pool, which the controller hands out first,
  and drops the git objects of revisions earlier jobs checked out once a slot's git passes 512 MiB. A task is reused
  when its key matches: git tree ids of its inputs (`inputs: Files.workspace(...)`, the whole
  repository by default), its setup's key, the dev shell, the command and the values it interpolates.
  The dev shell is that of the task's `platform`, or of the controller's system for a task without one, also
  where that may run on another Linux system's agents: a change to only their shell doesn't run it again. A
  prepared workspace on an agent also names the shell the agent enters, so that change sets it up again.
  A task with a setup needn't list manifests or lockfiles, since the setup's key covers them. A path
  or pattern in a step's files that matches no file fails the plan, since that part of the key would
  never change; `calder plan` checks the working copy for this before you push. Wrap files that may be
  missing in `Files.optional(...)`; as a task's `each`, it lets the patterns match nothing, and the task
  then has no file to run, which its status says. A glob starting with `!` leaves out what it matches,
  wherever it stands (`Files.glob("**/*.ts", "!dist/**")`); in `Files.imports` it leaves out starting
  points, not what the others import. Each include must match a file the negations leave, each negation
  must remove a file an include matched, and a list of globs without an include fails the plan, optional
  or not. Pull requests and pushes
  reuse everything by default. Schedules and manual runs (`reuse: "builds"`) run tasks without
  `outputs` again, files of tasks with `each` included. A task with `reuse: "never"` runs every time,
  for checks of the machine rather than the code. When a task's outcome differs from an earlier one
  with the same key, the UI and `calder status` flag it: the key misses an input, or the task is flaky.
  A file of a task with `each` that names a Nix command, or imports a repository file that does, may call its
  host's Nix, which its key can't cover. Its result counts only while a host that may run the task has the
  Nix version it ran with, by what the last task on each connected agent said. After a Nix upgrade such files run once
  more, once no such host has the old version; other files and tasks without `each` keep their results.
  The paths a task names in `outputs` go to the Nix store, also when the task fails, and the UI and
  `calder status` link to them; a failed task's outputs are never reused. The controller serves them at
  `/outputs/<run>/<step>/<output>/` of its private `url` only; the web app on the public listener sends
  its `/outputs/*` there. `<project>-latest` in place of the run stands for the newest
  passed run of the project's default branch, within retention, whose step kept that output, so
  `/outputs/fleet-latest/pages/explorer/index.html` is main's newest page, its relative links included.
  `keepOutputs: "7 days"` gives the outputs an end, such as an app's package of every release, which would
  otherwise stay for good, since a later run may reuse each. They go that long after the run that made or
  reused them ended, but never the newest that passed on each branch that still exists. The default branch's pipeline says so for
  the project, and a pull request's only for its own outputs. A path that another step names too stays for
  that. A step whose outputs are gone runs again, also when a rerun in place needs them.
  `value: { path, schema }` gives a task a value like an action's: the JSON file the command wrote at `path`, decoded with
  `schema` once it passed. Only what the schema decodes reaches the journal and the file never enters
  the store, so it may hold secrets the schema leaves out. A task with another `platform`
  than the controller's runs on an agent of that platform (`calder agent`, trusted runs only). An agent of
  the controller's platform with a free slot also takes trusted tasks off the controller, unless the
  task says `offload: false` because it needs the controller's host. One that says `offload: "always"`, such as
  `Expo.playInternal`, whose Android SDK only an agent's host has, runs on such an agent only and waits for one
  however long. A task that may run on other systems
  (`systems`) gets no controller slot while an agent of them on another host offers slots and holds its
  expected peak: it waits for that agent, so the controller's slots stay for what only the controller
  runs. It takes one only once no such agent is left: from 20 to 24 Dec tasks took six times as long on srv-2
  as on dev-hauke, and tests that take seconds there ran into their timeouts. After 20 minutes, or at
  once for a push to the default branch, it joins the agents' own queue, where an agent keeps room for the
  job that goes first. An agent that left less than 5 minutes ago still counts, so a job it lost as it restarted
  waits for it; only its third and last attempt may run on the controller at once. Critical work, such as a step a
  preview or deploy waits for, waits in neither case. A task whose jobs usually take 5 minutes or more always does,
  also a critical one: for 30 minutes after the last agent for it left, and for 3 minutes after the controller
  started, while agents connect again. Then it runs on the controller, and its log says that it may take much
  longer there. A task that never ran counts as short. An agent whose host admits no jobs counts for none of this.
  Pull-request
  tasks run on the controller, or on an agent that sandboxes them like it: `--units` starts each job in its
  host's systemd unit of its pool, and on a host without systemd, such as a Mac, `--sandbox <command>` runs
  it through the host's command (`<command> run <pool> <job> <dir> <calder...>`, then `<command> stop <pool>
  <job>`), one job of a pool at a time. A pool's next job waits until a stop succeeded, and at start the agent
  stops every sandboxed pool, so the stop of a pool the host doesn't sandbox must succeed. `--pools` names the
  pools it takes where the host's groups can't.
  There a pull request's job runs as its pool's user in the host's unit template for it, `calder-job-pr@`, with
  its own home and workspaces, apart from trusted jobs' `calder-job-trusted@`. A fork's pull request has a pool
  of its own, `calder-job-fork@`, so nothing a fork's job leaves behind reaches a same-repo pull request's job,
  whose plan the default branch may take. Runs of a bot's branches run there too (see below). Runs of the
  default branch have one too, `calder-job-default-branch@`, so nothing another branch's trusted job or a
  preview leaves behind reaches a step with the default branch's secrets. A host with `--sandbox` runs
  default-branch jobs as the agent's own user, so it takes no trusted ones, as m1 takes `pr,default-branch`
  by its groups; another branch's step of a platform whose agents take no trusted jobs dies saying so
  instead of waiting, while a default-branch step waits for an agent that takes it. A host that defines no unit for a pool fails its jobs, saying so.
  Tasks get `GOMEMLIMIT` at 90% of their worker's memory limit, so Go tools such as tsgo collect
  garbage before the limit throttles them; a task's own `env` overrides it.
  Pull-request tasks reach the network only through the controller's egress allowlist. Their commands get
  the proxy in `HTTPS_PROXY`, `HTTP_PROXY` and `ALL_PROXY`, with `NODE_USE_ENV_PROXY=1` so that Node's own
  fetch and http use it too. `NO_PROXY` names loopback and the wildcard addresses `0.0.0.0` and `::`, so a
  test reaches a server it started on port 0 by the address the server reports. A preview rule's task may
  name hosts it reaches on private addresses beside that, such as the pull request's preview on a private
  network: `reach: ["*.myapp.example.org"]`. The project's `reach` in the controller's config must cover
  each, or the step dies saying so, and only a same-repo pull request's run grants them; a plain
  pull-request rule's task with `reach` fails the plan, as one with secrets does. Such a task stays in the
  pull request's sandbox, with no secrets and no lease, and runs on an agent only, since an agent serves each
  job an egress proxy of its own and the controller's host one for all; it waits for one however long, and
  wakes a sleeping agent of any system it may run on. Only agents that say so take it, since an older agent's proxy drops `reach`. The
  proxy admits a reached host on port 443 at a public or Tailnet address (100.64.0.0/10,
  fd7a:115c:a1e0::/48), outside the agent host's own networks, and links the connection only once its TLS
  ClientHello asks for that very host.
  The Host header inside TLS is beyond it, so the server on that address picks the site: every site it
  serves to the agent's host on port 443 is in reach unless the server refuses a request whose Host its TLS
  name doesn't match. A branch's pull request could hold the lease or secrets in a preview instead, which
  run on the controller's host with its whole network, so `reach` gives it less than it has. `secrets:
  { ENV: Secret.file("name") }` hands a trusted task the path of a file holding the project's secret
  `name`, and ``cmd`... ${Secret.file("name")}` `` passes that path as an argument; a step that names a
  secret the project doesn't configure dies saying so. A secret in the project's `defaultBranchSecrets`
  instead of `secrets`, such as an app store key, goes only to runs of the default branch (its pushes,
  schedules and manual runs), which run its head's ci.ts; a step that names one in another run, a pull
  request's preview included, dies before it runs, saying so. A run of the default branch is one of a commit
  on it: before Calder starts one, the commit (a full commit id) must be the branch's head at Gitea or one it
  descends from, so a webhook signed with a leaked secret can't start one for another branch's commit. A
  restart cancels an unfinished one whose commit isn't, and a rerun of one is refused. An unfinished one that
  Gitea can't vouch for within 2 minutes of a restart starts nothing new until Gitea does, while the workers
  it had running finish, and a "no" then cancels it. A repository Calder
  enrols by itself takes its default branch from Gitea, not from the webhook. One the configuration declares names its
  `defaultBranch`, which its releases go by too. The worker replaces the job's secrets and its token
  with `***` in what leaves it, also where JSON, a URL, a form or base64 encodes them: logs, test messages,
  pull-request comments and why a step failed or was skipped. A secret counts from 4
  characters. Of one with several, such as a dotenv file, a key or a service account's JSON, each line,
  each `KEY=value` line's value and each JSON string, with the lines of a string or of a double-quoted
  value, counts from 8. Masking works line by line, so it
  can't catch a secret that a tool wraps over two lines or splits with color codes. ``cmd`... ${Cmd.pullRequest}` `` passes the
  run's pull-request number. `lease: true` makes a trusted task hold the project's deploy lease while
  it runs, like `Release.promote`: one deploy at a time, and latest wins per step. The controller grants it
  only while the run's revision is its branch's head (a scheduled run's branch is the default branch, a
  manual run's the branch it was triggered on); a run of another revision, a rerun of an older one included, is skipped without counting as the
  step's newest. A push's run of the default branch also gets the project's lease once the branch moved on, as long
  as the branch still has its revision, but never after a newer revision's run began a deploy of the project,
  however that ended: it may have migrated a database before it failed. It gives way to one that has only the
  same deploy left. A rerun, a run whose failed steps ran again, and one whose push the forge told only after a
  newer one don't deploy once the branch moved on, and a run that gave one deploy up deploys nothing more: when
  that leaves the branch's head undeployed, `calder rerun --force <run>` deploys it (see "A newer revision supersedes" below).
  While Gitea doesn't answer within 4 s, the newest revision Calder knows
  counts as the branch's head; for any other branch, a run counts as current after 10 s without an answer. The task gets the lease's
  fencing token as `FLEET_FENCE` for whatever it deploys to. In a pull request's run and when it closes,
  the lease is the pull request's own, so its previews and their removal take turns beside the project's
  deploys, and a preview deploys only while the pull request is open at the run's revision. `lease: "<name>"`
  holds the project's lease of that name instead, `<project>#<name>`, with the same rules, for a deploy that
  neither waits for the project's others nor holds them up, such as an app store build. Another branch than the
  default one holds leases of its own, `<project>@<branch>`, so none of its deploys holds up or replaces one
  of the default branch. `artifacts: { ENV: step }` names store paths a task
  deploys: it waits for those steps, gets each path in its variable, and holding the lease publishes them
  to the binary cache first, in the default branch's runs each pinned as `<project>-<step>-<variable>`
  unless its lease has a name, and
  looks at the head once more. Publishing signs what this host's store holds, so a path the step reused from
  the binary cache, such as one this store lost to its nightly collection, comes back from there first and
  stays until the run ends; one neither has fails the step, saying so. A promotion's release does the same.
  When only other hosts read the path, as a task's on an agent or a release this host doesn't run, the
  controller pins the one the binary cache has and fetches nothing.
  A task on the controller's host that reads artifacts without holding the lease, such as `Alchemy.plan`'s,
  fetches the ones this store lost before its command runs, giving up after 30 minutes. Once the same step of a
  newer run held the lease, an older run's step is skipped instead of running; another step of a newer run,
  or the same step still waiting for its turn, replaces nothing, so a deploy that waits for a slow build
  still happens when its turn comes. Deploys of the same run take the lease in turn. Who holds the lease
  and the newest run of each step survive a restart of the controller, and a step waiting for the lease asks the next one.
  `skipCode: n` marks the exit code
  with which a task says it didn't do its work and that's no failure, such as a deploy to a host that is
  offline: the step is skipped, with the last line the command printed as the reason. A skipped step
  doesn't fail its run, but it isn't green either: its commit status is a warning, and the steps after it
  are skipped too. `noRetryCode: n` marks the exit code with which a task says its failure needs a person,
  so it starts no rerun of the deploy (see below). A task's `afterEnded` lists steps it runs after only for the order: once they ended,
  whether they passed, were reused, skipped, failed, died or were blocked, it runs, neither skipped nor
  blocked by them; only cancelling the run cancels it. Like `after`, it pulls them into the run and leaves them out of its key. infra's deploy
  of srv-2, which restarts Calder, goes after the other hosts' deploys that way, also when a host was
  offline. A task or setup that fails says why the same way, after its exit code
  (`exited with 1: 3 previews are running (pr-3, pr-7, pr-9); close a PR or wait`), unless its report
  counted failing tests. Blank lines, color codes and a wrapper's note that the command failed (pnpm's
  `ELIFECYCLE`, just's `Recipe ... failed`, `exit status N`) don't count as the last line.
- **action** (`Action.make`): Effect code with side effects. `needs` are the steps whose values the
  body reads, `after` the steps that must pass first, `grants` what it may do (`deploy`, `secrets`).
  Pull-request rules refuse steps with grants. Calder doesn't read branch protection's required checks: a
  deploy that must wait for a check names it in `after`.
- **deploy** (`Deploy.host`, `Deploy.promote`): makes a host run the output of a build, such as its NixOS
  toplevel, through the agent on that host. The controller's config (`agents.deploys`) names, per host, the
  agent that deploys it and the projects that may; only their default branch's runs deploy, and a deploy of
  any other host, project or branch fails with `DeployRefused` before anything happens, since the host runs
  the system it gets as root.
  The step promotes the system: the controller pins it in the binary cache as `host-<host>` until the
  host's next promotion pins another (only the pin when the cache serves the system, otherwise a publish
  from the controller's store), so a host away longer than the cache keeps what it was sent, about a day,
  still finds it. When the cache doesn't serve the system and publishing it fails, the step dies with the
  reason and promotes nothing, unless the host is the controller's own, which has the system in its store;
  any other failed pin is logged and the promotion goes on. Then it records the system as the host's
  newest generation in `host_generations`, drawn from the counter the host's fences come from, so the
  host's record of the newest fence it deployed with refuses every older worker. A newer run's promotion
  of the same step replaces an older one's, which is skipped (`#12 promoted deploy-tower of tower since`),
  and so is a run whose branch moved on, by the rules of the deploy lease (`lease: true`). The
  same step asking again, as after a restart, gets the generation it has, without pinning again, until a
  retry of the step promotes anew. A host keeps its newest 50 generations.
  One reconciler per host, in the controller, applies the host's newest generation whenever the agent
  that deploys it is connected (`calder agent --deploys <host> --switch <command>`; an agent of another
  name that says it deploys the host gets nothing). It starts each switch as an Apply job on that agent, in
  no slot of the agent's, one switch at a time per host, trials included, and records each in
  `host_applies` from the moment the agent took it. While the agent is away the apply waits without waking
  its host, so a laptop or a sleeping desktop applies once it is up; a newer promotion meanwhile replaces
  the apply nobody took, so the host switches once, to the newest. An apply the agent took runs to its
  end. One that died, as when its worker was lost or timed out, runs again after 30 s, doubling up to 30
  minutes, and the next attempt finds what the host runs; one that failed, because its worker said the
  switch or a probe did, never runs again: only a newer promotion goes on. After a trial the reconciler
  applies the newest generation again, which on a host that went back only runs the probes. An Apply job
  may run 6 hours 20 minutes plus twice its probes' time, and Jobs' 5 minutes' grace, before the controller
  stops it: once to switch and once to go back, each an hour to realise the system, the switch command's
  own 2-hour deadline plus 10 minutes, and the probes. A worker that runs on past that refuses to switch,
  or to go back, once the host's record names a newer generation's fence. A restarted controller puts each host's pin back on its newest
  generation's system, since a promotion it cut off may have pinned another; an agent older than the
  reconcilers (before Calder #250) can't read an Apply job, which then dies and runs again after its backoff
  until the agent follows the controller's build.
  `Deploy.host` then waits for its generation's apply and takes its `Deployed` or `DeployFailed`, or dies
  after three died applies of it while the reconciler goes on retrying; while the host's agent is away it
  only waits. A newer promotion of the host, by any run, ends the wait as skipped while its generation's
  switch hasn't started; one that started is waited for. A cancelled run's promotion stays the host's newest until
  another, and its step stops waiting unless its switch started. `Deploy.promote` passes at once with
  `Promoted { host, generation, system }`, so its run waits for no host. `calder hosts` and the UI's Hosts
  section show what each host's agent last said it runs, whether the host runs its newest generation or
  since when it hasn't, and the last switch its reconciler started; `calder.host.generation`,
  `calder.host.apply_failed`, `calder.host.apply_died` and `calder.host.drift_seconds` export the generation,
  whether its apply failed, how many of its applies died on the host in a row while the reconciler goes on
  retrying, such as for a system the binary cache couldn't serve (not a worker lost because its agent went,
  as a laptop asleep), and how many seconds the host hasn't run it.
  No clock decides what a host runs. The agent reads the host's record of its deploys' switches just before
  `/run/current-system` and the system profile, and sends both with each reading, on connecting and every
  minute: whether a switch is under way, by a `pending` record whose job isn't among the jobs that ended,
  which each worker adds to `<workspaces>/.deploys/settled` whatever came of it, and `settled`, the last 16
  of them, so one that ends after its replacement doesn't hide it. A record that names no job, which only a
  worker from before this left, says only where to go back to: the agent stops the workers its earlier runs
  left before it reads the host. A reading says what the host runs only with no switch under way and
  `settled` naming the host's newest switch, or naming none while that switch was taken by an agent that
  keeps no record, as the deploy that installs this Calder, so one taken before or during that switch,
  however late it arrives, says nothing; otherwise the newest switch that ended says it by its own outcome,
  and one whose worker died or was lost says nothing, so the host counts as drifting until the reconciler's
  next attempt. A drill's trial leaves on purpose and the reconciler brings the host back after it, so while
  the trial and that apply run the host stands as Calder found it, by its deploying agent's reports, when the
  drill's first trial was placed, which the trial keeps until a newer generation is promoted; one the
  reconciler couldn't bring back, or won't because its generation failed there, left at the trial, or earlier
  if it drifted already. Drift starts when the host last ran what it should, as far as Calder knows: the
  latest of the promotion, the end of the newest switch that left it there, the start of the switch after
  that one, and the agent's last report of it there, so moving from one wrong system to another keeps the
  start. A promotion counts only if the host ran what it should until then: the controller stores the host's
  drift as it promotes, and a promotion that found it behind keeps when that began, so pushes that come faster
  than a sleeping host applies them don't restart its drift. One of the system the host already runs finds it
  behind nothing. The controller takes an agent's readings only from the connection its work stream came on, by Effect
  RPC's number for it, which rises within a controller run, while that registration lasts, and in the order
  they arrived there: a reading an exited process left on its way, or its work call, never replaces the newer
  process's, and a work call on an older connection than the one the agent works on is refused. A controller
  that restarted takes the first reading as it comes, since every connection is new. An agent older than this
  sends no record, so its host's drift comes from switches' outcomes alone and a switch by other means
  doesn't show.
  While a waiting `Deploy.host`, and the steps after it, are all a run waits for, `calder runs`, `calder
  status` and the UI say so: `running: waits for mbp (offline since 21:30); nothing else failed`. Such a run
  holds nothing else: a newer push supersedes it, schedules run beside it, and merge trains don't wait for
  it. An apply outlasts 30 minutes of its agent's absence, a switch that cuts the host off for a while
  among them; other jobs count as lost after 5.
  The agent's worker runs as the agent's user, runs no `.calder/` code and gets everything with its job.
  It refuses a generation older than the newest the host deployed with and takes the same one again,
  realises the system with a garbage collector root under `<workspaces>/.deploys`, and runs `<command>
  <system>`. The command makes the host run the system and exits 0, or 4 when it does but some units
  failed, as NixOS's `switch-to-configuration` does; it must finish the switch when the worker goes away, so
  on NixOS it starts a unit that switches. Then the probes run: `units` must be active and `urls` answer
  2xx, within `within` (3 minutes by default), and the controller's `/health` must answer the host, as
  deploy-rs required SSH to answer. A switch that exits otherwise, or a probe that still fails at its
  deadline, sends the host back to the system it ran, through the same command. Before it switches, the
  worker roots the system the host ran and records it in `<workspaces>/.deploys/pending` until the deploy
  stood or the host went back, so a later attempt after one that didn't end, such as one whose agent
  restarted in its switch, goes back there too, while the host runs one of the two systems the record
  names. `DeployRefused`, like `DeployFailed`, starts no automatic rerun. Units the switch left failed that
  no probe names don't fail the deploy; the step's value (`Deployed`) lists them with the previous and
  current system, and a failure (`DeployFailed`) says what failed and whether the host went back. A host
  that already runs the system, which `/run/current-system` and the system profile both name, only runs
  the probes; one whose profile names another system switches again, since a reboot would undo the
  deploy, and a switch counts only once both name the system. Pull-request rules refuse deploys.
  The agent that deploys a host reports the systems those two paths name each time it connects and every
  minute after, with when it read them, and the controller keeps the latest report per host. An agent of another name that says it
  deploys the host changes nothing there.

  ```ts
  const tower = Nix.build(Flake.attr("checks.x86_64-linux.tower"), { name: "tower" });
  const deploy = Deploy.host({
    host: "tower",
    system: tower,
    after: checks,
    probes: { units: ["calder-agent.service"] },
  });
  ```

- **trial** (`Deploy.trial`): switches a host and probes it like `Deploy.host`, going back when the switch
  or a probe fails, as a drill that proves a host goes back from a broken system does, without making the
  system what the host should run. It takes the same options and is named `trial-<host>` by default. It
  runs where `Deploy.host` may, from the default branch of a project the controller's config lets deploy
  the host, as an Apply job the host's reconciler starts once no other switch of the host runs. A trial
  runs under the host's newest generation and never draws one; the host refuses it once it deployed with
  a newer one, and leaves its record of the newest fence as it was, so a trial never makes the host refuse
  what it should run next. The step waits for its trial and takes its `Deployed` or `DeployFailed`, and a
  trial whose worker was lost ends the step as died, with what the host runs then. A trial runs once per
  attempt of its step: a restart finds the one the step has, and runs it again only if its worker never
  fetched its job; otherwise only a retry of the step runs it again. A run cancelled before the host's
  agent took its trial withdraws it, and one that started finishes, also across a restart. A trial is no
  deploy of its run's, so a schedule that only runs one doesn't count as deploying.

  A restarted controller follows the Apply jobs its agents still run, applies and trials alike, before it
  starts any switch, so two never run on a host at once, and each one's outcome counts as if no restart
  happened: srv-2's own apply restarts the controller in its switch, and the next one takes it over.

  ```ts
  const broken = Nix.build(Flake.attr("checks.x86_64-linux.tower-broken"), { name: "broken" });
  const drill = Deploy.trial({ host: "tower", system: broken, name: "drill-tower" });
  ```

Steps wait for a slot of their kind: plans, builds' evaluations, builds, tasks and actions each have a number the controller's
`jobs.slots` sets. The waiting step expected to finish soonest goes first, minus the time it has waited, in
a project as across projects: a short step of a newer run passes a long step of an older one, and a long
step goes once it has waited about as long as it is expected to take. A build that would wait is sized by
what it would build: `nix-store --realise --dry-run` counts the derivations, and its expected time is the
step's usual time scaled by that count against the median count of its last ten builds, never above the
usual time. So a pull request that changes one file and rebuilds six derivations of a host goes before an
older run's rebuild of the whole host. A project plans one run at a time, so a long plan leaves the other plan slots to other projects and two
large evaluations never share the jobs' memory. A push to the default branch and a release check go before every
other plan, so they wait for at most the plan that runs. A push to another branch that no push rule names,
such as a pull request's branch, whose pull request has a run of its own, ends without waiting for a plan
slot: the controller keeps which branches the push rules of each `.calder/` tree name from its trusted
runs, and for a tree it hasn't seen, a job that only loads ci.ts tells it. So does the run of a closed pull
request when the tree has no `On.pullRequestClosed` rule. A plan that takes longer than 30 minutes is stopped
and ends its run. A job whose systemd unit timed out starting, such as when a loaded host keeps the unit's
start step past systemd's timeout, never ran its code, so it starts again after 15 s, 30 s and 60 s, saying
so in its log, before its step dies with the unit's result. A unit that failed to start otherwise doesn't
start again. A step that deploys (a task with `lease`, an action with a deploy grant, a preview's
task or action) and every step whose value it reads, such as the build it deploys, is on the critical
path; the controller marks it, and a fork's run has none. Among the projects under their share of slots,
critical steps go first, and they may take one slot beyond the number, so a preview never queues behind a
long check. The steps of the run a project's merge queue waits for count as having waited an hour longer, as
does its plan, since every other merge of the project waits for that run, and they join critical work in the
agents' queue; work that waited still longer keeps its turn. That is a train's or an update's run, or while
none runs, the first request's own that hasn't ended. A step that queued before its run became that one counts
so from then on. A step that runs again, such as for its
failed files or after an agent lost it, keeps the place its first job had. Among the jobs that wait for an
agent, those of a push to a default branch go first, however long the others waited, and among them the ones
on the critical path: what the branch last merged ships only once its run is through. They take no slot a
job already holds, and jobs that queued 3 hours before them go first, so a busy default branch can't hold a
pull request back for good. All steps of a release check (`calder check --release`) go
with those on a push's critical path, under the same rules. So does another run's job while a release check waits
for its result, such as a pull request's install of the same dependencies. The full check of a release then waits
only for a push's critical steps, for jobs that already run and for ones that queued 3 hours earlier. A push's other
steps go after both, however long they waited. In the controller's own slots a release check's steps go right after critical
ones. A new release check replaces every older one of its project, whatever they check. After that, a run's build evaluation goes before all others, however long they
waited, unless the run is a background check: it takes minutes, and every build of its run waits for it. The
first of the waiting jobs that fits nowhere keeps free room on one agent. So does one of a push to a default
branch or of a release check on each agent, so small jobs that keep coming don't pass its larger one. A task's `gate`, steps it waits for like `after`, is on its critical path too, with what those
read: `Environments.project`'s `previews.after` gates the preview, such as on a smoke test of what it
deploys. Checks a deploy only waits for (`after`, `afterEnded`) aren't on it, so a pull request's checks don't
jump the queue, and `Project.alchemy`'s previews wait for their checks that way. A background check
(`calder check --background`, or `calder watch`'s) takes a slot only while no other step wants one and another
stays free. Once another run waits for one of its jobs, its setup of the same dependencies or a task of the
same key, that job queues like the waiting run's work: Studienbuch's installs once waited 3 hours for a
background check's install, which srv-2's one task slot could never take. Every waiting step says what it waits for in the UI's data, `calder status` and Calder's
comment: steps it depends on, a slot and who holds them, a setup or another run's setup of the same
dependencies, an agent or the deploy lease.

A newer revision supersedes the runs of older ones. A pull request's new revision supersedes the pull
request's older runs. A push supersedes the older pushes and scheduled runs of its branch, and a check the
older checks. Manual runs are never superseded. A push to the default branch keeps the oldest push run that still
deploys, beside its own: superseding that too left a project undeployed for as long as something merged more often
than a run takes. That run goes on until the deploys under the project's lease and to its hosts ended, unless one
they wait for failed or they only wait for a host that is away; what comes after them, and steps with a named
lease such as store uploads, protects no run. So at most two runs of a default branch's pushes go on, and what
merged is deployed after two runs' length at the latest, by the rules of the deploy lease (`lease: true`).

Three cases leave a revision of the default branch undeployed or are not covered by those rules:

- After a force-push back to a revision that ran before, Calder starts no new run of it. The old run doesn't deploy
  any more once a run of a newer revision began to, nor ever if its revision wasn't the branch's head as the run
  came. A retry of its failed steps skips them with the reason. `calder rerun --force <run>` starts a new run of the
  revision, which deploys, as it is the branch's head again.
- When two runs give way or are superseded within the same few milliseconds, or the older one gives way to a run
  whose revision a force-push takes off the branch just then, neither may deploy. The run of the
  newest push does, and if that fails too, `calder rerun --force <run>` of the branch's head.
- A deploy with `shards` or `each` that takes all its results from earlier runs doesn't count as begun, so an
  older run may still deploy after it. So give a deploy neither. When it happened with `shards`,
  `calder rerun --force <run>` of the newer run deploys again; with `each`, that takes the files' results once
  more, and only a push that changes the files deploys them.

A superseded run's waiting steps never start, and its
running jobs stop at once, plans, evaluations, tasks and setups alike, so their slots go to the runs that go
on, and their logs say `stopped: superseded by #<n>`. infra-891's builds, superseded, once held both of the
Macs' build slots for 25 minutes while the rerun of another pull request waited. Deploys finish, as actions
do: a task with a lease or a preview's task, such as infra's host deploys, would otherwise stop mid-switch.
A deploy whose task sets `pointOfNoReturn` stops like any task until its command runs `calder-pass`, which
asks the controller whether it may go on. Its worker says so as the task starts, and a supersede that comes
first waits for that, holding the job's slot meanwhile. The answer is yes, and from then on the deploy
finishes, or no once a supersede withdrew the job: `calder-pass` then fails, and the command must stop on
that, as Expo's scripts do under `set -e`. A worker that is away waits at `calder-pass` as long as its calls
wait for the controller, 15 minutes, and then gets no. Expo's store builds ask just before they upload. Such
a deploy stops only once an active run of the project builds its step with another key, and none that may
take an earlier result has a step with its key, which it asks every 30 s. A store build whose app a newer
push didn't change thus finishes, and the newer run takes its result; one with a different key gives its
lease to the newer run's as soon as that run knows its key. A newer run that fails before then stops
nothing. One that asked finishes its upload first. A deploy takes an earlier result only from the last run
whose step held its lease, and while no build of another key runs. So a revert deploys again, also after a
deploy that failed or was cancelled, which may have changed something. A deploy whose worker never said
it asks, such as an older worker or one adopted after a restart, finishes. A running build stops once no run
that goes on builds its derivation and either another step waits for its slots or no run of the project
still plans or has builds left to evaluate, which it asks every 30 s. A run that replaces it supersedes it
before planning, so while nobody waits for the slot, the build runs on until that run knows what it builds.
A build of a derivation another run's build has started on waits for it without a slot and takes its output,
or builds itself if that one stopped or failed.

A plan evaluates the flake once per revision. A commit with the same root tree as one planned before,
such as a reworded commit or the merge of a pull request that was up to date, reuses that plan's derivations
unless they mention that commit (`self.rev`, `self.shortRev`, `self.lastModified`, `self.lastModifiedDate`
or its day) or the flake's sources read `revCount`, and evaluates only the attributes that plan didn't, such
as the dev shells of the deploys a pull request doesn't run. Same-repo pull requests take the plans of the
default branch's runs (its pushes, schedules and manual runs), of same-repo pull requests and of checks.
Trusted runs and forks' runs take the default branch's plans and never a fork's or a check's. Of a same-repo
pull request's plan they take only the attributes the controller marked: those the plan evaluated, those it
took from trusted footprint records, and those it took from an earlier plan that were marked there; an
attribute whose derivation is the earlier plan's counts as taken from it. A pull
request runs its own ci.ts in the worker that plans, and with the same tree that ci.ts is the default
branch's. A pull request's record, such as one its first push made, holds for later trees too, whose ci.ts
may differ, so an attribute taken from it isn't marked, and the merge evaluates it again. A push of another
branch runs that branch's ci.ts in the trusted worker, so no trusted run takes its plan. So `calder merge`'s
merge evaluates only what its pull request's rules didn't need or took from a pull request's records. Put
the revision into what a deploy hands the service rather than into a build, and a merge reuses the pull
request's builds too. A pull request's evaluations on the controller cache no derivations. Every Nix command
of a plan or build evaluation job reads no nix.conf, flake registry, trusted flake settings or fetcher cache
from the pool's home, which every same-repo pull request's job can write to, and its git reads no global
configuration: the job gets fresh ones that it removes when it ends.

The attributes a plan needs share one `nix eval` while they fit 80% of the plan job's memory (its
systemd unit's `MemoryHigh`). An evaluator keeps everything it computed, so once it holds more than
that, a new one takes over from the attribute it was in: infra's six hosts no longer need 7 GB in one
evaluator. It doesn't stop earlier on a guess, since attributes that share a configuration, such as a
host's check and the host, add little after the first. Once it has an attribute, it also stops when the
jobs slice lacks room for what it holds (80% of the slice's limit less what other jobs use), so a busy
slice costs evaluators instead of throttling every job in it; whether an attribute is too large depends
only on the job's own limit. An attribute that doesn't fit even in an evaluator
of its own fails at once, naming the attribute, instead of swapping: a dev shell fails the plan, a build
its step. One that fails in a way Nix can't catch,
such as a missing attribute or an input that couldn't be fetched, gets one more try in a new evaluator;
failing again, it is cached nowhere, its build evaluates it when it runs, and a dev shell's failure fails
the plan with Nix's reason, since task keys include it. The plan's log says how many evaluators it took
and the most one held. An evaluator that runs for a minute says what it does, and again every 3 minutes:
the attribute it is at, Nix's CPU time and memory, what its main thread waits for (such as the Nix daemon),
the last store path it opened, Nix's current activity (such as a copy to the store), and the memory and io
pressure of the host, of the job's own cgroup and of the Nix daemon's. For the job and the daemon it names
the memory.high or memory.max up the cgroup's tree that is closest to being reached, such as that of
`calder-jobs.slice`, which every job shares, and the swap used under it. A host
without `/proc`, PSI or systemd, such as a Mac, leaves those parts out. A pull request's job gets less memory than a trusted run's. A project whose flake
needs more to evaluate, such as infra, whose srv-2 contract check alone holds 3 GiB, sets
`largeEvaluations`: its pull requests' plans and build evaluations run in `calder-job-pr-large@` (a fork's in
`calder-job-fork-large@`), which the host defines with more memory. Plans take plan slots and build evaluations
evaluation slots (`jobs.slots.evaluations`, by default as many as plan slots), each one per project at a time. A plan evaluates only dev shells (infra's
hold at most 0.3 GiB), so it may run beside its project's build evaluation, which takes minutes, and a pull
request's plan never waits for another run's builds to evaluate.

A plan also records what each attribute's evaluation read of the repository: its footprint. It evaluates
`path:<source>?rev=…` under strace, which gives the same derivations as the mirror's `git+file:` URL but
lets strace see each file Nix opens, lists or looks up. The next plan compares those files' git ids at its
commit, and takes the derivation of every attribute whose footprint holds without running Nix; a push that
changes nothing Nix read plans in about a second. A footprint includes what the attributes evaluated
before it in the same `nix eval` read, so attributes evaluate after those their last derivations depended on:
a lockfile's dependencies then keep their record while the app build that uses them changes. The plan
evaluates only dev shells whose footprint changed, which task keys need, and leaves the builds whose
footprint changed for later, so tasks start without waiting for them. The plan of a pull request or a check
also evaluates the dev shells that a push to its base would enter, such as a Mac's for a release, and fails when
one of them is broken: that push's run would stop at its plan, after the merge. One that this job can't download
for or hasn't the memory for says nothing about the push, so the plan's log only names it. The first of those builds to run
evaluates them all in an evaluation slot, in one evaluator while they fit its job's memory, and records their footprints; the
others wait for it and then build like planned builds, on their system's builders, reused when their output
exists. A build too large to evaluate fails. Where the evaluation fails twice, each build evaluates its own
attribute the same way, in an evaluation slot.
A record counts for no other commit when its
derivation's closure, or the deriver of a store path the evaluation read (import from a derivation built
from `self`), mentions its commit or the whole source (`self.rev`, `self.lastModified`, `src = self`), or
its footprint read a file mentioning `revCount`. Commit metadata transformed in code, such as
`hashString "sha256" self.rev` or `self.${"rev" + "Count"}`, isn't detected: keep it out of what builds
read, or such a record carries one commit's value to the next until the audit catches it. An evaluation
the recorder can't follow (a path it can't attribute, a file inside a submodule, no strace, as on darwin)
records nothing, so those attributes evaluate every time. A store path the evaluation read whose deriver
Nix doesn't know keeps the record only when it is content-addressed (a `builtins.toFile` result, a fixed
download), refers to no copy of the source, and its text doesn't name the commit; a path whose NAR hash
is the source's (`builtins.path { path = self; name = "src"; }`) counts as the whole source, in what was
read and in a derivation's closure. Records come only from the default branch's runs (pushes, schedules,
manual runs) and same-repo pull requests: a push or manual run of another branch runs that branch's ci.ts
in the trusted worker. After an audit found a record wrong, the attribute isn't recorded again until its footprint
changes. A record counts only under the Nix version, system and evaluation settings it was made with. Trusted
runs and forks' runs take only trusted records, since a pull request's ci.ts runs in the worker that records,
also when they take its plan: a record holds for other trees, whose ci.ts may differ from the default
branch's, and the pull request may never merge. Same-repo pull requests take those of same-repo pull
requests too; forks record nothing. A run's records count for its own trust, wherever it evaluated: an
agent evaluates a pull request's builds in its pull-request unit, whose user its tasks share. Every result,
plan and record keeps its provenance, the pool of the run that made it, and these rules decide by it in one
place (`packages/calder/src/controller/Trust.ts`).
Every night, and on `calder audit <project>`, the controller checks the records a plan of each default
branch's head would take: it evaluates their attributes afresh, through the mirror and without the
recorder, as plans did before records, and drops the records that disagree. It logs each as `footprint
record wrong:` with the runs whose plans took it, those that reused such a plan among them (infra alerts
on that line), and the project's page shows it for two weeks. No run reuses a plan that took a record the
audit found wrong. Nothing waits for an audit, so it holds nothing a run waits for: a plan job that
evaluates nothing picks the records, without a plan slot, and an agent that evaluates checks them while no
run's evaluation waits for one, and stops for any job that would wait for that agent, once stopping it
gives the job room, or for a build's hold on its host. An
agent, or a later worker here, whose Nix settings differ from those of the plan job that picked the
records checks none. What the agent gave no answer for, or
everything where it gives no result within 45 minutes, the controller evaluates itself, also without a
slot. Its jobs here run in `calder-job-default-branch-background@`, with little CPU and disk weight and 3G
of memory (4G at most), and what its jobs print goes to the controller's log. `calder audit` asks again
when its connection drops, and the audit runs on without it.

Calder decides whose code a run holds by its branch alone. The controller's `untrustedBranches` names the
branches a bot such as `renovate` pushes, as Gitea's branch protection names them (`renovate/**`): a name
matches regardless of case, `*` and `?` stop at `/`, `**` doesn't. A run of such a branch runs like a fork's
pull request: a push, a pull request from it, a closed pull request into it and a manual run of it. It gets
the fork pool, no `secrets` or `defaultBranchSecrets`, no deploy lease and no previews; its plan refuses
steps with grants or secrets, as a pull request's does; it records nothing, and no other run takes its
results or plan. So does a pull request whose head is no branch of the repository, such as one pushed with
Gitea's AGit flow, which anyone who may open a pull request can, and whose `label` Gitea leaves blank. A
rule that doesn't parse, or that a JavaScript regexp can't read as Go's does, makes every branch but the
default one the bot's; in a plain name, a character other than ASCII matches any. A run Calder trusted
when it started but no longer would, such as one from before `untrustedBranches` named its branch, is
cancelled when the controller starts, and running it again starts a new run like a fork's. The default
branch is never the bot's. Every other branch is trusted, so the repository's branch protection must let
the bot push only the branches `untrustedBranches` names, and only the trusted push every other branch.
The controller logs each run it doesn't trust.

`On.pullRequest({ notInto: "main" }, [release])` leaves `release` out of pull requests, checks and merge
trains into `main`, such as when production runs another branch. A step omitted from the plan has no
commit status, so keep it out of branch protection's required checks. If that omits every step,
a pull request's run still reports success as `calder`. No rule filters by changed files: a step whose key or derivation is
unchanged is reused anyway, and a list of paths misses some of what the step depends on.

`On.preview` rules run next to the pull-request rules, but only for pull requests from a branch of the
same repository that isn't a bot's, never for forks or `calder check`. Their tasks may read the project's
`secrets`, not its `defaultBranchSecrets`: whoever can push such a branch is someone a trusted run trusts. Such a task runs as a trusted job, in the trusted pool with its network
and home, and so does a preview's action, such as one that waits for the preview to be ready on the
private network; it keeps the pull request's services. A task with `lease` holds the pull request's own
lease. Actions with grants stay refused.

What steps of a pull request's run say with `PullRequest.comment`, such as a preview's URL, goes into
Calder's one comment on the pull request, with how long after the push each said it; a run a newer one
replaced says nothing there. Once a pull request has that comment, Calder edits it a few seconds after
its text changed: a step said something, or a run started or ended. A run that hasn't ended shows only its
link, since each edit wakes whoever watches the pull request and the commit's statuses show the steps'
progress. Once it ended, the comment shows each step's status, why a failed one failed, how long each
waited for a slot and ran, how long the run planned, and how long the steps on the critical path queued. `On.pullRequestClosed` rules run when
a pull request is merged or closed, as a trusted run of the base branch's head (unless the base is a bot's
branch) that knows the pull request's number, such as to remove its preview. `calder plan --event closed:<n>` shows them.

Each step of a run sets its own commit status, `calder/<step>`, and the run sets `calder`. The run's status
fails as soon as a step fails or dies, since the run can no longer pass, while its other steps run on: it reads
`failed: lint; 3 steps left` and then `failed: lint` once the run ended. A skipped step doesn't fail it. A rerun
sets it back to pending, unless a step it doesn't run again still failed, and to success once the run passes. A run a newer one superseded doesn't fail it early.
A `calder check` and a train of the merge queue set none, so neither changes what a pull request's own run said of
the same commit; that run reuses their results and sets its statuses itself.

Gitea doesn't send a webhook again that the controller missed, such as while a host switch restarted it.
30 s after it starts and every 5 minutes, the controller catches up. Each default branch head and open
pull request gets its run if it has none. Each pull request that had a run and that Gitea closed in the
last week gets its closed run if neither the webhook nor an earlier catch-up started one, also when the
run of that closing matched no rule and left no row. A pull request reopened and closed again gets a
closed run for each closing.

`Environments.project` from `@calder-ci/std` is the pipeline of a repository whose [Alchemy](https://alchemy.run)
stack deploys its environments. An environment is a stage of the stack, named by its key, and deploys
when its trigger fires: pushes to a branch (`{ push: "main" }`) or `calder trigger --inputs` with
matching inputs (`{ manual: { release: Schema.Literal("prod") } }`). Its deploy (`deploy-<stage>`,
`Alchemy.deploy`) holds the lease, waits for what `after` names and hands the stack the `artifacts`, each
store path in its environment variable; with `readiness`, a URL from the stack's outputs, `ready-<stage>`
then waits until that URL's JSON `revision` reports the run's commit. An environment's own `artifacts`
go to its deploy alone, beside the project's, such as over-the-air updates signed for it: pull requests,
other stages and its `plan-<stage>` neither build nor get them, so they may need secrets only its
trigger's runs have. `then` adds steps after it, such
as an OTA update. Pull requests run the `checks` and build the project's artifacts; with `previews`, a same-repo
pull request deploys stage `pr-<n>` as soon as its artifacts are built (not after the checks, unless
`previews.after` gates it on some, which then take the latency lane with it), links it in Calder's comment once it's ready, and closing it destroys the stage.

```ts
export default Environments.project({
  stack: {
    shell,
    dir: "deploy",
    env: "cloudflare",
    setup: Bun.install({ shell, dir: "deploy", name: "deploy-install" }),
    secrets: { FLEET_TOKEN_FILE: "placement-token" },
    outputs: { name: "Studienbuch", schema: Outputs },
  },
  checks,
  artifacts: { CALDER_BUNDLE: bundle },
  readiness: (outputs) => outputs.readiness,
  previews: { url: (_pr, outputs) => outputs.url, then: (deployed) => [e2eWeb(deployed)] },
  environments: {
    beta: {
      on: { push: "main" },
      after: checks,
      artifacts: { CALDER_UPDATES: signUpdates.outputs.updates },
      then: (deployed) => [ota("beta", deployed)],
    },
    prod: { on: { manual: { release: Schema.Literal("prod") } } },
  },
  nightly: "0 3 * * *",
});
```

`Project.alchemy` is the same with one environment, the production stage the default branch deploys once
the checks passed, and previews after the checks. The project's
secret `env` is a dotenv file of the providers' credentials, which the CLI reads with `--env-file`.
Alchemy's CLI caches the bearer token of a Cloudflare state store but never writes that cache when `CI`
is set, so in Calder each command fetched it again through a preview Worker, 5 s of each casa-crema command.
With `ALCHEMY_STATE_STORE_URL` and `ALCHEMY_STATE_STORE_TOKEN` in the env file, the store's workers.dev
URL and token, each command starts from a cache the step writes into an `ALCHEMY_HOME` of its own, which
it removes when the command ends; Alchemy's run log stays in the job's HOME. A token the store refuses
makes the CLI fetch it as before; a URL that doesn't answer fails the command. Every command runs with
`DO_NOT_TRACK=1`, which turns Alchemy's telemetry off. The CLI is the installed `node_modules/.bin/alchemy`, run directly rather than through the package
manager, which would check the install again first; `runner: "bun"` runs it on Bun instead, as `bun alchemy`. Trusted tasks keep Node's compile cache in their workspace slot (`NODE_COMPILE_CACHE`), so the
CLI doesn't compile itself from scratch on every deploy. A stack whose package has its own lockfile in a
directory, such as a website in `site/`, sets `dir` on the stack and on its install, and the CLI runs
there.

A stack with `outputs` makes what it returns, an object, the value of its deploys, which the UI shows:
after deploying, the step reads it from the state store with the env file's token, one request, and
decodes it with the schema, which leaves out secrets such as tokens. Without a token, or with one the
store refuses, it reads them with `alchemy state read <name>/<stage>/output`, a second CLI process that
took 16 s of casa-crema's deploy. A preview's `url` gets the outputs as its second argument.

```ts
export default Project.alchemy({
  flake,
  stack: {
    shell,
    setup: Bun.install({ shell }),
    runner: "bun",
    env: "cloudflare",
    outputs: { name: "Site", schema: Schema.Struct({ url: Schema.String }) },
  },
  previews: { url: (_pr, outputs) => outputs.url },
});
```

`Npm.publish` from `@calder-ci/std` stages a package's version on npm, or the `registry` given, for a maintainer to
approve with 2FA (`npm stage approve <id>`, or Staged Packages on npmjs.com). It leaves a version that is already
published or staged alone, so it can run on every push and a release is a commit that raises the version. Staging
needs only a granular token without 2FA bypass, ideally "Read and write (stage only)": npm retires direct publishing
with bypass tokens around January 2027, and its trusted publishing accepts only GitHub Actions, GitLab and CircleCI. The
token comes from the project's secret `token` through a user config of its own, never the command line. `pnpm pack`
packs the package, or `bun pm pack` in a repository with a `bun.lock`, so `workspace:` and `catalog:` versions
resolve, and a prerelease (`1.2.0-beta.1`) is tagged `next`. The step holds the deploy lease, and its value says
where the version stands: `{ name, version, state, stage, staged }`.

```ts
const publish = Npm.publish({ shell, setup: install, token: "npm", after: checks });

export default Calder.project({ rules: [On.pullRequest(checks), On.push("main", [publish])] });
```

`Expo` from `@calder-ci/std` releases an Expo app whose runtime version policy is `fingerprint`.
`Expo.runtimeVersion("ios", ...)` and `("android", ...)` are tasks whose value is the app's runtime version on
that platform, Expo's hash of its native code. `Expo.testflight` and `Expo.playInternal` interpolate it and read no
other files, so a push that changes only JavaScript reuses the last store builds. They install the app themselves,
so a lockfile change alone doesn't build again, at the repository root, or in the app's `dir` with `ownLockfile`
when it has a lockfile of its own, with pnpm, or with Bun given `packageManager: "bun"`. They stamp a build number
the app config reads: `IOS_BUILD_NUMBER` (the UTC minute as `YYYYMMDDHHMM`) and `ANDROID_VERSION_CODE` (minutes since 1970). Each
fails before uploading when the build embeds another runtime version than CI computed. `Expo.testflight` runs on
a Mac agent and is the only step that receives the App Store Connect key; `Expo.playInternal` runs on an
x86_64 agent by default, whose host provides the Android SDK, a JDK, `unzip` and `gplay`. `Expo.exportUpdate`
exports the JavaScript for both platforms into its output `update`, on an x86_64 Linux agent by default or a
Mac, where React Native's Hermes compiler runs, and `Expo.publishUpdate` publishes that export to an EAS Update
channel with the app's own `eas` (eas-cli in its devDependencies, so the lockfile pins it) on every run, after
checking that its host resolves the runtime versions CI did. Only eas gets the Expo token. The publish warns
when a reverted native change sends the update to an older runtime version, which builds of the newer one never
load. Its value is each platform's update.

A production channel gives the same steps its own names, `env`, app id and bundle id, and then moves one build, named
by its number, through review and rollout. Each step reads the store before it writes, so a run that died halfway
can start again without a second version, a second submission or a wider rollout. Exit code 6 says that a person has
to act in the store first, and Calder doesn't retry it.

| Step                                                       | What it does                                                                                                                                                                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Expo.testflight` with `group`, `bundleId`, `entitlements` | Builds only for that bundle id, uploads only an app signed with those entitlements, and adds the build to that internal group, which must not have access to all builds. Its value is the build number |
| `Expo.playBuild`                                           | Builds as `playInternal` does, for any `track`, with a `rollout` share or as a `draft`, and `releaseNotes` by locale. Its value is the versionCode                                                     |
| `Expo.appStoreSubmit`                                      | Creates the build's App Store version if it is missing, writes the release and review notes, attaches the build and submits it, to be released by hand and in phases                                   |
| `Expo.appStoreRelease`                                     | Releases the approved version in phases                                                                                                                                                                |
| `Expo.playPromote`                                         | Releases a build to a track, to everyone or to a `rollout` share, or widens its rollout. `gplay promote` copies whatever another track holds at the time; this never sends out a newer upload instead  |
| `Expo.appStorePause`, `Expo.playHalt`                      | Stop a rollout, read the store again and fail while it goes on. With nothing to stop they pass and say so                                                                                              |

The two stops hold no lease, since Calder skips a step with one once its branch moved on. After a stop,
`appStoreRelease` and `playPromote` fail until a step says `resume: true`. Play refuses a commit that raced a halt.
App Store Connect has no such check, and it can't pause a version before its release: a pause that comes between
`appStoreRelease`'s last read and its release has to run again. A commit to Play, also another channel's upload,
takes the app's changes that are in review back and submits them anew.

```ts
const store = { appId: "1234567890", appStoreConnect };
const build = Expo.testflight({
  ...store,
  name: "testflight-prod",
  runtime: prodIos,
  env: prodEnv,
  bundleId: "dev.example.hop",
  entitlements: { "keychain-access-groups": ["TEAM42.dev.example.shared"] },
  group: "Release",
});
const submit = Expo.appStoreSubmit({
  ...store,
  build,
  releaseNotes: { "de-DE": "release-notes/de-DE.txt" },
});
```

The publish, the store builds, `appStoreSubmit`, `appStoreRelease` and `playPromote` each hold a deploy lease named after the step,
`<project>#<name>`, such as `#ota-production`, `#testflight` and `#play`, so a second channel's steps, which take
other names (`name: "testflight-prod"`), never wait for the first's: each runs one at a time, a newer run's replaces an older one's that still waits, and a run whose branch moved on
skips it, so an older commit never ships last. None of them waits for the project's environment deploys or holds
them up. Give every step of an app the same `env`, such as `EXPO_PUBLIC_API_URL`:
the runtime versions, the export, the publish and the store builds all evaluate the app config, and a variable
one of them lacks can change its runtime version or bundle.

```ts
const tower = { platform: "x86_64-linux", shell } as const;
const ios = Expo.runtimeVersion("ios", { shell, setup: install });
const android = Expo.runtimeVersion("android", { shell, setup: install });
const update = Expo.exportUpdate({
  shell,
  setup: Bun.install({ ...tower, name: "install-tower" }),
  after: checks,
});
const ota = Expo.publishUpdate({
  shell,
  setup: install,
  update,
  channel: "production",
  token: "expo-token",
  runtimes: { ios, android },
});
const testflight = Expo.testflight({
  packageManager: "bun",
  runtime: ios,
  appId: "6818526671",
  appStoreConnect: { key: "app-store-connect", keyId, issuerId },
  after: checks,
});
const play = Expo.playInternal({
  packageManager: "bun",
  shell,
  runtime: android,
  keystore: "play-upload-keystore",
  password: "play-upload-password",
  serviceAccount: "play-service-account",
  after: checks,
});

export default Calder.project({
  rules: [On.pullRequest(checks), On.push("main", [ota, testflight, play])],
});
```

`ci.ts` runs on the worker's Bun. `.calder/tsconfig.json` extends `@calder-ci/tsconfig` from the SDK, which gives it Bun's
types, so an action can use `fetch`, `node:crypto` or `Bun.file` and still type-check. `.calder/node_modules` links
through the profile that put Calder on PATH (`/run/current-system/sw/lib/calder/...`), so it follows upgrades; `calder plan`
repairs an older link. The compiler options come through that link too, so a new Calder changes them in every project
without another `calder gen`. A `.calder/tsconfig.json` that lists the options itself is from an older `calder gen`; run it
once more.

`calder gen` writes `.calder/flake.ts` and `.calder/tsconfig.json` in its own style; if the repository runs a
formatter over everything, format `.calder/` with it. Task workspaces get the same `.calder/node_modules` link
as `calder gen` creates, so the repository's type-aware lint can check `ci.ts` in CI too.

`Step.exit(step)` hands an action a step's outcome instead of blocking on its failure. `Step.retry`
and `Step.timeout` take Effect's options and apply in pipe order, to builds, tasks and actions. The
controller enforces the timeout too, on its own clock: a job that runs 5 minutes past what its policies
allow, from when its worker started, is
stopped and fails with `TimedOut`, also when its worker hangs or its agent never reports its end. A retry
of `times` around a timeout allows `times + 1` of it; one by a schedule or a predicate alone, or a step
without a timeout, leaves the job unbounded. A step counts each test of its
report once, with its last outcome, so a test that failed on one attempt and passed on a retry counts
as flaky rather than failed. Task shards (`shards: { count }`) run in parallel and report as one step.

`Vitest.files` from `@calder-ci/std` is a task that runs a package's vitest file by file. Its `each` follows
the test files' imports, so a file runs again only when it, what it imports or `inputs` changed. Vitest
runs in `dir`, with that package's `node_modules/.bin` first on PATH, gets the files relative to `dir`,
and writes its JSON report to where the task reads it.

```ts
const testServer = Vitest.files({
  name: "test-server",
  shell,
  setup: install,
  dir: "apps/server",
  tests: ["src/**/*.test.ts"],
  inputs: Files.of("package.json", "bun.lock", "apps/server/vitest.config.ts"),
  shards: 4,
  args: ["--maxWorkers", "3"],
});
```

`vitest: ["vp", "test"]` runs it through Vite+, and `before` is a command that runs in `dir` first. A
test glob starting with `!` leaves files out, such as those of packages with a vitest config of their own
(`tests: ["**/*.test.ts", "!apps/server/**"]`), so a new package's tests run without a change to ci.ts.
`allowEmpty: true` lets the globs match no file, such as in a package before its first test.
`Vitest.suite` runs a package's whole suite as one task keyed by the whole repository instead, in `dir` and with the
same report, for a config that decides which files run.

`Vp` from `@calder-ci/std` runs the checks of a Vite+ repository. Both tasks take the `setup` that installs
`vite-plus`. `Vp.check` runs `vp check`: oxfmt, oxlint and, with `lint.options.typeAware` and `typeCheck` in
`vite.config.ts`, the type check. Its key is the whole repository, because oxfmt reads nearly every text file and
the config can name any file, such as a lint plugin's.

`Vp.test` runs `vp test run`. By default it runs the whole suite in one task keyed by the whole repository,
because only the config knows which files its `test.include` names and which `setupFiles` they run with. Given
`tests` globs, it runs file by file through `Vitest.files` instead: each test file's key covers its imports,
`vite.config.ts` with the repository files that imports, and every tsconfig, whose compiler options Vite's
transform reads. Those globs must cover every file the config's `test.include` names, since a test file they
miss never runs. A config names its `setupFiles` as paths, not imports, so add them with
`inputs: Files.imports("test/setup.ts")`, as well as a config other than `vite.config.ts` that `args` name with
`--config`. Vitest gets `--passWithNoTests` either way, so a repository without
tests passes, and a file-by-file job whose files the config leaves out passes without running.

`Project.standard` and `Project.alchemy` add both tasks to their checks with `vp`, which `calder gen` writes for
a repository with a root `vite.config.ts` and `vite-plus` among its root dependencies:

```ts
const shell = flake.devShells.ci;

export default Project.standard({ flake, vp: { shell, setup: Bun.install({ shell }) } });
```

`vp.test` takes `Vp.test`'s options, such as `{ tests: ["src/**/*.test.ts"], shards: 2 }`. `vp` is off unless given. The tasks are named
`check` and `test`, and a second step with either name fails the plan, so a repository that runs `vp fmt`,
`vp lint` or its tests in tasks of its own drops them when it turns `vp` on. `Environments.project` has no `vp`,
because its deploys wait only for the checks their `after` lists. Call `Vp.tasks` once and spread the same steps
into `checks` and into those lists, since a second call makes steps of the same names that fail the plan:

```ts
const checks = [...Vp.tasks({ shell, setup })];

export default Environments.project({
  stack,
  checks,
  environments: { prod: { on: { push: "main" }, after: checks } },
});
```

## Commands

```
calder gen [dir]                       # writes .calder/flake.ts, .calder/tsconfig.json, links .calder/node_modules,
                                     # and the standard .calder/ci.ts if there is none, with Vite+'s checks
                                     # (`vp`) when there is a root vite.config.ts and vite-plus
calder plan [dir] --event push:main    # what push[:branch], pr[:n], check[:ref], schedule:<cron> or
                                     # manual[:<json object>] would run; exits 1 when a path or pattern
                                     # matches no file of the working copy (jj or git); --base is the
                                     # branch a pull request or check goes into (default main); --json
                                     # prints the steps with their kind and edges
calder check [dir]                     # runs the working copy (jj or git) like a pull request, before pushing;
                                     # --release is for the full check of a release: its steps go
                                     # before nearly all that wait, and a newer one of the project replaces it
calder trigger <project> [--branch b]  # runs a branch head on the controller, follows it, and exits 1 unless
  [--inputs '{"release":"ios"}']     # it passes; with --inputs a manual run of the On.manual rules they match
calder runs [project] [--limit n]      # recent runs with their status (and failed steps, also of running runs,
                                     # and the away hosts a run only waits for), event, commit and age
calder projects                        # the projects, the latest run of each default branch, and how far a
                                     # deploying one's deploy is behind it
calder hosts                           # the hosts agents deploy, whether each one's agent is connected, the
                                     # system it runs and boots as that agent last reported, "unknown"
                                     # from an agent too old to say, or "never reported", whether it runs
                                     # its newest promotion ("runs fleet-12") or since when it hasn't
                                     # ("behind fleet-12 for 3m"), and the last switch its reconciler
                                     # started, and how it ended. Then what each
                                     # agent's jobs reserved of its memory, by whom, how much the next job
                                     # may take, and which waiting job it keeps room for
calder status <run>                    # a run's steps, how long each waited for a slot and ran, what waiting
                                     # ones wait for, why failed ones failed, and links to outputs
calder logs <run> [step] [-f] [--all]  # a step's output, or every step's with its name in front; of a failed
                                     # run only the failed steps', unless --all; -f follows until the step
                                     # ends, or the run without a step. It and the commands that follow a run
                                     # (trigger, check, wait) reconnect when the connection drops, as on each reload
                                     # of the proxy in front of the controller, and give up once it stayed
                                     # unreachable for 5 minutes
calder wait <run> [--step name]        # blocks until the run, or that step, ends and says how in one line, such
                                     # as "calder-7 failed: lint, test"; exits 0 when it passed, else 1
calder rerun <run> [--force]           # runs the run's failed steps again in the same run, also while it still
                                     # runs, with the steps they blocked; passed steps keep their result. A run
                                     # with no failed step runs again as a new run, whose steps that passed in
                                     # it, deploys and OTA updates included, keep their result unless their key,
                                     # inputs or secrets changed or a newer run deployed them since; --force
                                     # starts a new run that isn't a rerun, so deploys run again, while other
                                     # steps are reused by their key as in any new run of its event
calder merge <project> <pr>            # merges the pull request once its run on its head passes and the head
                                     # contains its base, and says where it waits and behind what, or that
                                     # it was dropped because main conflicts with it, in which files; one it
                                     # queues again it had refused or set aside says why it had; it ends
                                     # by saying to watch the pull request, which hears the rest
calder merge --cancel <project> <pr>   # takes the pull request out of the merge queue; its own run goes on
calder merge <project>                 # lists the merge queue: each base, what holds it, its requests in order
calder cancel <run>                    # run ids look like studienbuch-12
calder audit <project>                 # checks the footprint records the default branch head's plan would take
                                     # against a fresh evaluation and drops the wrong ones
calder controller --config <file>      # the service
calder worker <job>                    # started by the controller in a systemd unit, or by an agent
calder agent --url <controller> --token-file <f> --name <n> --workspaces <dir> [--slots n] [--admission cmd]
  [--memory <bytes> [--each <bytes>]]  # takes a job only while its expected peak fits beside the running jobs'
  [--headroom <bytes> [--reach <bytes>]]  # by the host's free memory instead, in uncapped units
  [--evaluation-store <store>] [--evaluations <n>]       # also evaluates builds for the controller, pushing to its store
  [--evaluator <store>]              # with --evaluator, evaluates builds for the controller instead
  [--units <dir> [--sandbox <cmd>] [--pools pr,trusted]]  # also pull requests' jobs, sandboxed
  [--deploys <host> --switch <cmd>]  # also this host's deploys (Deploy.host); --slots 0 only deploys
  [--builds <n> --publish <cmd>]     # also n builds of this platform at once, published to the cache
  [--extra-build-memory <bytes>]     # and up to n more, each as a job that takes a slot and these bytes
                                     # runs the controller's jobs for this host's platform
```

`calder <command> --help` describes each argument and flag.

An agent with `--memory` takes jobs by memory as well as by `--slots`: the controller gives it a job only
while the job's expected peak fits beside what its running jobs reserved. A job's expected peak is the most
its step needed in its last ten measured jobs (a shard's for a sharded step), which workers in a
`calder-job-<pool>@` unit report when they finish, or for a step never measured the most any step of its
project held, or `--each` for a project never measured. A job needs what its unit held at most, unless it
starved: one the kernel killed for memory, or that held at least 90% of the smallest `memory.high` or
`memory.max` of its unit and the slices above it while it stalled on memory for a tenth of its run, needs
half again that limit, and its log says so. Throttled at a limit, a job holds no more than the limit, so
its peak would keep its step on agents too small for it: t3code's lint held 4.5 GiB under the tower's 4.5
and needs 6.4. While an agent of its kind that offers slots holds the whole of a job's expected peak, the
job goes to no smaller agent, neither when it starts nor from this host's queue, and doesn't run here when
it is larger than this host's jobs may hold (`jobs.memory`). The oldest such job that waits keeps its room
on one agent, so jobs that queued after it don't take that room meanwhile. A job that no agent of its kind
holds whole runs alone on one. So `--slots` can follow the size most jobs have rather than the largest: with
10 GiB and room for two jobs at their 4.5 GiB worst case, an agent left its cores idle while half its jobs
held under 2 GiB.

An agent with `--headroom` (or `CALDER_HEADROOM`) takes jobs by its host's memory now instead of by
`--memory`, since other work on the host, such as interactive agents, takes from the same memory: every 5
seconds it tells the controller what MemAvailable holds beyond the headroom and the host's memory pressure
(PSI's `some`, the larger of avg10 and avg60). The controller then gives it a job beside its running work only
while the pressure is under 10 %, or 8 GiB lie unused (MemFree, since stalls then come from some limit within the host), and what is free has room for the job, for what each running job may still
take of its reservation, and for all of what granted holds reserved. The agent says with the free memory what
each job holds that MemAvailable no longer counts; a job past its reservation keeps no more room, though it
can still grow, and one the agent couldn't read, or any job of an older agent, counts in full, since
MemAvailable may still count what it holds, such as its page cache. The first job, or hold, starts whenever
the agent runs none, so CI always moves, whatever the host's other work holds; while the agent can't read its
host's memory, or said it more than 30 seconds ago, only that first one does. `--reach` (or `CALDER_REACH`)
then places jobs (`holdsWhole`) instead of `--memory`, which stays what a controller without live admission
fills. Its jobs run in their pool's `calder-job-<pool>-uncapped@` unit, which has no memory limit of its own
but swaps at most 1 GiB (worker-sandbox.nix), and the kernel kills jobs first when the host runs out anyway.
An older Calder ignores the environment, and agent-follow may run one while the controller advertises it: it
starts the capped units by `--memory`. Its reach only places jobs: a job reserves all of its expected peak,
however large. The controller's `jobs.headroom` does the same, but counts each running job's whole
reservation, for every job it runs itself: plans, evaluations, builds, tasks and actions, and the jobs that
take no slot, a push's branch rules, the audit's and a merge's generated files. They share one first job, and
a deploy always starts. When the host has room for one more, it goes to the job that goes first among all of
them: critical work first, background work such as the audit last, then the one that waited longest. A job
reserves what its own kind last held: a step's last ten jobs, an evaluator of a project's last ten
evaluations, a Nix build's declared `reserve` (its worker's own peak misses the build, which runs under
nix-daemon), or else `jobs.memory` over the task slots; a job adopted after a restart reserves the same again.
An idle live agent takes its first job whatever its size, and its room otherwise is what its host's memory has
free beside what its work may still take. An agent's `--headroom` is bytes above 0 and needs `--reach` or
`--memory`, and `--reach` needs `--headroom`.

An agent with `--admission <cmd>` takes each job, deploys aside, only once `<cmd> lease` prints `ready`,
and holds that admission until it closes the command's stdin, as a Mac's `builder-control` admits its
heavy jobs. Every 30 seconds it also runs `<cmd> status`, which prints JSON whose `blocked_reasons` say
why the host admits no new job, such as m1 below builder-control's disk floor or on battery. While there
are any, the agent offers no slots and the controller gives it nothing but its deploys: its jobs go to
another agent, an evaluation to another agent that evaluates or to the controller, and what waits for
its platform says why, such as `an agent of aarch64-darwin that builds to take it; m1's host admits no
jobs: 12.0 GiB free, below the 30 GiB floor`. A status that fails or prints something else admits. On
28 Nov m1 sat below its disk floor for hours while its agent took jobs that waited in `lease` without a
line, and two merge trains with them. A Mac that stands in for another (builder-standby) takes over once
the other offers no slots.

An agent with `--evaluation-store <store>` takes the controller's build evaluations too, the job the first
build a plan left unevaluated starts, and an evaluator agent (`--evaluator <store>`) only those: no task or
setup of its platform. Evaluation needs a fast host more than any other job: infra's 25 builds took 648 s to
evaluate on srv-2 under Calder and 111 s on dev-hauke. While one is connected, every run evaluates on an
agent, in a slot of the agent's rather than the project's evaluation slot, and in the run's pool: the flake
is the run's code, and Nix's pure evaluation still reads any file its user can and copies it into the store
(`fetchTree` with a wrong hash), so a pull request's runs in its pull-request unit, where neither the
agent's token nor the store's key is, and its records count for pull requests only. An evaluator agent runs
its workers as its own user, beside its credentials, so it takes no pull request's. An agent takes an
evaluation only while it fits its `--memory` like a job. One evaluator is all it needs, since a new one goes
on before it outgrows its share, so it gets in with room for what one evaluator of the project's last ten
evaluations held at most (an evaluation reports its largest evaluator's memory and its worker's), and never
waits for more than the 5.25 GiB one may take. More evaluators, up to four for four attributes or more,
only make it faster: it gets them where the agent has 5.25 GiB for each that no waiting job could use,
reserves what each is expected to hold, and learns from its job how many it got memory for. Unlike a task
it also goes to an agent too small for all of it, whose memory its evaluators then start over within. The
oldest evaluation no agent has room for keeps it, like the oldest such job, on the agent with the most
left, of those it fits whole first, since everything else in its run waits for it. It goes to an agent it
fits whole first, then to an evaluator agent, then to a Linux one, whose evaluations record their
footprints. Hosts that sleep aren't woken for one. The worker runs no `.calder/ci.ts`: only Calder's
evaluator and `nix eval`, with the
builds an import from a derivation needs. Only report lines carrying a tag the evaluator draws for each
`nix eval` count, so the flake's own code can't trace one. Its memory budget is its unit's, so
`--evaluation-store` needs `--units` and no `--sandbox` (a Mac's default-branch jobs run outside a unit, and an
evaluation there would have none). It evaluates a full mirror of the project that
the agent keeps under `<workspaces>/.mirrors` and fetches from the controller, and fetches the flake's
inputs from other repositories of the forge from the controller's mirrors too, through the job's socket in
a unit, as a local evaluation does, so Nix gets the same source and `revCount`, and so the same
derivations, as from the controller's mirror. It then pushes the derivations with their closure to
`<store>`, the controller's store (`nix copy --derivation --to`), which sends only what the controller
lacks: 8 s for infra's builds when it lacks nothing, 322 s for their whole closure of 51,000 paths. A worker
in a unit asks its agent to push them (`POST /push` on its socket), which takes only derivations' paths.
Pulling them from the controller took longer than 12 minutes, since it asks for each path in turn. Each
derivation has a garbage collector root in `<workspaces>/.derivations/<job>` from when its evaluator
reports it until the push ends: Nix holds it only while the `nix eval` that wrote it runs, and a collection
before the push deleted fleet's in 4 of 8 runs on 14 Dec. A derivation a collection took before its root
came, because `nix eval` exited before the worker rooted its last reports, is evaluated once more. The pool's
retention removes the roots of a job that died. The
evaluation counts once every derivation is valid in the controller's store. When the agent's job failed,
such as when its push did, an agent tries once more, from its cache of what it evaluated, before the
controller evaluates the builds itself: on 4 Dec srv-2 took 25 to 72 minutes for fleet's, which dev-hauke
evaluates in 5. The controller evaluates them at once when no agent took the job, when a derivation is
missing, when no agent that evaluates has been connected for 10 minutes, counted from the controller's
start too (a loaded controller cuts its agents off for seconds at a time, for hours on a bad day, and a
restarted one drives its runs again before any agent can connect), or when the connected ones stayed
connected for two minutes without a job or taking this one (ones that offer no slots, say), and says so in
the step's log. Behind busy agents it waits, since its turn there comes sooner than the controller's own
evaluation would end, and so it does behind a build's `reserve` on an agent's host, for up to 15 minutes
from when the reserve was granted. An agent's evaluation that runs 40 minutes is stopped 5 minutes later,
as a step past its timeout is, and the evaluations behind it go on. Builds the agent couldn't evaluate, such
as one that imports another system's build or outgrew its memory, the controller evaluates after it, and a
build that evaluates alone after a failed evaluation of them together always does so on the controller. An
evaluation keeps the controller's system on an agent of another, since a record counts only under the
system it was made for. The agent's log says which Nix it evaluates with, and warns when its version or
import-from-derivation setting differs from the controller's, since the controller's plans then can't take
its records. Its pull requests' and trusted runs' evaluations keep separate caches. Attribute paths reach
Nix as data, never as part of the expression, and a plan whose steps name a path outside the grammar (names
of letters, digits and `_'+-`, or those and `.` in double quotes) fails. An attribute whose reported
`drvPath` or `outPath` isn't a path in the store didn't evaluate, wherever it was evaluated, and the
controller drops an agent's evaluation that reports one, since those paths go to Nix commands as arguments.

An agent gets jobs only while it has the controller's compatibility version (`compatibility` in
`packages/calder/src/Protocol.ts`), so deploying the controller stalls agents only when that version
changed. The UI lists each agent's version and Calder build and marks an agent of another version as
incompatible. An agent on another build still gets jobs, whose worker then may not know an option their pipeline
uses, so the controller has such agents switch, one at a time and the one with the most jobs first: it takes no
new jobs but its host's deploys, and restarts onto the controller's build once its own have ended
(`calder-agent-follow`, nix/modules/README.md). A job only it has room for waits for it. After an hour, or 10
minutes without a job, it takes jobs again, and is asked anew two hours later. `calder hosts`
lists the agents on another build. A reconnecting agent reports the workers it still runs, and the controller stops those it
doesn't know before it gives that agent new jobs. An agent that restarts stops the workers its earlier run
left behind before it takes jobs, from the pids it keeps in `<workspaces>/.workers`.

A controller that stops leaves its workers running, and the next one takes them over from its journal
(the `jobs` table): steps' and plans' workers on its own host, and every step's worker on an agent, deploys
and evaluations included. A job on an agent is journaled with the agent that took it before that agent
hears of it, so the next controller knows every worker an agent reports. An adopted worker keeps its
slot, its workspace and the deploy lease it holds, and its step takes its result. An agent that comes back
without the worker, or stays away for 5 minutes (30 for a deploy), lost it, and its step runs it again.
A worker's result that comes before its step does waits for it until its run has ended.
The next controller stops the workers it doesn't know, and those no step took over within 10 minutes.
Stopping them itself would wait on `systemctl stop`, which needs polkit, and the host switch that restarts
the controller stops polkit at the same moment, so srv-2's controller hung until systemd killed it two
minutes later.

When a restart cuts off work the controller does for a worker, such as publishing a deploy's system to the
binary cache, the worker asks the next controller to do it again; a worker's calls keep trying for 15
minutes once the controller is gone. Publishing copies only what the binary cache lacks, so the next
controller goes on from where the cut-off publish got. systemd stops the controller with a SIGTERM to every
process of its unit, nix-cache-publish included, and on 8 Dec the stopping controller still answered its
workers for 20 s. So a publish that a stop signal ended is no failure: the worker's call ends as cut off,
and the worker asks again. A SIGKILL, such as the OOM killer's, still fails it. A worker call that dies
fails alone, and the worker's other calls go through. Effect's RPC server fails them all by default, and on
8 Dec a deploy's failed publish took its result with it, so the controller counted the deploy lost and ran
it again.

A job whose worker ended without a result runs again, three times in all: an agent lost it, its agent was
away for 5 minutes, or its worker exited on the agent before it sent one. It waits for the controller's slot
again, where an agent that frees up may take it, or for an agent of its platform. The third such end fails
the step with the reason and `(attempt 3 of 3)`. A worker that died on an agent runs once more on the
controller's host, or on an agent of its platform where it needs one. A step shows running
only while one of its jobs runs, and queued otherwise until it ends.

A plan whose worker the kernel killed for memory, or that exited without a result, runs once more, once that
worker's unit has ended. It waits for a plan slot again, and the run says why it planned twice in `calder
status`, on its page and in its pull request's comment. A second such end fails the run with both reasons and
`(attempt 2 of 2)`. A plan that failed with an error of its own or timed out doesn't run again.

`GET /idle` on `listen` says whether a restart of the controller would cut anything off: `200 idle` while
the next controller would adopt every job's worker and none holds a deploy lease, or 503 with a line for
each job it would cut off, such as `infra-912 plan starts over` or `infra-912 deploy-srv-1 holds the deploy
lease infra`. What nobody adopts starts over, such as a push's plan that only reads ci.ts, the nightly
audit and a merge's generate job; a job that still waits for an agent only waits again. srv-2's switch
restarts the controller at once.

The controller wakes agents whose hosts sleep while idle. Its config's `agents.wake` lists them, each
with its `name`, `platform` and the `command` that wakes its host, such as
`["systemctl", "start", "calder-wake@tower.service"]`. While a job waits for a platform and no connected
agent of it has a free slot, the controller runs the command of each listed agent of that platform that
is away, in the background. It wakes a host at most once per two minutes and waits for one wake to settle
before the next. The step's wait reason reads `an agent of x86_64-linux to take it; waking tower`, and
its log says `tower connected after 41 s` once the agent is back. A command that fails, or an agent that
doesn't connect within three minutes, leaves the step waiting with that reason until a later wake works.

Promotion endpoints sleep too. An entry of the config's `fleet` is the endpoint's URL, or
`{ "url": "http://tower:18100", "wake": ["systemctl", "start", "calder-wake@tower.service"] }` for a host
that sleeps while idle. A deploy asks every endpoint's `/health` (`{"ok": true, "apps": [...], "system":
"aarch64-darwin"}`) which apps it runs and which Nix system it has; an endpoint that reports no system
counts as the controller's, as does a project's configured target that doesn't answer, which then fails its
preflight. One that doesn't answer is asked again every 5 seconds for a minute, and one
with `wake` for five minutes, while the controller runs its command in the background at most once per
two minutes. An endpoint that still doesn't answer is unreachable, and the promotion deploys nowhere,
unless its entry has `"optional": true`: then the promotion leaves it out with a warning, so a
workstation that is down doesn't hold back every project's deploy, and it gets the next release it is
up for. An optional host that answers is a target like any other, and hosts deploy in `fleet` order, so
list optional endpoints last.

## Two addresses

The controller listens twice, and a third time with a Tangled knot (below). `listen` is for the private network: Gitea's webhook, agents and their
workers (who fetch revisions at `url`), the CLI and the UI at `/`, which shows runs and leads to the app for what
changes one. `web` is the UI for everyone else, at the path of `publicUrl` (`/app`), for a proxy to expose: it serves only
the UI and its RPC, and sends people to `url` for outputs. It lets in only the accounts in `web.users`, once
they signed in at `web.pds`.

People sign in with an AT Protocol account, through OAuth at their account server. Calder asks for the scope
`atproto`, which proves the account's DID and grants nothing else, and revokes the grant once it has the DID.
It looks up which account server that DID names, and refuses the sign-in unless it is the one that answered.
Then the DID has to be in `web.users`; handles don't count. The app's RPC
takes connections from the app's own page alone (its `Origin`). The account server knows Calder by
`<publicUrl>/auth/client-metadata.json`, so it has to reach `publicUrl`. With a `publicUrl` of
`http://127.0.0.1:<port>/app` a controller on your machine signs you in without that.

A sign-in ends after 10 minutes, when it completes, or when the controller restarts. Sessions last 30 days and
are signed with a key the controller keeps in its state directory; `<publicUrl>/auth/sign-out` ends one in that
browser, and taking an account out of `web.users` ends all of its sessions.

In the fleet, `https://calder.schnau.dev` serves the website at `/` and the app at `/app/`, and agents and the CLI
use `https://ci.schnau.dev` on the Tailnet (`$CALDER_URL`).

### The operator token

`calder merge` (also with `--cancel`), `check`, `trigger`, `rerun`, `cancel` and `audit` carry the operator token. The controller reads its
own from the file `operator.tokenFile` names, and the CLI from `$CALDER_OPERATOR_TOKEN_FILE`, else
`~/.config/calder/token`, anew for each call. In the app the sign-in stands for it. `operator.calls` says what
becomes of a call on `listen` without it, or with another one:

- `log`: the controller writes a line and lets the call pass. This is how to find the callers that still need the
  token before you change to `refuse`.
- `refuse`: it writes the line and refuses the call. The CLI then says which file it read, and what is wrong with it.

The line names the call, its project, run or repository, the address it came from, and the build of the CLI:
`operator call passed, token missing: merge ebb from 100.64.0.7 through 127.0.0.1, build 6ys2g2bqvg8b`. The address
before `through` is the one a proxy on the controller's host saw. `build unnamed` is a CLI from before it sent the
token, such as an open shell's, or a page someone opened before the controller restarted.

`calder check` also has to have pushed its commit: the controller runs only the one that `refs/calder/check/<key>`
has at the forge.

## Tangled

With `tangled` in its config, the controller also runs the repositories of one Tangled knot, which
projects name by their DID. A repository of one of `tangled.owners` becomes a project once it names
`tangled.spindle` as its spindle and carries `.calder/ci.ts`. A project of the same name keeps its name, its
secrets and its deploys; `projects.<name>.repo` is the way to move it.

Every 10 seconds the controller asks the knot for its repositories' revisions, which any push or record moves,
and looks at those that changed. Anyone may open a pull request on a public repository. Calder runs one only while
the repository's owner or a collaborator submitted its newest round, and doesn't even fetch another's code. A
collaborator's pull request from a fork, or without a source branch, runs like a fork's. While the repository has
the source branch, the pull request's head is that branch's tip, also before a round says so.

Calder writes to the knot with an account of its own, `tangled.bot`, which the repositories' owner makes a
collaborator. Its app password signs in at its PDS, which mints tokens of a minute. Without `tangled.bot` Calder
only reads public repositories and serves their checks. With it, Calder

- reads, fetches and runs the private repositories it is a collaborator of. The knot tells everyone else that
  there is no such repository;
- comments on pull requests, and edits its comments in place;
- submits a round when a push moves the branch of an open pull request. Calder's own round counts as a
  collaborator's, so only a pull request whose newest round is one already gets it, and only for a branch of the
  repository itself. A stranger's pull request stays a stranger's, also when it names the repository's branch;
- merges, alone or in a train (`calder merge`). Calder makes the merge commit in its mirror, pushes it to the base
  only while that is where it was, and then marks the pull request's ticket `completed`. When the controller stops
  in between, the queue finds the head in the base after the restart and marks the ticket then.

Comments on Tangled say which step or merge failed and not why, since anyone can read them, a private repository's
once it becomes public, and the message may name a private host.

Only one of the controllers that serve a repository may have the account: each submits every round it finds missing.

Tangled reads checks from Calder instead of being sent them. The controller answers on a third listener,
`tangled.listen`, for a proxy to expose at the spindle's host, and serves nothing else there:

| Request                                           | Answer                                                                                        |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET /.well-known/did.json`                       | The spindle's DID document                                                                    |
| `POST /xrpc/org.tangled.event.notifyEvent`        | Asks the knot what changed now, at most once a second. Calder doesn't read what the call says |
| `POST /xrpc/org.tangled.space.notifyWrite`        | The same, for a write to a private repository                                                 |
| `POST /xrpc/org.tangled.space.notifySpaceDeleted` | The same, for its deletion                                                                    |
| `POST /xrpc/org.tangled.ci.declareRepo`           | The same, for a private repository whose owner chose Calder in the web app                    |
| `GET /xrpc/org.tangled.ci.queryPipelines`         | The newest runs of a repository's pushes and pull requests, or of up to 250 commits           |
| `GET /xrpc/org.tangled.ci.getPipeline`            | One of those runs                                                                             |
| `GET /xrpc/org.tangled.ci.subscribePipelineLogs`  | A WebSocket that sends a link to Calder's own page of the step, or of the run, and closes     |
| `GET /xrpc/org.tangled.secret.listSecrets`        | None, for any repository: Calder keeps no secrets for Tangled                                 |
| Any other `GET` or `POST` under `/xrpc/`          | 501, so that the web app can say what Calder doesn't do, such as retry a run or add a secret  |

Anyone may call these. A run shows as a pipeline with the run itself as the workflow `calder` and its steps after
it, by name, status and time. In place of a workflow's log the web app shows one line, a link to Calder's log,
behind the sign-in at `publicUrl`, and a failure says no more than that either. A run from before the project had
this repository isn't there. Requests read the journal and check tokens one at a time, and past 32 waiting they
get a 503.

A private repository's runs go to its members alone. The web app asks the knot for a token
(`org.tangled.repo.mintToken`), which the knot signs for whoever may read the repository, for one method and a
minute at most. Calder takes each token once, and then asks the knot whether that member still is one. Everyone
else gets the answer an unknown repository gets: without a token, or with one that expired, was used before, or is
for another spindle, method or repository. Calder makes the same requests and waits as long for both, namely for
the knot's next list of public repositories, a second or so.

- **A collaborator who is removed** gets nothing from their next request on.
- **A repository that becomes public** is public from the next request on, with the runs since then. The earlier
  ones stay its members', since they may name branches that were deleted while it was private.
- **Logs of a private repository stay on the controller's host**, since the journal and what goes to the collector
  leave it. Lines that name the repository, its project or one of its runs go to
  `private/controller-<date>.log` in the state directory, and its steps' output to `private/<run>.log`, where the
  app and `calder logs` read it, both for `retention.days`. Its spans and the gauges that name it go nowhere, so
  nothing alerts on its failing steps. The queue lengths and wait times ("How long jobs wait") count its jobs too,
  without naming it. `telemetry.private` sends all of it where the rest goes. A repository counts as private until
  the knot lists it as public, also while the controller starts.
- **What Calder keeps:** the knot's public key for 5 minutes, and its account's tokens to read with for 40 seconds.
  The knot checks at each read whether the account still may.

## Projects and history

A repository of one of the controller's `owners` becomes a project once a push, a pull request or `calder check`
brings `.calder/ci.ts`, or once its default branch carries it. At startup the controller forgets enrolled projects
that never ran and whose default branch has no `ci.ts`, and then removes their mirrors.

A project keeps its name, runs and history when `projects.<name>.repo` in the controller's config names another
repository. The new repository counts its pull requests from 1 again, so as it starts the controller forgets what
it kept of the old one's: their comments, merge requests and handled closings. It keeps them when Gitea only
renamed the repository. Flake inputs that still name the old repository come from the project's mirror, and the
old repository becomes no project of its own. Change `repo` while the project's merge queue is empty and none of
its pull requests' runs is unfinished.

Finished runs keep their steps, shards and test results for `retention.days` in the controller's config (30 by
default). After that those go, and so do results Calder won't reuse. A result stays while it is the newest for its
key or a run inside the window reused it, and its run keeps a row without its plan. The newest run of each branch
and pull request keeps its row too, so the catch-up after a restart doesn't start it again. Each project's newest
planned run stays whole. Extracted `.calder/` directories go after a day without use. Task outputs have GC roots in
`gcroots/` under the controller's state directory while a step of a run inside the window or a passed result names
them, so Nix's garbage collector leaves them alone; reuse skips a result whose outputs left the store anyway. A day after its end, a run's tasks give up their lists of input and test
files, most of what a run takes, one run at a time while nothing else uses the database: its plan has the same
lists, and a rerun in place takes them back from there.

## When the default branch fails

The controller exports the OTLP gauge `calder_failing_runs` every minute, one series per step that failed in the
trusted runs of a default branch (pushes, schedules, manual runs, and the runs after a pull request closes):
in how many of those runs in a row it failed, and 0 once it passed again, was reused, or exited with its `skipCode`.
A blocked step and a stale deploy's skip neither fail nor pass, so a deploy blocked by a failed build counts the
build. A step that died in a run that was cancelled or replaced doesn't count. A run that fails before it plans
counts as the step `(plan)`. A step stops counting once a newer run of the same event plans without it. The series'
labels `since`, `first_run` and `url` say where the streak started and hold still while it lasts, also once retention
prunes that run, so an alert on the gauge fires once per streak; in the fleet, infra's `CalderStepFailing` sends it to Telegram.

It also exports `calder_step_last_passed`, one series per step of the newest planned run of each event on a
default branch: the Unix time the step last passed or was reused in a trusted run, or the start of the retention
window if it didn't. A deploy that passes only once its target runs the default branch's build (a host that
already runs it, or one it just deployed) says through it how long the target has lagged: infra's
`HostBehindMain` alerts on it.

When the run of a merge on the default branch fails, Calder comments on the merged pull request that it isn't
shipped yet, and edits that comment once a run that includes the merge passes.

## How long jobs wait

The controller exports how long jobs wait and for what, every 15 seconds, without run or step names:

| Metric                 | What it says                                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `calder_queue_length`  | Gauge: the jobs that wait now                                                                                                                                                                                 |
| `calder_wait_duration` | Histogram: the seconds a job waited for one `reason`, once it no longer waits. A job that waited for two counts once for each, so the sums add up to all the time waited; one that never waited doesn't count |

- `pool` is the controller's pool (`plans`, `evaluations`, `builds`, `tasks`, `actions`, or `unslotted` for jobs that
  need only memory), `agents` for jobs that go to agents, `reserves` for a build's `reserve` on an agent, or `steps` for
  steps that wait for other work before they queue. `builds`, `agents` and `reserves` also have a `platform`.
- `reason` is `slot`, `memory`, `refused` (an agent's host takes none for now, such as for its disk, its maintenance
  or its power), `agent` (none that runs such a job is connected, or a task waits here for one elsewhere) or
  `dependency`.

A wait's reason is read every 15 seconds, so a change of reason counts from the next reading. Waits of a deploy for its lease
or its host's switch aren't in it. The histogram starts over when the controller restarts.

```promql
sum by (reason) (increase(calder_wait_duration_sum[1d])) / 3600                                     # hours waited a day
histogram_quantile(0.9, sum by (pool, le) (rate(calder_wait_duration_bucket[1h])))   # p90 per pool
```

## Reruns and the merge queue

`calder rerun <run>`, the UI's Rerun and, on a run that still runs, its Rerun failed, run what failed again in the same run: each failed or died step and
each step downstream of one that ended without passing, such as one it blocked, go back to pending, and the
run's log of each says why. Steps that passed keep their result, and a step that hasn't started yet waits for
what runs again instead of being blocked by it. A build that keeps its result and that a step running again
reads stays rooted until the run ends again while this store holds its output. One this store lost runs again
before that step, as in a new run: it takes the output the binary cache still has, or builds. studienbuch-987's
bundle had left both by the time its preview was rerun, so each rerun's publish failed with
`nix-cache-sign: not all paths are valid`. The rerun itself never waits on the binary cache. This works while the run still runs, so a build that lost
its connection to a remote builder runs again at once and not after the run's other steps ended, and after
it ended, which reopens it. A run that has no failed step, or that was cancelled or never planned, runs again
as a new run instead, and `--force` always starts a new run that isn't a rerun: deploys run again, and other
steps are reused by their key as in any new run of its event.

Every 10 minutes the controller has the binary cache keep, for its retention from then on, the builds that unfinished
steps of its running runs still read, whether the run built or reused them (the publish command's `--renew <path>...`, which
passes over paths the cache no longer has). On 24 Dec a run reused t3code's release, the cache deleted it 43 minutes later, and the
promotion died of it. A step whose build is gone all the same, such as because the cache's disk ran full, says so, and
`calder rerun <run>` builds it again. A build whose output couldn't be published passes, and `calder status` says why
it isn't in the binary cache.

`calder merge <project> <pr>` queues a pull request. Calder merges it once the newest run of its head passed
and its head contains its base; a pull request behind its base gets the base merged in first, a merge Calder
makes in its mirror and pushes to the branch only onto the head whose run passed. A run that fails keeps the
request: Calder says so once on the pull request and merges it once a rerun of that run passes, or the run of
a new push does. Meanwhile the request doesn't hold its base, so other requests merge. A head the base
conflicts with is dropped: `calder merge` lists it as `dropped`, with the files, and one comment on the pull
request says so. A push to it queues it again. Asked to merge it again at the same head, Calder checks the
conflict anew and keeps it dropped while the base still conflicts in one of those files. While Gitea hasn't
taken all statuses of the head, the merge waits for them for up to 10 minutes. A merge Gitea refuses
ends the request with a comment. So does a change of the pull request's base, which whoever opened it may make
without write access: Calder merges only into the base it had when the merge was requested. And so does a pull
request that becomes a draft, which `calder merge` also refuses to queue. `calder merge --cancel` takes a request
back: the pull request's own run goes on, a train that has it is made again without it, and one that landed
already is refused. `calder merge` on a
pull request Calder dropped, set aside or refused queues
it again and first says what Calder said then; asked again for one that waits, it keeps its place and what
Calder said of it. A pull request from a fork is refused at once. How a request ends reaches its pull request:
Calder comments when it drops, sets aside or refuses it, or when an error ends it, and the pull request reads
merged once it lands. Calder also comments when it holds one, such as for a failed run or a train that left
it out. So whoever asked watches the pull request rather than asking again. While a train's run or an update's run
is pending, it holds its base, and the base's other requests wait for it. `calder merge` says what holds each
base, as the queue's last tick found it, with the first step of that run that waits and what for, and each
request's newest run. While Calder makes a train or an update, it says of which pull requests, for how long
already, and which generated files it builds.

Green pull requests behind their base merge together in a train: the base with each head merged in, in the order
they were requested, which gets one run. A head that doesn't merge into the heads merged before it stays out of
that train, and its request says so, naming the files, as does one comment on its pull request; one that
conflicts with the base itself is dropped. A train whose run failed for its hosts rather than its checks,
because it couldn't be planned or only steps that died failed it, such as an evaluation killed or an agent gone,
runs again as it is, up to three tries. A train whose checks failed never runs again as it was. Calder halves
it: the first half of its members, merged again, runs as a train, and lands if it passes; either way the half
that holds what breaks it is halved next. Once one member is left, it is the pull request that breaks the train
on top of those that landed. Calder sets it aside, with one comment naming the train runs it failed and the pull
requests that landed without it, and trains the others without it. A push to it, or `calder merge` again, puts
it back in the queue.

A repository that commits files it generates, such as a model's JSON, names in `Calder.project({ generated,
rules })` the flake outputs that hold them at their paths in the repository (`generated:
[flake.packages.generated]`). Calder then makes its merges itself, a train's and the base's into a branch, which
it pushes there only onto the head whose run passed. An update, and a train once all its members are merged,
builds those outputs in order, each for the merge with the files of those before it, and takes their files, so
two pull requests that each regenerated them merge into files that are neither stale nor conflicting: a conflict
in the content of those files alone is none. So a train's generated files are right in its last merge only:
those before it, which the base's history then has too, keep what Git's merge or the merge before made of them.
A member that conflicts in another file has the train build them once more, to learn whether that file is
generated too; the first train after the controller starts does so for the first conflict. Their flake is the
pull request's code, so a pull-request worker builds them, in its sandbox, and the controller only reads the
store path it reports. Every output has to build and may change only its own files, or the merge isn't made: a
train that can't be built is merged again with a build per member, which leaves out the pull request that breaks
it, and tries that one again in an update of its own, which ends the request with why if it fails too. The base
branch's pipeline decides, as the newest plan of its pushes, schedules and manual runs says. A push of a branch
other than the default that no push rule names isn't planned, so merges into such a branch regenerate nothing,
and neither do merges into a branch none of whose runs a Calder with this has planned yet. A pull request's own
run still checks its head as pushed, so a pull request that didn't regenerate its own change fails before it
merges.

Files that only a command can regenerate, such as the hash of a lock file's dependencies, which takes a fetch,
are `regenerated: [{ files, run }]` in `Calder.project`. A merge whose conflicts are all in such files, in their
content, runs the command of each entry whose files conflict, in a pull-request worker, at the root of an export
of the merged tree, conflict markers and all, and takes the files it names from what it leaves; then the merge's
`generated` outputs build. In a train it runs for each member that conflicts in them, on what the members before
left, while the outputs build once, at the end. A merge with no conflict in them runs nothing, and a conflict in
any other file still drops the pull request. The command has to exit 0 and leave each file a regular file
without conflict markers, or the merge isn't made and the request ends with why.

A project whose pushes deploy converges on its default branch's head. Its deployed revision is that of the newest
passed push, or of a passed schedule or manual run that deploys (a nightly that only checks doesn't count), whose deploy
didn't give way to a newer run's.
`calder projects`, the overview and the project's page say how many first-parent commits and how long the head is
ahead of it. When the head's push run failed at a step on a deploy's critical path, such as the deploy or the build
it ships, the controller reruns that run, which repeats only what didn't pass: 10 minutes after the first failure,
then after twice the wait of the last, up to 6 hours, until it passes or the head moves on. Each rerun of a run in
place counts as a failure of its own. A failed check isn't
retried, and a task that exited with its `noRetryCode`, such as a store build the store refused for a setting
only a person changes, starts no rerun either; a rerun that another failed step starts runs it again too.
`retryDeploys: false` in a project's configuration turns the reruns off.

## Layout

| Path              | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`   | `@calder-ci/core`: the API and the plan engine (`Calder.plan` is pure and testable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/std`    | `@calder-ci/std`: `Environments.project`, `Project.standard`, `Project.alchemy` and `Alchemy`, `Npm.publish`, `Expo` (runtime versions, EAS updates, TestFlight, Play internal, Play promotion by versionCode), `Release.promote` (deploy lease, a release per host system, preflight, head check, fencing token, every host at once, then each host's status until the revision is active or waits for a pre-deploy task such as `wait-for-idle`, readiness once every host activated; fails when a host can't be reached, none runs the app, a host's system has no release, or a host's update exits non-zero or doesn't settle within 10 minutes plus the release's pre-deploy and health startup timeouts), `Pnpm.install`, `Bun.install`, `Vitest.files`, `Vp` (`vp check` and `vp test`) |
| `packages/api`    | Schemas and the RPC group the UI speaks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `packages/calder` | The CLI: controller (Gitea webhooks, runs driven from a SQLite journal, statuses, leases, agents, egress proxy), worker and agent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `packages/ui`     | The web UI (React, Vite), served by the controller                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `sdk`             | What `.calder/node_modules` links to, so ci.ts and the worker share one copy of Effect, and the tsconfig `.calder/tsconfig.json` extends                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `site`            | The website, plain HTML, CSS and JavaScript that the flake packages as `packages.site` and the proxy serves at `/` of https://calder.schnau.dev                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `nix`             | The flake's packages, and the NixOS and darwin modules that run the controller, agents and deploys on a host (`nix/modules/README.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

```
bun install
bun run check   # vp check: oxfmt, oxlint and the type check of every package
bun run test    # vp test run on Node, then on Bun
nix build .#calder
```
