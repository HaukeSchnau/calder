# Hourly retention of the controller's task workspaces by modification time (workspace-retention.py),
# and the lease workers share with it.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.calder.controller;
  helper = pkgs.writers.writePython3 "calder-workspace-retention" {
    flakeIgnore = [
      "E501"
      "W503"
    ];
  } (builtins.readFile ./workspace-retention.py);
in
{
  options.services.calder.controller.retention = {
    enable = lib.mkEnableOption "hourly retention of leased Calder workspaces";
    metricsFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "/var/lib/node-exporter/textfile/calder-retention.prom";
      description = "Prometheus textfile for the slots and snapshots that are over their age but were skipped (`calder_workspace_retention_skipped`), and for the last whole scan. The journal names each one and why.";
    };
  };

  config = lib.mkIf (cfg.enable && cfg.retention.enable) {
    systemd.tmpfiles.rules = [
      "f /run/lock/calder-workspaces.lock 0660 root calder-workers -"
      "d /var/lib/calder/retention 0700 root root -"
    ];

    systemd.services.calder-workspace-retention = {
      description = "Remove unused generated Calder slots and dependency snapshots";
      restartIfChanged = false;
      path = [
        pkgs.btrfs-progs
        pkgs.coreutils
        pkgs.systemd
      ];
      serviceConfig = {
        Type = "oneshot";
        ExecStart = lib.escapeShellArgs (
          [ helper ]
          ++ lib.optionals (cfg.retention.metricsFile != null) [
            "--metrics"
            cfg.retention.metricsFile
          ]
        );
        Nice = 19;
        IOSchedulingClass = "idle";
        MemoryMax = "256M";
        MemorySwapMax = "0";
        UMask = "0077";
        TimeoutStartSec = "30s";
        TimeoutStopSec = "30s";
      };
    };

    systemd.timers.calder-workspace-retention = {
      wantedBy = [ "timers.target" ];
      timerConfig = {
        # It skips while a job runs. One try a night was skipped in 3 of 8 nights, and each of those nights had
        # at least 2 of 15 hourly tries with no job.
        OnCalendar = "hourly";
        RandomizedDelaySec = "15m";
        Persistent = true;
        Unit = lib.mkDefault "calder-workspace-retention.service";
      };
    };
  };
}
