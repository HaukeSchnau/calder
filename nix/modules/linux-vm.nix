# Calder's Linux VM on a Mac: an aarch64-linux NixOS guest whose Calder agent takes the controller's
# Linux jobs while the Mac has room. linux-vm-governor.py starts and stops it, sets how many jobs the
# agent takes, and keeps the Mac awake while jobs run. `calder-vm status|pause|resume`.
{ self, nixpkgs }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.calder.linuxVm;
  user = config.system.primaryUser;
  home = config.users.users.${user}.home;
  # No spaces: the runner splices it into QEMU's command line unquoted.
  state = "${home}/.local/state/calder-vm";
  hostPkgs = pkgs;
  python = "${pkgs.python3}/bin/python3";
  governor = "${python} ${./linux-vm-governor.py} --state ${state}";
  # MiB. The VM starts only while this much and 3 GiB more are free.
  memory = 8192;
  # MiB for workspaces and caches; the image grows to it as they fill.
  workDisk = 61440;

  guest = nixpkgs.lib.nixosSystem {
    system = "aarch64-linux";
    modules = [
      "${nixpkgs}/nixos/modules/virtualisation/qemu-vm.nix"
      (
        { pkgs, ... }:
        let
          follow = import ./agent-follow.nix {
            inherit lib pkgs;
            inherit (cfg) agentsUrl;
            system = "aarch64-linux";
            fallback = cfg.package;
            root = "/run/calder-agent/calder";
            restart = "systemctl restart calder-agent.service";
          };
        in
        {
          virtualisation = {
            host.pkgs = hostPkgs;
            inherit (cfg) cores;
            memorySize = memory;
            diskSize = 40960;
            # Not the Mac's store: it holds case-colliding Linux sources under renamed paths.
            useNixStoreImage = true;
            mountHostNixStore = false;
            writableStore = true;
            # The writable layer lives on the root disk, which the governor replaces with each new runner.
            writableStoreUseTmpfs = false;
            graphics = false;
            # Workspaces on btrfs, so prepared dependencies clone as snapshots like on the controller.
            emptyDiskImages = [
              {
                size = workDisk;
                driveConfig.deviceExtraOpts.serial = "work";
              }
            ];
            forwardPorts = [
              {
                from = "host";
                host.address = "127.0.0.1";
                host.port = 31122;
                guest.port = 22;
              }
            ];
            sharedDirectories = {
              # The agent token and how many jobs to take, from the governor.
              host = {
                source = "${state}/host";
                target = "/run/host";
              };
              # How many jobs run, for the governor.
              report = {
                source = "${state}/report";
                target = "/run/report";
                writable = true;
              };
            };
            fileSystems."/work" = {
              # By serial: the store image is a disk too, which shifts the vdX names.
              device = "/dev/disk/by-id/virtio-work";
              fsType = "btrfs";
              # The agent runs as calder and deletes the slots it snapshots.
              options = [ "user_subvol_rm_allowed" ];
              autoFormat = true;
            };
          };
          boot.supportedFilesystems = [ "btrfs" ];
          # Three JavaScript test jobs can peak above the VM's memory; their heaps compress well.
          zramSwap.enable = true;

          networking.hostName = cfg.name;
          services.openssh.enable = true;
          users.users.root.openssh.authorizedKeys.keys = cfg.authorizedKeys;

          nix.settings = {
            experimental-features = [
              "nix-command"
              "flakes"
            ];
            fallback = true;
          };

          # Steps run prebuilt binaries from npm, such as a compiler's, which expect a generic Linux
          # loader. Agents on NixOS run them through nix-ld, so the jobs this VM takes need it too.
          programs.nix-ld.enable = true;

          # Workers run unprivileged, as on the controller: tests that expect a write to fail don't fail
          # as root. Fixed ids: the files on the work disk keep theirs, while a new root disk would
          # allocate others.
          users.users.calder = {
            isSystemUser = true;
            uid = 994;
            group = "calder";
            home = "/work/home";
          };
          users.groups.calder.gid = 992;
          systemd.tmpfiles.rules = [
            "d /work/home 0750 calder calder -"
            "d /work/workspaces 0750 calder calder -"
          ];

          # The agent's user was called kiln, and the files it made on the work disk may still carry that
          # user's id.
          systemd.services.calder-work-owner = {
            wantedBy = [ "calder-agent.service" ];
            before = [ "calder-agent.service" ];
            after = [
              "work.mount"
              "systemd-tmpfiles-setup.service"
            ];
            serviceConfig.Type = "oneshot";
            path = [ pkgs.findutils ];
            script = ''
              if [ -n "$(find /work/home /work/workspaces -mindepth 1 -maxdepth 1 ! -user calder -print -quit)" ]; then
                chown -R calder:calder /work/home /work/workspaces
              fi
            '';
          };

          systemd.services.calder-agent = {
            wantedBy = [ "multi-user.target" ];
            wants = [ "network-online.target" ];
            after = [
              "network-online.target"
              "work.mount"
              "systemd-tmpfiles-setup.service"
            ];
            # The agent's own Calder (agent-follow) comes first, so steps that call `calder`, such as a
            # stack's `calder plan`, get the controller's build. Its workers inherit this PATH.
            path = [
              "/run/calder-agent/calder"
            ]
            ++ (with pkgs; [
              nix
              bash
              btrfs-progs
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
            ]);
            environment = {
              HOME = "/work/home";
              # Laptop networks time out pnpm's many parallel downloads.
              npm_config_network_concurrency = "4";
              npm_config_fetch_timeout = "300000";
              npm_config_fetch_retries = "5";
            };
            serviceConfig = {
              User = "calder";
              Group = "calder";
              LoadCredential = "agent-token:/run/host/agent-token";
              RuntimeDirectory = "calder-agent";
              ExecStart = lib.escapeShellArgs [
                (lib.getExe follow)
                "run"
                "agent"
                "--url"
                cfg.url
                "--token-file"
                "%d/agent-token"
                "--name"
                cfg.name
                "--slots-file"
                "/run/host/slots"
                "--workspaces"
                "/work/workspaces"
              ];
              Restart = "always";
              RestartSec = 10;
              LimitNOFILE = 65536;
            };
          };

          # Moves the agent onto the controller's Calder when that changes (agent-follow.nix).
          systemd.services.calder-agent-follow = {
            path = [ pkgs.nix ];
            serviceConfig = {
              Type = "oneshot";
              ExecStart = "${lib.getExe follow} check";
            };
          };
          systemd.timers.calder-agent-follow = {
            wantedBy = [ "timers.target" ];
            timerConfig = {
              OnBootSec = "1min";
              OnUnitInactiveSec = "30s";
            };
          };

          # Tells the governor how many jobs run, and powers off when the governor asks.
          systemd.services.calder-vm-report = {
            wantedBy = [ "multi-user.target" ];
            path = [
              pkgs.procps
              pkgs.systemd
            ];
            serviceConfig = {
              Restart = "always";
              RestartSec = 10;
            };
            script = ''
              while true; do
                if [ -e /run/host/poweroff ]; then systemctl poweroff; fi
                pgrep -cf 'main.ts worker' > /run/report/.running || true
                mv /run/report/.running /run/report/running
                sleep 10
              done
            '';
          };

          system.stateVersion = "26.11";
        }
      )
    ]
    ++ cfg.guestModules;
  };
  runner = "${guest.config.system.build.vm}/bin/run-${cfg.name}-vm";
in
{
  key = toString ./linux-vm.nix;
  _file = ./linux-vm.nix;

  options.services.calder.linuxVm = {
    enable = lib.mkEnableOption "a Linux VM whose Calder agent takes the controller's Linux jobs while this Mac has room";
    name = lib.mkOption {
      type = lib.types.str;
      example = "mac-linux";
      description = "The guest's host name and its agent's name in Calder.";
    };
    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.aarch64-linux.calder;
      defaultText = lib.literalExpression "calder.packages.aarch64-linux.calder";
      description = "The Calder the guest's agent starts while it can't fetch the controller's (agent-follow.nix).";
    };
    url = lib.mkOption {
      type = lib.types.str;
      description = "Where the guest's agent reaches the controller (`calder agent --url`).";
    };
    agentsUrl = lib.mkOption {
      type = lib.types.str;
      description = "Where the controller's agents.json is served, which names the Calder the guest's agent runs.";
    };
    tokenFile = lib.mkOption {
      type = lib.types.str;
      description = "File with the guest agent's token (controller.nix `agentKeyFile`), which the primary user reads; the governor hands it to the guest.";
    };
    label = lib.mkOption {
      type = lib.types.str;
      default = "org.nixos.calder-vm";
      description = "The governor's launchd label.";
    };
    cores = lib.mkOption {
      type = lib.types.ints.positive;
      default = 8;
    };
    slots = lib.mkOption {
      type = lib.types.ints.positive;
      default = 3;
      description = "Jobs the agent takes while the Mac has room.";
    };
    yieldTo = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "A command whose `status` prints JSON with `slots_in_use` and `paused`, such as a build host's admission control: its jobs come first, and its pause holds the VM too.";
    };
    authorizedKeys = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "SSH keys for root in the guest, reached from the Mac at localhost:31122.";
    };
    guestModules = lib.mkOption {
      type = lib.types.listOf lib.types.deferredModule;
      default = [ ];
      description = "More NixOS modules of the guest, such as its binary caches and time zone.";
    };
  };

  config = lib.mkIf cfg.enable {
    launchd.daemons.calder-vm.serviceConfig = {
      Label = cfg.label;
      UserName = user;
      ProgramArguments = [
        "/bin/sh"
        "-c"
        (lib.concatStringsSep " " (
          [
            "exec"
            governor
            "run"
            "--runner"
            runner
            "--token"
            cfg.tokenFile
            "--slots"
            (toString cfg.slots)
            "--vm-memory"
            (toString memory)
          ]
          ++ lib.optionals (cfg.yieldTo != null) [
            "--yield-to"
            cfg.yieldTo
          ]
        ))
      ];
      KeepAlive = true;
      RunAtLoad = true;
      # The VM lives in its own session, so restarting the governor leaves it running to be adopted.
      AbandonProcessGroup = true;
      StandardOutPath = "${home}/Library/Logs/calder-vm.log";
      StandardErrorPath = "${home}/Library/Logs/calder-vm.log";
    };

    environment.systemPackages = [
      (pkgs.writeShellScriptBin "calder-vm" ''exec ${governor} "$@"'')
    ];
  };
}
