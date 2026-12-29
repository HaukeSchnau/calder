# The Calder controller and its worker units. The controller holds every secret; planning, tasks and
# actions run as calder-pr, calder-fork, calder-trusted or calder-default-branch in template units the
# controller may only start and stop (polkit), so it can't run code as any other user.
{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.calder.controller;
  # The workers share the jobs' slice of this host's Calder agent (agent.nix) when it has one, whose
  # slice holds all of CI on the host.
  jobsSlice = "${config.services.calder.agent.slice or "calder"}-jobs";
  stateDir = "/var/lib/calder";
  runtimeDir = "/run/calder";
  credentials = "/run/credentials/calder.service";
  # Forks' pull requests have a pool of their own, so nothing a fork's job writes reaches a same-repo
  # pull request's job, whose plan the default branch may take. So do runs of the default branch, the
  # only ones that get its secrets (defaultBranchSecrets): nothing another branch's trusted job or a
  # pull request's preview writes reaches them.
  pools = [
    "pr"
    "fork"
    "trusted"
    "default-branch"
  ];
  sandboxed =
    pool:
    builtins.elem pool [
      "pr"
      "fork"
    ];
  sandboxedPools = lib.filter sandboxed pools;
  idOf = name: cfg.ids.${name} or { };
  projectSecrets = lib.unique (
    lib.concatMap (p: lib.attrValues p.secrets ++ lib.attrValues p.defaultBranchSecrets) (
      lib.attrValues cfg.projects
    )
  );
  credentialName = secret: "secret-" + lib.replaceStrings [ "/" ] [ "-" ] secret;
  # Exits 0 while restarting the controller cuts nothing off, and prints what it would cut off otherwise.
  idle = pkgs.writeShellScript "calder-idle" ''
    exec ${lib.getExe pkgs.curl} -sS --fail-with-body --max-time 10 http://127.0.0.1:${toString cfg.port}/idle
  '';
  # What agents run: this controller's Calder for each platform, `package` for its own system unless
  # `agentPackages` names one. Only the paths, so building them isn't part of the host's system.
  # `controller` is the controller's own, which its workers run.
  agentCalders =
    lib.mapAttrs (_: calder: builtins.unsafeDiscardStringContext "${calder}") (
      { ${pkgs.stdenv.hostPlatform.system} = cfg.package; } // cfg.agentPackages
    )
    // {
      controller = builtins.unsafeDiscardStringContext "${cfg.package}";
    };
  # Agents follow the controller that runs, so the controller writes their list when it starts. A switch
  # that leaves the controller running must not move agents to a build of another compatibility version
  # (Protocol.ts), which would get no jobs from it.
  agentsDir = "/run/calder-agents";
  configFile = pkgs.writeText "calder-config.json" (
    builtins.toJSON {
      listen = {
        host = "0.0.0.0";
        inherit (cfg) port;
      };
      inherit (cfg) url publicUrl;
      web = {
        listen = {
          host = "127.0.0.1";
          port = cfg.web.port;
        };
        inherit (cfg.web) pds users;
      };
      inherit stateDir runtimeDir;
      sdk = cfg.package.sdk;
      ui = cfg.package.ui;
      workerCommand = [ (lib.getExe cfg.package) ];
      system = pkgs.stdenv.hostPlatform.system;
      gitea =
        if cfg.gitea == null then
          null
        else
          {
            inherit (cfg.gitea) url;
            tokenFile = "${credentials}/gitea-token";
            webhookSecretFile = "${credentials}/webhook-secret";
          };
      tangled =
        if cfg.tangled == null then
          null
        else
          {
            inherit (cfg.tangled) knot spindle owners;
            listen = {
              host = "127.0.0.1";
              inherit (cfg.tangled) port;
            };
            bot =
              if cfg.tangled.bot == null then
                null
              else
                {
                  inherit (cfg.tangled.bot) pds account;
                  passwordFile = "${credentials}/tangled-bot-password";
                };
          };
      promotion.tokenFile = "${credentials}/promotion-token";
      operator =
        if cfg.operator.tokenFile == null then
          null
        else
          {
            tokenFile = "${credentials}/operator-token";
            inherit (cfg.operator) calls;
          };
      placementKeyFile = if cfg.placementKeyFile == null then null else "${credentials}/placement-key";
      agents = {
        keyFile = if cfg.agentKeyFile == null then null else "${credentials}/agent-key";
        wake = cfg.agentWake;
        deploys = cfg.agentDeploys;
      };
      cache = {
        inherit (cfg.cache) url publish;
      };
      inherit (cfg) host egress telemetry;
      jobs = {
        mode = "systemd";
        slots = lib.filterAttrs (_: v: v != null) cfg.slots;
      }
      // lib.optionalAttrs (cfg.jobMemory != null) { memory = cfg.jobMemory; }
      // lib.optionalAttrs (cfg.headroom != null) { inherit (cfg) headroom; };
      inherit (cfg) owners untrustedBranches;
      fleet = map (e: if builtins.isString e then e else lib.filterAttrs (_: v: v != null) e) cfg.fleet;
      projects = lib.mapAttrs (
        _: p:
        lib.filterAttrs (_: v: v != null) {
          inherit (p) repo defaultBranch targets;
          secrets = lib.mapAttrs (_: secret: "${credentials}/${credentialName secret}") p.secrets;
          defaultBranchSecrets =
            if p.defaultBranchSecrets == { } then
              null
            else
              lib.mapAttrs (_: secret: "${credentials}/${credentialName secret}") p.defaultBranchSecrets;
          largeEvaluations = if p.largeEvaluations then true else null;
          retryDeploys = if p.retryDeploys then null else false;
          reach = if p.reach == [ ] then null else p.reach;
        }
      ) cfg.projects;
    }
  );
  tools = with pkgs; [
    config.nix.package
    config.systemd.package
    bash
    btrfs-progs
    coreutils
    diffutils
    findutils
    gawk
    git
    gnugrep
    gnused
    gnutar
    gzip
    which
    xz
  ];
  # A worker runs the Calder of the controller that runs, as agents do (agent-follow.nix): a switch
  # leaves the controller running until it is idle, and a newer worker beside it read the older
  # controller's pipeline SDK with another copy of effect, whose schemas decoded a task's value to
  # nothing (beetkompass-214). The running controller wrote agents.json when it started; one written
  # before `controller` was in it names the controller's build for its system, where the host lists
  # that. CALDER_PACKAGE keeps the build alive for as long as a process of it runs: Nix's garbage
  # collector finds store paths in processes' environments.
  worker = pkgs.writeShellScript "calder-worker" ''
    calder=$(${lib.getExe pkgs.jq} -r --arg system ${pkgs.stdenv.hostPlatform.system} '.controller // .[$system] // empty' ${agentsDir}/agents.json 2>/dev/null || true)
    [[ -n $calder && -x $calder/bin/calder ]] || calder=${cfg.package}
    CALDER_PACKAGE=$calder exec "$calder/bin/calder" worker "$1"
  '';
  # A pool's unit, capped or uncapped. With `headroom` the controller starts the uncapped one (Jobs.ts
  # `templateOf`); an older one, which runs until it restarts onto this build, the capped one.
  workerUnit = pool: uncapped: {
    description = "Calder ${pool} worker %i";
    # A host switch must not stop running jobs; new jobs pick up the new template.
    restartIfChanged = false;
    stopIfChanged = false;
    path = tools;
    environment = {
      CALDER_SOCKET = "${runtimeDir}/worker.sock";
      CALDER_TOKEN_FILE = "${runtimeDir}/jobs/%i.token";
      HOME = "${stateDir}/home/${pool}";
    }
    // lib.optionalAttrs (sandboxed pool) { CALDER_EGRESS = "${runtimeDir}/egress.sock"; };
    serviceConfig =
      import ./worker-sandbox.nix {
        inherit pkgs pool;
        limits = !uncapped;
        slice = "${jobsSlice}.slice";
        writable = [
          "${stateDir}/workspaces/${pool}"
          "${stateDir}/home/${pool}"
        ];
      }
      // {
        Type = "exec";
        # Effect's runtime exits with 130 when a signal stops it: a clean stop, not a failure.
        SuccessExitStatus = [ 130 ];
        SupplementaryGroups = [ "calder-workers" ];
        # tini is the init of the job's PID namespace (worker-sandbox.nix).
        ExecStart =
          "${pkgs.tini}/bin/tini -- "
          + lib.optionalString cfg.retention.enable "${pkgs.util-linux}/bin/flock --shared --no-fork /run/lock/calder-workspaces.lock "
          + "${worker} %i";
        WorkingDirectory = "${stateDir}/home/${pool}";
        # Only the job's own token: its pool's group may read those of the pool's other jobs.
        TemporaryFileSystem = "${runtimeDir}/jobs:ro";
        BindReadOnlyPaths = "${runtimeDir}/jobs/%i.token";
      };
  };

  projectType = lib.types.submodule {
    options = {
      repo = lib.mkOption {
        type = lib.types.str;
        description = "Gitea repository as owner/name, or the DID of a repository on `tangled.knot`.";
      };
      defaultBranch = lib.mkOption {
        type = lib.types.str;
        description = "Branch whose head schedules and manual runs use, and whose runs alone release and get defaultBranchSecrets and the derived placement token.";
      };
      targets = lib.mkOption {
        type = lib.types.nullOr (lib.types.listOf lib.types.str);
        default = null;
        description = "Promotion endpoints in deploy order, instead of the fleet hosts that run the app.";
      };
      secrets = lib.mkOption {
        type = lib.types.attrsOf lib.types.str;
        default = { };
        description = "Secrets steps may be granted: the name in ci.ts to the name of a secret in `secretFiles`.";
      };
      defaultBranchSecrets = lib.mkOption {
        type = lib.types.attrsOf lib.types.str;
        default = { };
        description = "Secrets only runs of the default branch (its pushes, schedules and manual runs) get, like secrets otherwise. A name in both counts as this one's.";
      };
      largeEvaluations = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Pull requests' plans and build evaluations run in calder-job-pr-large@ (forks' in calder-job-fork-large@), with the trusted pool's memory.";
      };
      retryDeploys = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Calder reruns the default branch head's run that failed on a deploy's critical path, with backoff, until the head is deployed.";
      };
      reach = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        example = [ "*.myapp.example.org" ];
        description = "Hosts a preview rule's task of a same-repository pull request may reach over HTTPS on private addresses, such as the project's previews: exact names, or `*.example.org` for subdomains. The task names those it needs (Task `reach`), which these must cover. The egress proxy checks that each TLS connection asks for the name it connected to, but the server behind it routes by the Host header inside TLS, so every site that server's port 443 serves to the proxy's host is in reach.";
      };
    };
  };
  idsType = lib.types.attrsOf (
    lib.types.submodule {
      options = {
        uid = lib.mkOption {
          type = lib.types.nullOr lib.types.int;
          default = null;
        };
        gid = lib.mkOption {
          type = lib.types.nullOr lib.types.int;
          default = null;
        };
      };
    }
  );
in
{
  key = toString ./controller.nix;
  _file = ./controller.nix;

  imports = [ ./retention.nix ];

  options.services.calder.controller = {
    enable = lib.mkEnableOption "the Calder CI/CD controller";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.calder;
      defaultText = lib.literalExpression "calder.packages.\${pkgs.stdenv.hostPlatform.system}.calder";
      description = "The calder package (controller, worker, CLI, SDK and UI).";
    };

    agentPackages = lib.mkOption {
      type = lib.types.attrsOf lib.types.package;
      default = { };
      example = lib.literalExpression ''lib.genAttrs [ "aarch64-linux" "aarch64-darwin" ] (system: calder.packages.''${system}.calder)'';
      description = "The same Calder as `package` for each agent platform, by system. The controller lists their store paths in `${agentsDir}/agents.json` when it starts, `package` for its own system unless this names one, and agents run them (agent-follow.nix). Its own workers run `package`, which it lists as `controller`.";
    };

    agentsDir = lib.mkOption {
      type = lib.types.str;
      default = agentsDir;
      readOnly = true;
      description = "Where the controller writes agents.json, which agents fetch to follow it; serve it at the URL agents' `agentsUrl` names.";
    };

    idle = lib.mkOption {
      type = lib.types.package;
      default = idle;
      readOnly = true;
      description = "Exits 0 while restarting the controller would cut off no plan, action, agent's job or deploy, and prints what it would cut off otherwise. A switch restarts the controller; run this first to restart it only when idle.";
    };

    port = lib.mkOption {
      type = lib.types.port;
      description = "The port of the UI, its RPC, the forge's webhook and what agents call. The controller listens on every address; open it only where agents and workers reach it.";
    };

    url = lib.mkOption {
      type = lib.types.str;
      description = "Where agents, their workers, the CLI and the UI without a sign-in reach the controller. Only here it serves outputs: the web app at `publicUrl` redirects to them here.";
    };

    publicUrl = lib.mkOption {
      type = lib.types.str;
      description = "Where the web app (`web`) is reachable, behind its sign-in. An https URL that the account server `web.pds` can reach: it fetches `<publicUrl>/auth/client-metadata.json` to know Calder by.";
    };

    web = {
      port = lib.mkOption {
        type = lib.types.port;
        description = "The port of the app for the web, on 127.0.0.1, for a proxy on this host.";
      };
      pds = lib.mkOption {
        type = lib.types.strMatching "https://.+";
        example = "https://pds.example.org";
        description = "The AT Protocol account server (PDS) where people sign in to the app.";
      };
      users = lib.mkOption {
        type = lib.types.listOf (lib.types.strMatching "did:(plc|web):.+");
        example = [ "did:plc:ewvi7nxzyoun6zhxrhs64oiz" ];
        description = "The DIDs of the accounts that may open the app. Handles can change hands, so they don't count.";
      };
    };

    gitea = lib.mkOption {
      type = lib.types.nullOr (
        lib.types.submodule {
          options = {
            url = lib.mkOption {
              type = lib.types.str;
              description = "The Gitea instance whose repositories Calder runs.";
            };
            tokenFile = lib.mkOption {
              type = lib.types.str;
              description = "File with the token of Calder's Gitea user.";
            };
            webhookSecretFile = lib.mkOption {
              type = lib.types.str;
              description = "File with the HMAC secret of Gitea's system webhook.";
            };
          };
        }
      );
      default = null;
      description = "The Gitea that Calder serves. Null for none; Calder then needs `tangled`.";
    };

    tangled = lib.mkOption {
      type = lib.types.nullOr (
        lib.types.submodule {
          options = {
            knot = lib.mkOption {
              type = lib.types.str;
              example = "https://knot.example.org";
              description = "The Tangled knot whose repositories Calder runs: the public ones, and with `bot` the private ones it is a collaborator of.";
            };
            spindle = lib.mkOption {
              type = lib.types.str;
              example = "did:web:calder.example.org";
              description = "Calder's DID as a spindle, which repositories name in their pipeline settings.";
            };
            port = lib.mkOption {
              type = lib.types.port;
              description = "The port, on 127.0.0.1, of what the knot and Tangled's web app ask of Calder. A proxy on this host exposes `/.well-known/did.json` and `/xrpc/` of the spindle's host to the internet with it. Anyone may call it: it serves public repositories' checks, read only.";
            };
            owners = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              description = "DIDs of the accounts whose repositories become projects once they name the spindle and carry .calder/ci.ts.";
            };
            bot = lib.mkOption {
              type = lib.types.nullOr (
                lib.types.submodule {
                  options = {
                    pds = lib.mkOption {
                      type = lib.types.str;
                      example = "https://pds.example.org";
                      description = "The PDS of the account.";
                    };
                    account = lib.mkOption {
                      type = lib.types.str;
                      example = "calder.example.org";
                      description = "The account's handle or DID.";
                    };
                    passwordFile = lib.mkOption {
                      type = lib.types.str;
                      description = "File with an app password of the account.";
                    };
                  };
                }
              );
              default = null;
              description = "Calder's account, a collaborator of the repositories, with which it comments on pull requests, submits a round when a branch moves, and merges. Only one controller may have it. Null for a controller that only reads the knot and serves its checks.";
            };
          };
        }
      );
      default = null;
      description = "The Tangled knot that Calder serves beside Gitea. Null for none.";
    };

    promotionTokenFile = lib.mkOption {
      type = lib.types.str;
      description = "File with the promotion endpoints' bearer token.";
    };

    operator = {
      tokenFile = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "File with the operator token, which the CLI's calls that merge, check, trigger, rerun, cancel or audit carry. The CLI reads it from $CALDER_OPERATOR_TOKEN_FILE, else ~/.config/calder/token. The web app needs none: its sign-in stands for it.";
      };
      calls = lib.mkOption {
        type = lib.types.enum [
          "log"
          "refuse"
        ];
        default = "refuse";
        description = "What becomes of such a call without the token: `log` writes a line to the journal, which starts with `operator call`, `refuse` the line and refuses it. Start with `log` to find the callers that still need the token.";
      };
    };

    placementKeyFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "File with the key Calder derives each project's placement token (its secret placement-token) with.";
    };

    agentKeyFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "File with the key each agent's token derives from: the hex HMAC-SHA256 of the agent's name (`--name`) under it. The controller accepts an agent's name only with its token.";
    };

    secretFiles = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = "The file of each secret that `projects` name, by its name. The controller loads each as a systemd credential and reads it once, when it starts.";
    };

    owners = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      description = "Forge owners whose repositories become projects once they carry .calder/ci.ts.";
    };

    egress = {
      allow = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "Hosts pull-request workers may reach through the egress proxy, on public addresses other than the proxy host's own; `*` for any host on ports 80 and 443, `*.example.org` for subdomains.";
      };
      allowPrivate = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "Each exact `host:port` pull-request workers may reach on any address, such as the forge on a private network.";
      };
    };

    slots = lib.mkOption {
      type = lib.types.submodule {
        options =
          lib.genAttrs [ "plans" "builds" "tasks" "actions" ] (
            kind:
            lib.mkOption {
              type = lib.types.ints.positive;
              description = "How many ${kind} run at once on this host.";
            }
          )
          // {
            evaluations = lib.mkOption {
              type = lib.types.nullOr lib.types.ints.positive;
              default = null;
              description = "How many builds' evaluations run at once on this host, which takes those no agent does. Null allows as many as plans.";
            };
          };
      };
      description = "How many workers of each kind run at once on this host. Agents take what else they can.";
    };

    headroom = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      example = 4294967296;
      description = "Bytes of the host's available memory this host's jobs leave to its other work. A plan, evaluation, build, task or action then starts beside the jobs running here only while what is available beyond it has room for its expected peak, or `jobMemory` over the task slots for one without, beside all of what the running ones reserved, and the host doesn't stall on memory; the first starts whenever none runs, and so does a deploy. They run in their pool's `calder-job-<pool>-uncapped@` unit, which has no memory limit of its own and swaps at most 1 GiB: one may grow into what is free, and the kernel kills jobs first when the host runs out. A controller that doesn't know it, which runs until it restarts onto this build, ignores it and starts the capped units.";
    };

    jobMemory = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      example = 5905580032;
      description = "Bytes one of this host's jobs may hold, such as its jobs' slice's MemoryHigh. A task whose step's recorded peak is larger runs on an agent that holds the whole of it while one is connected, instead of swapping here. Null lets every task run here.";
    };

    telemetry = {
      otlp = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        example = "http://127.0.0.1:4318";
        description = "The OpenTelemetry collector the controller sends its traces to.";
      };
      logs = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        example = "http://vitals.example.org:8351";
        description = "The vitals hub the controller reads job logs back from (`GET /api/logs`).";
      };
      traces = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        example = "http://vitals.example.org:8351";
        description = "The vitals hub the controller reads traces back from (`GET /api/traces/<id>`).";
      };
      private = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "What Calder logs and measures of private Tangled repositories goes where the rest does: into the journal, and over `otlp` with the gauge that failing steps alert from. Otherwise it stays in files in the state directory, and nothing alerts on those repositories.";
      };
    };

    cache = {
      url = lib.mkOption {
        type = lib.types.str;
        description = "The binary cache agents and hosts substitute builds from; a narinfo there means the path was built before.";
      };
      publish = lib.mkOption {
        type = lib.types.nullOr (lib.types.listOf lib.types.str);
        default = null;
        description = "argv that publishes a store path, which the controller appends, to the cache.";
      };
    };

    host = lib.mkOption {
      type = lib.types.str;
      default = config.networking.hostName;
      defaultText = lib.literalExpression "config.networking.hostName";
      description = "The controller's host, as the UI names it.";
    };

    agentDeploys = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            agent = lib.mkOption {
              type = lib.types.str;
              description = "The agent that deploys the host (`calder agent --name`), which only it may.";
            };
            projects = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              description = "The projects whose default branch may deploy the host.";
            };
          };
        }
      );
      default = { };
      description = "Hosts that Calder's Deploy.host steps deploy through their own agent, by the name pipelines give each (Calder's `agents.deploys`).";
    };

    agentWake = lib.mkOption {
      type = lib.types.listOf (
        lib.types.submodule {
          options = {
            name = lib.mkOption {
              type = lib.types.str;
              description = "The agent's name (`calder agent --name`).";
            };
            platform = lib.mkOption {
              type = lib.types.str;
              description = "The agent's platform, such as x86_64-linux.";
            };
            command = lib.mkOption {
              type = lib.types.nonEmptyListOf lib.types.str;
              description = "argv that wakes the agent's host, run as the controller's user, such as systemctl start of a unit polkit lets it start.";
            };
          };
        }
      );
      default = [ ];
      description = "Agents whose hosts sleep while idle. While a job waits for an agent's platform and no connected agent of it has a free slot, the controller runs its `command`, at most once per two minutes.";
    };

    fleet = lib.mkOption {
      type = lib.types.listOf (
        lib.types.either lib.types.str (
          lib.types.submodule {
            options = {
              url = lib.mkOption { type = lib.types.str; };
              wake = lib.mkOption {
                type = lib.types.nullOr (lib.types.nonEmptyListOf lib.types.str);
                default = null;
                description = "Command that wakes the host when its endpoint doesn't answer.";
              };
              optional = lib.mkOption {
                type = lib.types.bool;
                default = false;
                description = "Leave the host out of a promotion while it doesn't answer, instead of failing it.";
              };
            };
          }
        )
      );
      default = [ ];
      description = "Promotion endpoints in deploy order. A release goes to every one whose /health lists the app, built for the system it reports.";
    };

    untrustedBranches = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      example = [ "renovate/**" ];
      description = "Branches a bot pushes, in the syntax of Gitea's branch protection rules. Their runs run like a fork's pull request: no secrets, no deploy, no previews. Calder trusts every other branch, so Gitea's branch protection must let the bot push only these, and only trusted users push the rest.";
    };

    projects = lib.mkOption {
      type = lib.types.attrsOf projectType;
      default = { };
      description = "Overrides by project name, such as a name other than the repository's or secrets.";
    };

    ids = lib.mkOption {
      type = idsType;
      default = { };
      example = {
        calder = {
          uid = 980;
          gid = 974;
        };
        calder-workers.gid = 971;
      };
      description = "Fixed uids and gids of calder, calder-workers and the pools' calder-<pool>, so that the state under ${stateDir} keeps its owners on a new system.";
    };
  };

  config = lib.mkIf cfg.enable {
    # Calder refuses to start otherwise; this fails the build instead of the deploy.
    assertions =
      map (secret: {
        assertion = cfg.secretFiles ? ${secret};
        message = "services.calder.controller.secretFiles has no file for the secret ${secret}, which projects name";
      }) projectSecrets
      ++ [
        {
          assertion = cfg.gitea != null || cfg.tangled != null;
          message = "services.calder.controller needs a forge: gitea, tangled or both";
        }
        {
          # Otherwise a task without a recorded peak reserves nothing, and many start at once.
          assertion = cfg.headroom == null || cfg.jobMemory != null;
          message = "services.calder.controller.headroom needs jobMemory, which sizes a task without a recorded peak";
        }
      ];
    users.groups = {
      calder.gid = (idOf "calder").gid or null;
      calder-workers.gid = (idOf "calder-workers").gid or null;
    }
    // lib.genAttrs (map (pool: "calder-${pool}") pools) (name: {
      gid = (idOf name).gid or null;
    });
    users.users = {
      calder = {
        uid = (idOf "calder").uid or null;
        isSystemUser = true;
        group = "calder";
        home = stateDir;
        extraGroups = [ "calder-workers" ] ++ map (pool: "calder-${pool}") pools;
      };
    }
    // lib.genAttrs (map (pool: "calder-${pool}") pools) (name: {
      uid = (idOf name).uid or null;
      isSystemUser = true;
      group = name;
      home = "${stateDir}/home/${lib.removePrefix "calder-" name}";
      extraGroups = [ "calder-workers" ];
    });

    systemd.tmpfiles.rules = [
      "d ${agentsDir} 0755 root root -"
      "d ${stateDir} 0750 calder calder-workers -"
      "d ${stateDir}/mirrors 2750 calder calder-workers -"
      "d ${stateDir}/revs 2750 calder calder-workers -"
      "d ${stateDir}/home 0751 calder calder-workers -"
      "d ${stateDir}/workspaces 0751 calder calder-workers -"
    ]
    ++ lib.concatMap (pool: [
      "d ${stateDir}/home/${pool} 0700 calder-${pool} calder-${pool} -"
      "d ${stateDir}/workspaces/${pool} 0700 calder-${pool} calder-${pool} -"
    ]) pools;

    # With the limits the agent gives its jobs' slice, also where it runs no jobs itself.
    systemd.slices.${jobsSlice}.sliceConfig = {
      MemoryAccounting = true;
    }
    // (config.services.calder.agent.jobs or { });

    systemd.services = {
      calder = {
        description = "Calder CI/CD controller";
        wantedBy = [ "multi-user.target" ];
        after = [ "network-online.target" ];
        wants = [ "network-online.target" ];
        # A switch restarts it after activation instead of stopping it before: on srv-2 the switch ran on for
        # 8 to 60 s between the stop and the start, while no agent could reach a controller. Its start, which
        # writes agents.json and loads its secrets, still comes after activation.
        stopIfChanged = false;
        path = tools;
        environment = {
          HOME = stateDir;
          # Keeps its build alive while it runs (see `worker`).
          CALDER_PACKAGE = "${cfg.package}";
        };
        serviceConfig = {
          Type = "exec";
          SuccessExitStatus = [ 130 ];
          User = "calder";
          Group = "calder";
          SupplementaryGroups = [ "calder-workers" ] ++ map (pool: "calder-${pool}") pools;
          ExecStartPre = [
            "+${pkgs.coreutils}/bin/install -m 0644 ${pkgs.writeText "agents.json" (builtins.toJSON agentCalders)} ${agentsDir}/agents.json"
          ];
          ExecStart = "${lib.getExe cfg.package} controller --config ${configFile}";
          RuntimeDirectory = "calder";
          RuntimeDirectoryMode = "0750";
          UMask = "0027";
          Restart = "always";
          RestartSec = 5;
          # Running actions finish what they started; give them time on restart.
          TimeoutStopSec = 120;
          LoadCredential = [
            "promotion-token:${cfg.promotionTokenFile}"
          ]
          ++ lib.optionals (cfg.gitea != null) [
            "gitea-token:${cfg.gitea.tokenFile}"
            "webhook-secret:${cfg.gitea.webhookSecretFile}"
          ]
          ++ lib.optionals (cfg.operator.tokenFile != null) [ "operator-token:${cfg.operator.tokenFile}" ]
          ++ lib.optionals (cfg.agentKeyFile != null) [ "agent-key:${cfg.agentKeyFile}" ]
          ++ lib.optionals (cfg.placementKeyFile != null) [
            "placement-key:${cfg.placementKeyFile}"
          ]
          ++ lib.optionals (cfg.tangled != null && cfg.tangled.bot != null) [
            "tangled-bot-password:${cfg.tangled.bot.passwordFile}"
          ]
          ++ map (secret: "${credentialName secret}:${cfg.secretFiles.${secret}}") projectSecrets;
        };
      };
    }
    // lib.listToAttrs (
      map (pool: lib.nameValuePair "calder-job-${pool}@" (workerUnit pool false)) pools
    )
    # Also without `headroom`: a controller started with it keeps starting these until it restarts.
    // lib.listToAttrs (
      map (pool: lib.nameValuePair "calder-job-${pool}-uncapped@" (workerUnit pool true)) pools
    )
    # Pull requests' plans and build evaluations of projects with largeEvaluations: the pull-request
    # sandbox with the trusted pool's memory. Calder evaluates one flake per project at a time.
    // lib.listToAttrs (
      map (
        pool:
        lib.nameValuePair "calder-job-${pool}-large@" (
          lib.recursiveUpdate (workerUnit pool false) {
            description = "Calder ${pool} worker %i with more memory";
            serviceConfig = {
              MemoryHigh = "7G";
              MemoryMax = "8G";
            };
          }
        )
      ) sandboxedPools
    )
    # Default-branch work nobody waits for, such as the nightly audit's evaluation when no agent gave a
    # result (Runs.ts `audit`): it yields CPU and disk to every other job and keeps to memory of its own
    # inside the jobs' slice, where on 5 Dec the old audit made srv-2 swap for 90 minutes.
    // {
      "calder-job-default-branch-background@" = lib.recursiveUpdate (workerUnit "default-branch" false) {
        description = "Calder default-branch background worker %i";
        serviceConfig = {
          CPUWeight = 10;
          IOWeight = 1;
          Nice = 19;
          MemoryHigh = "3G";
          MemoryMax = "4G";
        };
      };
    };

    # The controller may start and stop worker units, nothing else.
    security.polkit.enable = true;
    security.polkit.extraConfig = ''
      polkit.addRule(function (action, subject) {
        if (action.id === "org.freedesktop.systemd1.manage-units" && subject.user === "calder") {
          var unit = action.lookup("unit");
          var verb = action.lookup("verb");
          if (unit && /^calder-job-(pr|fork|trusted|default-branch|default-branch-background)(-large|-uncapped)?@[0-9a-f]+\.service$/.test(unit) && (verb === "start" || verb === "stop")) {
            return polkit.Result.YES;
          }
        }
      });
    '';

    environment.systemPackages = [ cfg.package ];
  };
}
