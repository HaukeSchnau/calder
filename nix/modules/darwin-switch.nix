# How a Calder agent switches this Mac (Calder's Deploy.host, `calder agent --switch`), as switch.nix
# does on NixOS. `calder-switch <system>` puts the system in a queue only `user` may write and starts
# a root launchd daemon, which points the system profile at it and runs its activation. The activation
# reloads daemons whose plist changed, so the daemon's plist names a fixed script in /etc and stays the
# same across deploys. The client follows the switch through the log and status the daemon leaves in
# /var/run/calder-switch, prints the activation's output and exits with its code.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.calder.switch;
  # Real paths: launchd watches the queue through fsevents, which reports /private/var/..., so a
  # QueueDirectories entry through the /var link never fires.
  queue = "/private/var/lib/calder-switch/queue";
  service = "system/${cfg.label}";
  dir = "/private/var/run/calder-switch";

  run = pkgs.writeShellApplication {
    name = "calder-switch-run";
    runtimeInputs = [
      pkgs.coreutils
      config.nix.package
    ];
    text = ''
      mkdir -p ${dir}
      # One request per start: launchd starts the daemon again while the queue holds another.
      for request in ${queue}/*; do
        [[ -f $request ]] || continue
        hash=$(basename "$request")
        system=$(head -c 4096 "$request" || true)
        rm -f "$request"
        [[ $hash =~ ^[a-z0-9]{32}$ ]] || continue
        log=${dir}/$hash.log
        status=${dir}/$hash.status
        rm -f "$log" "$status"
        code=1
        {
          if [[ ! $system =~ ^/nix/store/$hash-darwin-system-[^/]+$ || ! -x $system/activate ]]; then
            echo "calder-switch: the request for $hash is not one of this Mac's systems"
          elif ! nix-env --profile /nix/var/nix/profiles/system --set "$system"; then
            echo "calder-switch: the system profile couldn't be set to $system"
          elif "$system/activate"; then
            code=0
          else
            code=$?
          fi
        } > "$log" 2>&1
        echo "$code" > "$status.new"
        mv "$status.new" "$status"
        exit 0
      done
    '';
  };

  client = pkgs.writeShellApplication {
    name = "calder-switch";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      system=$1
      if [[ ! $system =~ ^/nix/store/([a-z0-9]{32})-[^/]+$ ]]; then
        echo "calder-switch: $system is not a store path" >&2
        exit 2
      fi
      hash=''${BASH_REMATCH[1]}
      log=${dir}/$hash.log
      status=${dir}/$hash.status
      # The daemon replaces the status when it takes the request, so a file other than the one there now
      # is this switch's. By inode and change time, not the clock.
      id() { stat -c '%i %Z' "$1" 2>/dev/null || true; }
      before=$(id "$status")
      fresh() { [[ -f $status && $(id "$status") != "$before" ]]; }

      request=${queue}/$hash
      printf %s "$system" > ${queue}/.request
      mv ${queue}/.request "$request"

      # launchd doesn't always start the daemon for its queue (its runs stay 0, for /var and
      # /private/var alike), so the client starts it, which `user` needs sudo for without a password.
      start() { /usr/bin/sudo -n /bin/launchctl kickstart ${service} >/dev/null 2>&1 || true; }
      start

      deadline=$((SECONDS + 7200))
      until fresh; do
        if [[ -f $request ]] && ((SECONDS % 10 == 0)); then start; fi
        # A daemon that never took the request must not switch after the deploy gave up on it.
        if [[ -f $request ]] && ((SECONDS > 120)); then
          rm -f "$request"
          echo "calder-switch: the switch daemon didn't take the request within 2 minutes" >&2
          exit 1
        fi
        if ((SECONDS > deadline)); then
          echo "calder-switch: the switch to $system didn't finish within 2 hours" >&2
          exit 1
        fi
        sleep 1
      done
      cat "$log"
      exit "$(cat "$status")"
    '';
  };
in
{
  options.services.calder.switch = {
    user = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "The user who may switch this Mac with `calder-switch`: the Calder agent that deploys it. It needs `sudo -n launchctl kickstart system/<label>`.";
    };
    label = lib.mkOption {
      type = lib.types.str;
      default = "org.nixos.calder-switch";
      description = "The switch daemon's launchd label.";
    };
    command = lib.mkOption {
      type = lib.types.package;
      default = client;
      defaultText = lib.literalMD "`calder-switch`, which queues the system for the daemon";
      description = "`calder-switch <system>`, the agent's `--switch`.";
    };
  };

  config = lib.mkIf (cfg.user != null) {
    # nix-darwin's activation runs `launchctl setenv` for these as the user but in the switch daemon's
    # system domain, which macOS refuses ("Operation not permitted while System Integrity Protection is
    # engaged"), and the activation stops there.
    assertions = [
      {
        assertion = config.launchd.user.envVariables == { };
        message = "launchd.user.envVariables can't be set on a Mac its Calder agent deploys: the switch daemon's activation can't run `launchctl setenv` for the user. Set them from a user launch agent instead (launchd.user.agents.<name>.serviceConfig with RunAtLoad and `launchctl setenv`).";
      }
    ];

    environment.etc."calder-switch/run".source = lib.getExe run;

    launchd.daemons.calder-switch.serviceConfig = {
      Label = cfg.label;
      ProgramArguments = [ "/etc/calder-switch/run" ];
      QueueDirectories = [ queue ];
      StandardErrorPath = "/var/log/calder-switch.log";
    };

    # The queue belongs to the agent's user alone, and launchd needs it before it loads the daemon.
    system.activationScripts.preActivation.text = ''
      mkdir -p ${queue}
      chown ${cfg.user} ${queue}
      chmod 0700 ${queue}
    '';
  };
}
