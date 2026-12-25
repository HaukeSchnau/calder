# A Calder agent on a NixOS host that isn't the controller's (`calder agent --units`): it takes the
# controller's jobs and starts each in this host's unit of the job's pool, sandboxed like the
# controller's (worker-sandbox.nix). Pull requests' jobs run as calder-pr or calder-fork without a
# network, reaching the controller and the egress allowlist only through sockets the agent serves in
# the job's directory; trusted jobs run as calder-trusted. Trusted jobs include manual triggers (whose
# RPC needs no sign-in), so neither trusted workers nor the agent may reach the host's LAN.
#
# With `evaluations.store`, it also takes the controller's build evaluations while they fit its memory,
# each in its run's pool's unit like any job, and pushes their derivations to the controller's store
# itself.
#
# With `builds`, it also takes the controller's builds of this host's platform, each in its run's pool's
# unit, which this host's Nix daemon builds, and puts their outputs into the binary cache with `publish`.
#
# With `deploys`, it also switches this host for Calder's Deploy.host steps, as its own user through
# calder-switch@ (switch.nix). With `slots = 0` it does nothing else: no job units, pool users or
# firewall rules, for hosts that run no CI jobs.
#
# The agent runs the controller's Calder (agent-follow.nix); `package` is the fallback.
{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.calder.agent;
  state = "/var/lib/${cfg.service}";
  # The units' homes and workspaces, a pool's own each.
  jobsState = "/var/lib/calder-jobs";
  # Each job's directory, with its token and sockets (`calder agent --units`).
  jobsRuntime = "/run/${cfg.service}/jobs";
  # Below `slice`: systemd nests a slice by the dashes in its name.
  jobsSlice = "${cfg.slice}-jobs";
  # A slice's directory under /sys/fs/cgroup: calder-jobs is calder.slice/calder-jobs.slice.
  cgroupOf =
    unit:
    let
      parts = lib.splitString "-" unit;
    in
    lib.concatMapStringsSep "/" (n: "${lib.concatStringsSep "-" (lib.take n parts)}.slice") (
      lib.range 1 (lib.length parts)
    );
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
  idOf = pool: cfg.poolIds.${pool} or { };
  systemctl = "${config.systemd.package}/bin/systemctl";
  runsJobs = cfg.slots > 0;
  # Its jobs' units, and the workers it runs as its own user: deploys. A systemctl that fails counts as busy.
  # An agent without slots starts no units, and the units on its host are someone else's, such as srv-2's
  # controller's, so only its deploys count.
  busy =
    lib.optionalString runsJobs "! jobs=$(${systemctl} list-units --state=active,activating --no-legend --plain 'calder-job-*@*.service') || [[ -n $jobs ]] || "
    + "${pkgs.procps}/bin/pgrep -u ${cfg.user} -f 'main.ts worker'";
  follow = import ./agent-follow.nix {
    inherit lib pkgs busy;
    inherit (cfg) agentsUrl;
    system = pkgs.stdenv.hostPlatform.system;
    fallback = cfg.package;
    root = "${state}/calder";
    restart = "${systemctl} restart ${cfg.service}.service";
  };
  tools =
    with pkgs;
    [
      config.nix.package
      bash
      coreutils
      curl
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
    ]
    # An evaluation records what Nix read through strace (Resolve.ts `recorder`).
    ++ lib.optional evaluates strace;
  evaluates = cfg.evaluations.store != null;
  projectState =
    pool:
    import ./project-state.nix {
      inherit pkgs pool;
      projectFile = "${jobsRuntime}/%i/project";
      projects = "${jobsState}/projects";
      links = "/run/calder-jobs-projects";
      home = "${jobsState}/home/${pool}";
      workspaces = "${jobsState}/workspaces/${pool}";
    };
  # A pool's unit, capped or uncapped. An agent with `headroom` starts the uncapped one (Agent.ts
  # `unitOf`); an older Calder, which agent-follow runs while the controller advertises it, the capped one.
  workerUnit = pool: uncapped: {
    description = "Calder ${pool} worker %i";
    inherit ((projectState pool).unit) requires after;
    # A host switch must not stop running jobs; new jobs pick up the new template.
    restartIfChanged = false;
    stopIfChanged = false;
    # Steps may call `calder`, such as a stack's `calder plan`: the agent's, the controller's build.
    path = tools ++ [ "${state}/calder" ];
    environment = {
      CALDER_CONTROLLER = "${jobsRuntime}/%i/controller.sock";
      CALDER_TOKEN_FILE = "${jobsRuntime}/%i/token";
      CALDER_WORKSPACES = "${jobsState}/workspaces/${pool}";
      HOME = "${jobsState}/home/${pool}";
    }
    # Prebuilt binaries that steps fetch, such as React Native's hermesc, Gradle's aapt2 and
    # Playwright's browsers, run through nix-ld where the host enables it, whose variables NixOS sets
    # for sessions only.
    // builtins.intersectAttrs {
      NIX_LD = null;
      NIX_LD_LIBRARY_PATH = null;
    } config.environment.sessionVariables
    // lib.optionalAttrs (sandboxed pool) { CALDER_EGRESS = "${jobsRuntime}/%i/egress.sock"; };
    # The agent reads only `systemctl start --wait`'s exit; a stopped or failed job leaves no unit.
    unitConfig.CollectMode = "inactive-or-failed";
    serviceConfig =
      import ./worker-sandbox.nix {
        inherit pkgs pool;
        # With headroom, memory is the admission floor. Let the evaluator use the host's reach,
        # bounded so even an uncapped job restarts a growing evaluator (Resolve.ts jobMemory).
        memory =
          if uncapped && cfg.reach != null then lib.min cfg.reach (16 * 1024 * 1024 * 1024) else cfg.memory;
        limits = !uncapped;
        slice = "${jobsSlice}.slice";
        state = projectState pool;
        private = jobsRuntime;
        own = "${jobsRuntime}/%i";
      }
      // {
        Type = "exec";
        # Effect's runtime exits with 130 when a signal stops it: a clean stop, not a failure.
        SuccessExitStatus = [ 130 ];
        # The agent's Calder (agent-follow), so the worker matches the agent and the controller, under
        # tini, the init of the job's PID namespace (worker-sandbox.nix).
        ExecStart =
          "${pkgs.tini}/bin/tini -- "
          + lib.optionalString cfg.retention.enable "${pkgs.util-linux}/bin/flock --shared --no-fork ${poolLock pool} "
          + "${state}/calder/bin/calder worker %i";
        WorkingDirectory = "${jobsState}/home/${pool}";
      };
  };
  # Kept off the host itself: fixed-output builds run as nixbld in the host's network, and any job,
  # a pull request's too, may ask the daemon for one.
  hostless = [
    "--uid-owner ${cfg.user}"
    "--gid-owner nixbld"
  ];
  # Kept off the LAN too. Trusted and default-branch jobs share the host's network, and with it their
  # own test servers on loopback, as on the controller's host.
  owners = hostless ++ [
    "--uid-owner calder-trusted"
    "--uid-owner calder-default-branch"
  ];
  quoted = lib.concatMapStringsSep " " (o: ''"${o}"'');
  # Written by agent-slots.py while `memoryGate` is set; the agent reads it instead of `slots`.
  slotsFile = "/run/${cfg.service}-slots/slots";
  agentSlots = pkgs.writers.writePython3 "calder-agent-slots" {
    flakeIgnore = [ "E501" ];
  } (builtins.readFile ./agent-slots.py);
  agentRetention = pkgs.writers.writePython3 "calder-agent-retention" {
    flakeIgnore = [ "E501" ];
  } (builtins.readFile ./agent-retention.py);
  # The retention of a project (%i) in a pool, as the pool's user, who can't write to the project's directory
  # itself. It works through what jobs left, their git repositories among it, so it sees no more than a job of
  # the project: its home and workspaces, and none of the pool's running jobs.
  retentionUnit = pool: {
    description = "Retention of the project %i in the Calder ${pool} pool";
    restartIfChanged = false;
    path = [
      pkgs.coreutils
      pkgs.git
    ];
    serviceConfig = {
      Type = "oneshot";
      ExecStart = lib.escapeShellArgs [
        agentRetention
        "--pool"
        pool
        "--workspaces"
        (poolLock pool)
        "--home"
        "${jobsState}/home/${pool}"
        "--days"
        (toString cfg.retention.days)
        "--home-days"
        (toString cfg.retention.homeDays)
        "--keep"
        (toString cfg.retention.keep)
        "--wait"
        (toString (12 * 3600))
      ];
      User = "calder-${pool}";
      Group = "calder-${pool}";
      Slice = "${cfg.slice}.slice";
      Nice = 19;
      IOWeight = 10;
      MemoryMax = "1G";
      NoNewPrivileges = true;
      PrivateIPC = true;
      PrivateNetwork = true;
      PrivatePIDs = true;
      PrivateTmp = true;
      ProtectHome = true;
      ProtectSystem = "strict";
      TemporaryFileSystem = [
        "${jobsState}:ro"
        "${jobsRuntime}:ro"
        "/dev/shm:mode=1777"
      ];
      BindPaths = [
        "${jobsState}/projects/${pool}/%i/home:${jobsState}/home/${pool}"
        "${jobsState}/projects/${pool}/%i/workspaces:${jobsState}/workspaces/${pool}"
      ];
    };
  };
  # The lock a job holds shared while it runs, and its project's retention alone (agent-retention.py): the
  # project's workspaces, which both have at the pool's path.
  poolLock = pool: "${jobsState}/workspaces/${pool}";
in
{
  key = toString ./agent.nix;
  _file = ./agent.nix;

  imports = [ ./switch.nix ];

  options.services.calder.agent = {
    enable = lib.mkEnableOption "a Calder agent that runs the controller's jobs in this host's sandboxed units";
    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.calder;
      defaultText = lib.literalExpression "calder.packages.\${pkgs.stdenv.hostPlatform.system}.calder";
      description = "The Calder the agent starts while it can't fetch the controller's (agent-follow.nix).";
    };
    name = lib.mkOption {
      type = lib.types.str;
      description = "The name the agent registers under.";
    };
    url = lib.mkOption {
      type = lib.types.str;
      description = "Where the agent reaches the controller (`calder agent --url`).";
    };
    agentsUrl = lib.mkOption {
      type = lib.types.str;
      description = "Where the controller's agents.json is served, which names the Calder the agent runs.";
    };
    tokenFile = lib.mkOption {
      type = lib.types.str;
      description = "File with the agent's token (controller.nix `agentKeyFile`), loaded as a systemd credential.";
    };
    service = lib.mkOption {
      type = lib.types.str;
      default = "calder-agent";
      description = "The agent's unit, which also names its state and runtime directories.";
    };
    user = lib.mkOption {
      type = lib.types.str;
      default = cfg.service;
      defaultText = lib.literalExpression "config.services.calder.agent.service";
      description = "The user the agent runs as; not the controller's `calder` on its host.";
    };
    slots = lib.mkOption {
      type = lib.types.ints.unsigned;
      description = "How many jobs it runs at once; 0 for an agent that only deploys this host.";
    };
    memory = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      example = 10737418240;
      description = "Bytes its jobs may hold together, such as the jobs' slice's MemoryMax (`--memory`). The controller then gives it a job only while the job's expected peak, its step's largest of its last ten, fits beside what the running jobs reserved; `slots` still caps how many run. Each job's unit may then grow to all of it (worker-sandbox.nix). Null counts only `slots`.";
    };
    each = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      example = 2684354560;
      description = "Bytes a job reserves with `memory` when the controller knows no peak of its project's steps (`--each`); `memory / slots` when null.";
    };
    reach = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      example = 33285996544;
      description = "With `headroom`, the most its jobs could hold on the host, which the controller places jobs by instead of `memory` (CALDER_REACH). `memory` stays what a controller that doesn't know the headroom fills.";
    };
    headroom = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      example = 4294967296;
      description = "Bytes of the host's available memory its jobs leave to the host's other work, with `memory` (CALDER_HEADROOM, which an older Calder ignores where it would refuse a flag). The agent then tells the controller what is available beyond it and the host's memory pressure every few seconds, and the controller gives it a job beside its running work only while that has room for the job's expected peak and the work's whole reservations and the host doesn't stall on memory; one job starts whenever none runs. Its jobs run in their pool's `calder-job-<pool>-uncapped@` unit, which has no memory limit of its own and swaps at most 1 GiB: one may grow into what is free, and the kernel kills jobs first when the host runs out. An older Calder, which agent-follow runs while the controller advertises it, ignores all this and starts the capped units by `memory`.";
    };
    memoryGate = lib.mkOption {
      type = lib.types.nullOr (
        lib.types.submodule {
          options = {
            reserve = lib.mkOption {
              type = lib.types.ints.positive;
              description = "GiB the host keeps for its own work, such as interactive agents.";
            };
            perJob = lib.mkOption {
              type = lib.types.ints.positive;
              description = "GiB a job may grow to.";
            };
          };
        }
      );
      default = null;
      description = "Offers only as many of `slots` as jobs of `perJob` GiB fit into the memory available beyond `reserve` (agent-slots.py).";
    };
    portableOnly = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Takes only other systems' tasks that may run here, and of this platform's own jobs only those larger than every plain agent of it holds (`--portable-only`).";
    };
    slice = lib.mkOption {
      type = lib.types.str;
      default = "calder";
      description = "The slice, without `.slice`, that holds, as `<slice>-jobs`, every job's unit. The agent runs in system.slice.";
    };
    jobs = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.oneOf [
          lib.types.str
          lib.types.int
        ]
      );
      default = { };
      description = "Limits of the jobs' slice (`<slice>-jobs`), which every job's unit shares, such as MemoryMax and CPUWeight.";
    };
    evaluations = {
      store = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        example = "ssh-ng://nix-ssh@controller:2222?ssh-key=%d/store-key";
        description = "Takes the controller's build evaluations too, of the pools it runs and while they fit `memory`, and pushes the derivations they evaluate to this store, the controller's (`--evaluation-store`, which the agent gets as CALDER_EVALUATION_STORE). A job's unit asks the agent to push, so the store's key stays with the agent: `%d` in the URL is the agent's credentials directory, which holds `keyFile` as `store-key`.";
      };
      keyFile = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "File with the SSH key the agent pushes to `store` with, loaded as the systemd credential `store-key`.";
      };
    };
    builds = lib.mkOption {
      type = lib.types.ints.unsigned;
      default = 0;
      description = "How many of the controller's builds of this platform it runs at once, beside `slots` (`--builds`, which the agent gets as CALDER_BUILDS): this host's Nix daemon builds them, outside the jobs' slice and `memory`, so this is how many `nix build`s the host takes from Calder. Needs `publish`.";
    };
    publish = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "/run/current-system/sw/bin/nix-cache-publish";
      description = "The host's command that puts a build's outputs, its arguments, into the binary cache and returns once the cache serves them (`--publish`, which the agent gets as CALDER_PUBLISH_COMMAND). It runs as the agent's user: a job's unit asks the agent to publish the outputs of the derivation it builds.";
    };
    buildMinFree = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      example = 53687091200;
      description = "Minimum free bytes on `/nix/store` to take new Nix builds (`--build-min-free`, which the agent gets as CALDER_BUILD_MIN_FREE, so an older Calder ignores it). Below this, the agent skips new builds while running builds, normal jobs, evaluations and deploys go on, and resumes builds once free space returns. Null disables the check.";
    };
    reservedBuildMinFree = lib.mkOption {
      type = lib.types.nullOr lib.types.ints.positive;
      default = null;
      example = 16106127360;
      description = "Lower minimum free bytes on `/nix/store` for controller Nix builds that hold a reservation on this host (`--reserved-build-min-free`, which the agent gets as CALDER_RESERVED_BUILD_MIN_FREE, so an older Calder ignores it). Requires a higher `buildMinFree`. While free space stays at or above this floor, reserved builds still run here even when ordinary builds wait below `buildMinFree`. Null applies `buildMinFree` to reserved builds too.";
    };
    deploys = {
      enable = lib.mkEnableOption "deploys of this host through the agent (Calder's Deploy.host)";
      host = lib.mkOption {
        type = lib.types.str;
        default = cfg.name;
        defaultText = lib.literalExpression "config.services.calder.agent.name";
        description = "The name pipelines' Deploy.host steps give this host.";
      };
    };
    budget = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.oneOf [
          lib.types.str
          lib.types.int
        ]
      );
      default = { };
      description = "Limits of `slice`, which holds the jobs' slice and the host's other Calder work: one budget for all of CI on the host, such as MemoryMax and MemorySwapMax. A MemoryHigh here stalls whatever else runs in it with the jobs.";
    };
    firewall = {
      interfaces = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "Interfaces they may not reach either, such as a VPN whose addresses aren't private ones.";
      };
      allowedIPv6Networks = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        example = [ "fd7a:115c:a1e0::/48" ];
        description = "IPv6 networks they may reach besides loopback, such as an overlay network's. LAN devices also have global and ULA addresses, so the rest of IPv6 stays closed to them.";
      };
    };
    poolIds = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.submodule {
          options = {
            uid = lib.mkOption { type = lib.types.int; };
            gid = lib.mkOption { type = lib.types.int; };
          };
        }
      );
      default = { };
      example = {
        pr = {
          uid = 979;
          gid = 973;
        };
      };
      description = "Fixed ids of each pool's calder-<pool> user and group, by pool, such as the controller's, so the files they leave keep their owners.";
    };
    retention = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Hourly retention of what each pool keeps for each project (agent-retention.py), while no job of the project runs there: slots and extracted pipelines (`.revs`) no job used for `days`, the slots past the first `keep`, the pnpm store's files only those slots linked, the git objects only a kept slot's reflog holds, and every `homeDays` the home, which holds caches. A job holds a lock (`flock --shared` on its project's workspaces) while it runs.";
      };
      days = lib.mkOption {
        type = lib.types.ints.positive;
        default = 3;
        description = "Days after which a slot no job opened, or a revision's extracted pipeline, goes.";
      };
      keep = lib.mkOption {
        type = lib.types.ints.positive;
        default = cfg.slots;
        defaultText = lib.literalExpression "config.services.calder.agent.slots";
        description = "Slots each project keeps per pool, the lowest indexes: the controller numbers each agent's slots of a project from its lowest free one, so no job here takes one past `slots`.";
      };
      homeDays = lib.mkOption {
        type = lib.types.ints.positive;
        default = 7;
        description = "How often, in days, each project's home in each pool is emptied.";
      };
    };
    idle = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      default = pkgs.writeShellScript "${cfg.service}-idle" "! { ${busy}; } >/dev/null";
      defaultText = lib.literalMD "a script";
      description = "Exits 0 while the agent runs no job, a deploy's included. A switch leaves the agent running: it applies new memory limits at once, but a new slice, OOM setting, slot count or flag only once the agent restarts, which this says is safe.";
    };
  };

  config = lib.mkIf cfg.enable (
    lib.mkMerge [
      {
        assertions = [
          {
            assertion = runsJobs || cfg.deploys.enable;
            message = "a Calder agent without slots only deploys: enable services.calder.agent.deploys";
          }
          {
            assertion = !evaluates || runsJobs;
            message = "a Calder agent evaluates in its jobs' units: give services.calder.agent slots";
          }
          {
            assertion = cfg.headroom == null || (cfg.memory != null && runsJobs && cfg.memoryGate == null);
            message = "a Calder agent's headroom admits its jobs by the host's memory beside `memory`, in its jobs' units: give services.calder.agent memory and slots, and no memoryGate";
          }
          {
            assertion = cfg.builds == 0 || (runsJobs && cfg.publish != null);
            message = "a Calder agent builds in its jobs' units and publishes what it builds: give services.calder.agent slots and publish";
          }
          {
            assertion =
              cfg.reservedBuildMinFree == null
              || (cfg.buildMinFree != null && cfg.reservedBuildMinFree < cfg.buildMinFree);
            message = "a Calder agent's reservedBuildMinFree lowers buildMinFree for reserved builds: set a higher services.calder.agent.buildMinFree";
          }
          {
            # Only the iptables firewall loads the rules below, which keep jobs off the host and its LAN.
            assertion =
              !runsJobs
              || (config.networking.firewall.enable && config.networking.firewall.backend == "iptables");
            message = "a Calder agent that runs jobs keeps them off the host's LAN with iptables rules in networking.firewall.extraCommands: enable networking.firewall with its iptables backend";
          }
        ];

        services.calder.switch.users = lib.mkIf cfg.deploys.enable [ cfg.user ];

        users.users.${cfg.user} = {
          isSystemUser = true;
          group = cfg.user;
          home = "${state}/home";
        };
        users.groups.${cfg.user} = { };

        systemd.slices.${cfg.slice}.sliceConfig = {
          MemoryAccounting = true;
        }
        // cfg.budget;

        systemd.services.${cfg.service} = {
          description = "Calder agent";
          wantedBy = [ "multi-user.target" ];
          wants = [ "network-online.target" ];
          after = [ "network-online.target" ];
          # A host switch must not stop running jobs. agent-follow moves the agent onto a new Calder once
          # it is idle.
          restartIfChanged = false;
          # The agent's own Calder too, which jobs it starts outside a unit inherit.
          path = [
            config.nix.package
            config.systemd.package
            "${state}/calder"
          ]
          # Its pushes of evaluations' derivations to the controller's store go over SSH.
          ++ lib.optional evaluates pkgs.openssh;
          environment = {
            HOME = "${state}/home";
          }
          # Not `--evaluation-store`, `--headroom` and `--reach`: an agent that runs an older controller's
          # Calder (agent-follow) would refuse a flag it doesn't know and never start. systemd expands no
          # `%d` here.
          // lib.optionalAttrs evaluates {
            CALDER_EVALUATION_STORE =
              lib.replaceStrings [ "%d" ] [ "/run/credentials/${cfg.service}.service" ]
                cfg.evaluations.store;
          }
          // lib.optionalAttrs (cfg.headroom != null) { CALDER_HEADROOM = toString cfg.headroom; }
          // lib.optionalAttrs (cfg.reach != null) { CALDER_REACH = toString cfg.reach; }
          # Not `--builds` either, for the same reason: an older Calder ignores these.
          // lib.optionalAttrs (cfg.builds > 0) {
            CALDER_BUILDS = toString cfg.builds;
            CALDER_PUBLISH_COMMAND = cfg.publish;
          }
          // lib.optionalAttrs (cfg.builds > 0 && cfg.buildMinFree != null) {
            CALDER_BUILD_MIN_FREE = toString cfg.buildMinFree;
          }
          // lib.optionalAttrs (
            cfg.builds > 0 && cfg.buildMinFree != null && cfg.reservedBuildMinFree != null
          ) {
            CALDER_RESERVED_BUILD_MIN_FREE = toString cfg.reservedBuildMinFree;
          };
          serviceConfig = {
            User = cfg.user;
            Group = cfg.user;
            StateDirectory = [
              cfg.service
              "${cfg.service}/home"
              "${cfg.service}/workspaces"
            ];
            RuntimeDirectory = cfg.service;
            LoadCredential = [
              "agent-token:${cfg.tokenFile}"
            ]
            ++ lib.optional (cfg.evaluations.keyFile != null) "store-key:${cfg.evaluations.keyFile}";
            ExecStart = lib.escapeShellArgs (
              [
                (lib.getExe follow)
                "run"
                "agent"
                "--url"
                cfg.url
                "--token-file"
                "%d/agent-token"
                "--name"
                cfg.name
              ]
              ++ (
                if cfg.memoryGate == null then
                  [
                    "--slots"
                    (toString cfg.slots)
                  ]
                else
                  [
                    "--slots-file"
                    slotsFile
                  ]
              )
              ++ lib.optionals (cfg.memory != null) [
                "--memory"
                (toString cfg.memory)
              ]
              ++ lib.optionals (cfg.each != null) [
                "--each"
                (toString cfg.each)
              ]

              ++ [
                "--workspaces"
                "${state}/workspaces"
              ]
              ++ lib.optionals runsJobs [
                "--units"
                jobsRuntime
              ]
              ++ lib.optional cfg.portableOnly "--portable-only"

              ++ lib.optionals cfg.deploys.enable [
                "--deploys"
                cfg.deploys.host
                "--switch"
                (lib.getExe config.services.calder.switch.command)
              ]
            );
            Restart = "always";
            RestartSec = 10;
            LimitNOFILE = 65536;
            CPUWeight = 50;
            IOWeight = 50;
            # In system.slice, apart from its jobs: it holds the controller's connection, its jobs' sockets
            # and this host's deploys, and a MemoryHigh over the jobs stalled it until the controller lost
            # it. Unlike its jobs it keeps the default OOMScoreAdjust: every running job loses its sockets
            # with it.
            NoNewPrivileges = true;
            ProtectHome = true;
            ProtectSystem = "strict";
            PrivateTmp = true;
          };
        };

        # Moves the agent onto the controller's Calder when that changes.
        systemd.services."${cfg.service}-follow" = {
          path = [ config.nix.package ];
          serviceConfig = {
            Type = "oneshot";
            ExecStart = "${lib.getExe follow} check";
          };
        };
        systemd.timers."${cfg.service}-follow" = {
          wantedBy = [ "timers.target" ];
          timerConfig = {
            OnBootSec = "1min";
            OnUnitInactiveSec = "30s";
          };
        };

      }
      (lib.mkIf runsJobs {
        # The agent runs unprivileged and apart from the host's users' homes. It shares each pool's
        # group, which gives a job's unit its directory.
        users.users = {
          ${cfg.user}.extraGroups = map (pool: "calder-${pool}") pools;
        }
        // lib.genAttrs (map (pool: "calder-${pool}") pools) (name: {
          uid = (idOf (lib.removePrefix "calder-" name)).uid or null;
          isSystemUser = true;
          group = name;
          home = "${jobsState}/home/${lib.removePrefix "calder-" name}";
        });
        users.groups = lib.listToAttrs (
          map (pool: lib.nameValuePair "calder-${pool}" { gid = (idOf pool).gid or null; }) pools
        );

        systemd.tmpfiles.rules = [
          "d ${jobsState} 0755 root root -"
          "d ${jobsState}/home 0755 root root -"
          "d ${jobsState}/workspaces 0755 root root -"
          "d ${jobsState}/projects 0755 root root -"
        ]
        ++ lib.concatMap (pool: [
          "d ${jobsState}/home/${pool} 0700 calder-${pool} calder-${pool} -"
          "d ${jobsState}/workspaces/${pool} 0700 calder-${pool} calder-${pool} -"
        ]) pools;

        systemd.slices.${jobsSlice}.sliceConfig = {
          MemoryAccounting = true;
        }
        // cfg.jobs;
        # The agent may start and stop its jobs' units, nothing else.
        security.polkit.enable = true;
        security.polkit.extraConfig = ''
          polkit.addRule(function (action, subject) {
            if (action.id === "org.freedesktop.systemd1.manage-units" && subject.user === "${cfg.user}") {
              var unit = action.lookup("unit");
              var verb = action.lookup("verb");
              if (unit && /^calder-job-(pr|fork|trusted|default-branch)(-uncapped)?@[0-9a-f]+\.service$/.test(unit) && (verb === "start" || verb === "stop")) {
                return polkit.Result.YES;
              }
            }
          });
        '';

        systemd.services."${cfg.service}-slots" = lib.mkIf (cfg.memoryGate != null) {
          description = "How many jobs ${cfg.service} offers, by the memory the host has to spare";
          wantedBy = [ "${cfg.service}.service" ];
          before = [ "${cfg.service}.service" ];
          serviceConfig = {
            ExecStart = lib.escapeShellArgs [
              agentSlots
              "--slots"
              (toString cfg.slots)
              "--reserve"
              (toString cfg.memoryGate.reserve)
              "--per-job"
              (toString cfg.memoryGate.perJob)
              "--jobs-cgroup"
              "/sys/fs/cgroup/${cgroupOf jobsSlice}"
              "--out"
              slotsFile
            ];
            DynamicUser = true;
            RuntimeDirectory = "${cfg.service}-slots";
            RuntimeDirectoryMode = "0755";
            Restart = "always";
            RestartSec = 5;
          };
        };

        systemd.services."calder-job-pr@" = workerUnit "pr" false;
        systemd.services."calder-job-fork@" = workerUnit "fork" false;
        systemd.services."calder-job-trusted@" = workerUnit "trusted" false;
        systemd.services."calder-job-default-branch@" = workerUnit "default-branch" false;
        systemd.services."calder-project-pr@" = (projectState "pr").prepare;
        systemd.services."calder-project-fork@" = (projectState "fork").prepare;
        systemd.services."calder-project-trusted@" = (projectState "trusted").prepare;
        systemd.services."calder-project-default-branch@" = (projectState "default-branch").prepare;
        # Also without `headroom`: an agent started with it keeps starting these until it restarts.
        systemd.services."calder-job-pr-uncapped@" = workerUnit "pr" true;
        systemd.services."calder-job-fork-uncapped@" = workerUnit "fork" true;
        systemd.services."calder-job-trusted-uncapped@" = workerUnit "trusted" true;
        systemd.services."calder-job-default-branch-uncapped@" = workerUnit "default-branch" true;

        # Runs the retention of each project in each pool, hourly, so a burst's slots go once it ends rather than at
        # night: on 12 Dec dev-hauke's disk ran down to 7 GB at 01:29 with 116 GB in its pools. One after the other,
        # since a host has over a hundred, but those a job uses now, which are few, wait for their moment apart.
        systemd.services.calder-jobs-retention = lib.mkIf cfg.retention.enable {
          description = "Retention of the Calder jobs' slots, stores and homes";
          restartIfChanged = false;
          serviceConfig.Type = "oneshot";
          script = ''
            shopt -s nullglob dotglob
            failed=0
            for pool in ${toString pools}; do
              for project in ${jobsState}/projects/$pool/*/; do
                later=--no-block
                ! ${pkgs.util-linux}/bin/flock --nonblock "$project/workspaces" true || later=
                ${systemctl} start $later "calder-jobs-retention-$pool@$(basename "$project").service" || failed=1
              done
            done
            exit $failed
          '';
        };
        systemd.timers.calder-jobs-retention = lib.mkIf cfg.retention.enable {
          wantedBy = [ "timers.target" ];
          timerConfig = {
            OnCalendar = "hourly";
            RandomizedDelaySec = "10m";
            Persistent = true;
          };
        };
        systemd.services."calder-jobs-retention-pr@" = lib.mkIf cfg.retention.enable (retentionUnit "pr");
        systemd.services."calder-jobs-retention-fork@" = lib.mkIf cfg.retention.enable (
          retentionUnit "fork"
        );
        systemd.services."calder-jobs-retention-trusted@" = lib.mkIf cfg.retention.enable (
          retentionUnit "trusted"
        );
        systemd.services."calder-jobs-retention-default-branch@" = lib.mkIf cfg.retention.enable (
          retentionUnit "default-branch"
        );

        # `hostless` may not reach the host itself, through loopback or its own addresses, where the
        # host's own services listen, except its DNS stub. None of `owners` may reach private and
        # link-local networks, such as a home LAN and a router's emergency address 169.254.1.1, nor
        # `firewall.interfaces`. Other networks, such as 100.64.0.0/10, stay open. Over IPv6 only
        # loopback and `firewall.allowedIPv6Networks`: LAN devices also have global and ULA addresses,
        # and jobs fall back to IPv4.
        networking.firewall = {
          extraCommands = ''
            for tables in iptables ip6tables; do
              $tables -w -N calder-lan 2>/dev/null || $tables -w -F calder-lan
              $tables -w -C OUTPUT -j calder-lan 2>/dev/null || $tables -w -A OUTPUT -j calder-lan
            done
            for owner in ${quoted hostless}; do
              for protocol in udp tcp; do
                iptables -w -A calder-lan -o lo -d 127.0.0.53 -p $protocol --dport 53 -m owner $owner -j RETURN
              done
              for tables in iptables ip6tables; do
                $tables -w -A calder-lan -o lo -m owner $owner -j REJECT
              done
            done
            iptables -w -A calder-lan -o lo -j RETURN
            for owner in ${quoted owners}; do
          ''
          + lib.concatMapStrings (
            interface: "  iptables -w -A calder-lan -o ${interface} -m owner $owner -j REJECT\n"
          ) cfg.firewall.interfaces
          + ''
              for network in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16; do
                iptables -w -A calder-lan -d $network -m owner $owner -j REJECT
              done
            done
            ip6tables -w -A calder-lan -o lo -j RETURN
          ''
          + lib.concatMapStrings (
            network: "ip6tables -w -A calder-lan -d ${network} -j RETURN\n"
          ) cfg.firewall.allowedIPv6Networks
          + ''
            for owner in ${quoted owners}; do
              ip6tables -w -A calder-lan -m owner $owner -j REJECT
            done
          '';
          extraStopCommands = ''
            for tables in iptables ip6tables; do
              $tables -w -D OUTPUT -j calder-lan 2>/dev/null || true
              $tables -w -F calder-lan 2>/dev/null || true
              $tables -w -X calder-lan 2>/dev/null || true
            done
          '';
        };
      })
    ]
  );
}
