# A Calder agent on a Mac that runs no CI jobs (`calder agent --slots 0`): it only deploys this Mac
# (Calder's Deploy.host) through darwin-switch.nix, as the primary user in that user's launchd domain.
# It runs the controller's Calder (agent-follow.nix), and its plist names a fixed start script, so a
# switch leaves a running deploy alone. A new script takes effect once the agent restarts, which
# `idle` says is safe: compare `started` with `start` to see whether it runs an outdated one.
{ self }:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.calder.deployAgent;
  user = config.system.primaryUser;
  home = config.users.users.${user}.home;
  state = "${home}/.local/state/calder-deploy";
  path = "${home}/.nix-profile/bin:/run/current-system/sw/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  follow = import ./agent-follow.nix {
    inherit lib pkgs;
    inherit (cfg) agentsUrl;
    system = pkgs.stdenv.hostPlatform.system;
    fallback = cfg.package;
    root = "${state}/calder";
    restart = "/bin/launchctl kickstart -k \"gui/$(id -u)/${cfg.label}\"";
  };
  # svlogd owns the log and rotates it; newsyslog would rename it under a writer launchd never reopens.
  logDir = "${home}/Library/Logs/calder-deploy";
  start = "/etc/calder-deploy/start";
  started = "${state}/started";
  startScript = pkgs.writeShellScript "calder-deploy-start" ''
    set -euo pipefail
    self=$(${pkgs.coreutils}/bin/readlink -f "$0")
    ${pkgs.coreutils}/bin/mkdir -p ${lib.escapeShellArg state}
    ${pkgs.coreutils}/bin/ln -sfn "$self" ${lib.escapeShellArg started}
    export HOME=${lib.escapeShellArg home} PATH=${lib.escapeShellArg path}
    ${pkgs.coreutils}/bin/mkdir -p ${lib.escapeShellArg logDir}
    printf 's10485760\nn5\n' > ${lib.escapeShellArg "${logDir}/config"}
    exec > >(exec ${pkgs.runit}/bin/svlogd -tt ${lib.escapeShellArg logDir}) 2>&1
    exec ${
      lib.escapeShellArgs [
        (lib.getExe follow)
        "run"
        "agent"
        "--url"
        cfg.url
        "--token-file"
        cfg.tokenFile
        "--name"
        cfg.name
        "--slots"
        "0"
        "--workspaces"
        "${state}/workspaces"
        "--deploys"
        cfg.name
        "--switch"
        (lib.getExe config.services.calder.switch.command)
      ]
    }
  '';
  idle = pkgs.writeShellScript "calder-deploy-idle" ''
    if /usr/bin/pgrep -u ${user} -f 'main.ts worker' >/dev/null; then
      echo "Calder deploys this Mac"
      exit 1
    fi
  '';
in
{
  key = toString ./darwin-agent.nix;
  _file = ./darwin-agent.nix;

  imports = [ ./darwin-switch.nix ];

  options.services.calder.deployAgent = {
    enable = lib.mkEnableOption "a Calder agent that only deploys this Mac";
    name = lib.mkOption {
      type = lib.types.str;
      description = "The name the agent registers under and pipelines' Deploy.host steps give this Mac.";
    };
    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.calder;
      defaultText = lib.literalExpression "calder.packages.\${pkgs.stdenv.hostPlatform.system}.calder";
      description = "The Calder the agent starts while it can't fetch the controller's (agent-follow.nix).";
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
      description = "File with the agent's token (controller.nix `agentKeyFile`), which the primary user reads.";
    };
    label = lib.mkOption {
      type = lib.types.str;
      default = "org.nixos.calder-deploy";
      description = "The agent's launchd label; its follow timer's is `<label>-follow`.";
    };
    start = lib.mkOption {
      type = lib.types.str;
      readOnly = true;
      default = start;
      description = "The script the agent's plist starts, which a switch replaces.";
    };
    started = lib.mkOption {
      type = lib.types.str;
      readOnly = true;
      default = started;
      description = "Links to the script the running agent started from.";
    };
    idle = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      default = idle;
      defaultText = lib.literalMD "a script";
      description = "Exits 0 while the agent deploys nothing, so restarting it onto a new `start` is safe.";
    };
  };

  config = lib.mkIf cfg.enable {
    services.calder.switch.user = user;

    launchd.user.agents.calder-deploy = {
      command = start;
      serviceConfig = {
        Label = cfg.label;
        RunAtLoad = true;
        KeepAlive = true;
        ThrottleInterval = 30;
        # Only the start script's own errors; the agent's output goes to logDir.
        StandardErrorPath = "${home}/Library/Logs/calder-deploy-error.log";
      };
    };
    environment.etc."calder-deploy/start".source = startScript;

    # Moves the agent onto the controller's Calder when that changes.
    launchd.user.agents.calder-deploy-follow.command = "${lib.getExe follow} check";
    launchd.user.agents.calder-deploy-follow.serviceConfig = {
      Label = "${cfg.label}-follow";
      StartInterval = 30;
      EnvironmentVariables = {
        HOME = home;
        PATH = path;
      };
      StandardErrorPath = "${home}/Library/Logs/calder-deploy-follow.log";
    };
  };
}
