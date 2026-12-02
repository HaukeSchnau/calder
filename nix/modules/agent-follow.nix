# Agents run the controller's Calder, so a job means the same thing on every host. The controller lists
# the build it publishes for each platform in agents.json (controller.nix's `agentsDir`), which agents
# fetch from `agentsUrl`.
#   calder-agent-follow run CALDER_ARGS...  starts that build, or `fallback` while it can't be fetched
#   calder-agent-follow check             restarts the agent onto a newer build once it runs no job
# `root` is a GC root and names the build the agent runs. Exported as `lib.agentFollow`.
{
  lib,
  pkgs,
  agentsUrl,
  system,
  fallback,
  root,
  restart,
  # Succeeds while the agent runs a job. The default sees every Calder worker on the host, so a host
  # with two agents gives each its own.
  busy ? "pgrep -f 'main.ts worker'",
}:
pkgs.writeShellApplication {
  name = "calder-agent-follow";
  runtimeInputs = [
    pkgs.coreutils
    pkgs.curl
    pkgs.jq
  ]
  ++ lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.procps;
  # nix-store comes from PATH: the host's own Nix, which talks to its daemon.
  text = ''
    want() {
      curl -fsS --max-time 10 ${agentsUrl} | jq -er --arg system ${system} '.[$system]'
    }

    case ''${1:-} in
      run)
        shift
        mkdir -p "$(dirname ${root})"
        if ! calder=$(want) || ! nix-store --realise --add-root ${root} "$calder" >/dev/null; then
          echo "calder-agent-follow: the controller's Calder isn't available, starting ${fallback}" >&2
          calder=${fallback}
          ln -sfn "$calder" ${root}
        fi
        exec "$calder/bin/calder" "$@"
        ;;
      check)
        calder=$(want) || exit 0
        [[ $calder == "$(readlink ${root} || true)" ]] && exit 0
        # A restart would end the running jobs, so a busy agent waits for the next check.
        ${busy} >/dev/null && exit 0
        nix-store --realise "$calder" >/dev/null || exit 0
        # A job, such as a deploy, may have started while the build came.
        ${busy} >/dev/null && exit 0
        echo "calder-agent-follow: restarting onto $calder" >&2
        ${restart}
        ;;
      *)
        echo "usage: calder-agent-follow run CALDER_ARGS... | check" >&2
        exit 2
        ;;
    esac
  '';
}
