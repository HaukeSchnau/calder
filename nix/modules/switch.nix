# How a Calder agent switches this host (Calder's Deploy.host, `calder agent --switch`).
# `calder-switch <system>` starts calder-switch@<system>.service, which as root points the system
# profile at the system and runs its switch-to-configuration, in a unit of its own: the switch then
# finishes when it restarts what started it, or systemd itself, which drops systemctl's connection.
# The client follows the unit through the log and status the unit leaves in /run/calder-switch, not
# through systemctl, prints the switch's output and exits with its code (4: some units failed).
# The unit takes only this host's own NixOS systems and runs one switch at a time. Polkit lets the
# users in `users` start it and nothing else.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.calder.switch;
  dir = "/run/calder-switch";

  run = pkgs.writeShellApplication {
    name = "calder-switch-run";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.util-linux
      config.nix.package
    ];
    text = ''
      system=$1
      # The client starts only store paths, whose hash names the log and status it waits for.
      [[ $system =~ ^/nix/store/([a-z0-9]{32})-[^/]+$ ]] || exit 0
      hash=''${BASH_REMATCH[1]}
      mkdir -p ${dir}
      log=${dir}/$hash.log
      status=${dir}/$hash.status
      rm -f "$log" "$status"

      # The unit always succeeds, so a failed switch leaves no failed unit behind; the status says how
      # it went, written once the log is complete.
      code=1
      finish() {
        exec 1>&- 2>&-
        wait "$tee" || true
        echo "$code" > "$status.new"
        mv "$status.new" "$status"
      }
      trap finish EXIT
      exec > >(tee "$log") 2>&1
      tee=$!

      if [[ ! $system =~ ^/nix/store/[a-z0-9]{32}-nixos-system-${config.system.name}-[^/]+$ || ! -x $system/bin/switch-to-configuration ]]; then
        echo "calder-switch: $system is not one of ${config.system.name}'s NixOS systems"
        exit 0
      fi
      exec 9> ${dir}/lock
      flock 9
      nix-env --profile /nix/var/nix/profiles/system --set "$system"
      if "$system/bin/switch-to-configuration" switch; then code=0; else code=$?; fi
    '';
  };

  client = pkgs.writeShellApplication {
    name = "calder-switch";
    runtimeInputs = [
      pkgs.coreutils
      config.systemd.package
    ];
    text = ''
      system=$1
      if [[ ! $system =~ ^/nix/store/([a-z0-9]{32})-[^/]+$ ]]; then
        echo "calder-switch: $system is not a store path" >&2
        exit 2
      fi
      hash=''${BASH_REMATCH[1]}
      unit="calder-switch@$(systemd-escape --path "$system").service"
      log=${dir}/$hash.log
      status=${dir}/$hash.status
      # The unit replaces both files when it starts, so a file other than the one there now is this
      # switch's. By inode and change time, not the clock, which a resume may step back.
      id() { stat -c '%i %Z' "$1" 2>/dev/null || true; }
      log_before=$(id "$log")
      status_before=$(id "$status")
      fresh() {
        local before=$log_before
        [[ $1 == "$status" ]] && before=$status_before
        [[ -f $1 && $(id "$1") != "$before" ]]
      }

      if ! systemctl start --no-block "$unit"; then
        echo "calder-switch: could not start $unit" >&2
        exit 1
      fi

      printed=0
      show() {
        fresh "$log" || return 0
        local size
        size=$(stat -c %s "$log")
        if ((size > printed)); then
          tail -c "+$((printed + 1))" "$log" | head -c "$((size - printed))"
          printed=$size
        fi
      }

      # The unit leaves a status whenever it ran. One that ended without, or never started, didn't switch.
      deadline=$((SECONDS + 7200))
      started=false
      ended=0
      until fresh "$status"; do
        show
        state=$(systemctl show -P ActiveState "$unit" 2>/dev/null || true)
        if [[ $state == activating || $state == active ]] || fresh "$log"; then started=true; fi
        if $started && [[ $state == inactive || $state == failed ]]; then ended=$((ended + 1)); else ended=0; fi
        if ((ended > 2)) || { ! $started && ((SECONDS > 60)); }; then
          echo "calder-switch: $unit ended without switching ($state)" >&2
          exit 1
        fi
        if ((SECONDS > deadline)); then
          echo "calder-switch: $unit didn't finish within 2 hours" >&2
          exit 1
        fi
        sleep 1
      done
      show
      exit "$(cat "$status")"
    '';
  };
in
{
  options.services.calder.switch = {
    users = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Users who may switch this host with `calder-switch`: the Calder agents that deploy it.";
    };
    command = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      default = client;
      description = "`calder-switch <system>`, the agents' `--switch`.";
    };
  };

  config = lib.mkIf (cfg.users != [ ]) {
    systemd.services."calder-switch@" = {
      description = "Switch to the NixOS system %I for Calder";
      # The switch that runs here must not stop or restart it, also not one to a system without it.
      restartIfChanged = false;
      stopIfChanged = false;
      unitConfig.X-StopOnRemoval = false;
      serviceConfig = {
        Type = "oneshot";
        # %f: the instance unescaped as a path, with its leading slash.
        ExecStart = "${lib.getExe run} %f";
        TimeoutStartSec = "1h";
      };
    };

    security.polkit.enable = true;
    security.polkit.extraConfig = ''
      polkit.addRule(function (action, subject) {
        if (action.id === "org.freedesktop.systemd1.manage-units" && ${builtins.toJSON cfg.users}.indexOf(subject.user) >= 0) {
          var unit = action.lookup("unit");
          if (unit && /^calder-switch@[^\/]+\.service$/.test(unit) && action.lookup("verb") === "start") {
            return polkit.Result.YES;
          }
        }
      });
    '';
  };
}
