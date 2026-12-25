# What a job's unit gets of its project's state, on the controller's host (controller.nix) and on an
# agent's (agent.nix): the home and the workspaces that its pool keeps for the project, at the paths
# `home` and `workspaces` of the pool, and nothing of any other's. They are in
# `<projects>/<pool>/<project>/{home,workspaces}`.
#
# Before the job's unit, which requires it, the unit `prepare` reads the project's name from `projectFile`,
# which the controller or the agent wrote beside the job's token, makes the two directories, and links to
# them from `<links>/<job>`, which the job's binds name: a unit's settings know the job (`%i`) but not its
# project. It is a unit of its own because systemd resolves a unit's binds before its first command.
{
  pkgs,
  pool,
  # The unit's name for the job is %i in these.
  projectFile,
  projects,
  links,
  home,
  workspaces,
}:
let
  user = "calder-${pool}";
  prepare = pkgs.writeShellScript "calder-project-state" ''
    set -euo pipefail
    PATH=${pkgs.coreutils}/bin
    job=$1 file=$2
    if [[ -e $file ]]; then
      project=$(< "$file")
      if [[ ! $project =~ ^[A-Za-z0-9_.-]+$ || $project == . || $project == .. ]]; then
        echo "'$project' is no project's name" >&2
        exit 1
      fi
      state=${projects}/${pool}/$project
      # The project's directory stays root's, so a job can't put a link in place of either.
      install -d -m 0755 ${projects} ${projects}/${pool} "$state"
      install -d -m 0700 -o ${user} -g ${user} "$state/home" "$state/workspaces"
      home=$state/home workspaces=$state/workspaces
    else
      # A controller or an agent from before it wrote the name, which runs until it is idle.
      home=${home} workspaces=${workspaces}
    fi
    # Root's alone, since they name the projects of other jobs.
    install -d -m 0700 ${links} "${links}/$job"
    ln -sfn "$home" "${links}/$job/home"
    ln -sfn "$workspaces" "${links}/$job/workspaces"
  '';
in
{
  # The unit `calder-project-<pool>@`, and what the job's unit gets for it.
  prepare = {
    description = "The project's state for the Calder ${pool} job %i";
    restartIfChanged = false;
    stopIfChanged = false;
    unitConfig = {
      # Goes with the job's unit.
      StopWhenUnneeded = true;
      CollectMode = "inactive-or-failed";
    };
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${prepare} %i ${projectFile}";
      ExecStop = "${pkgs.coreutils}/bin/rm -rf ${links}/%i";
    };
  };
  unit = rec {
    requires = [ "calder-project-${pool}@%i.service" ];
    after = requires;
  };
  service = {
    TemporaryFileSystem = [
      "${dirOf home}:ro"
      "${dirOf workspaces}:ro"
      "${projects}:ro"
    ];
    BindPaths = [
      "${links}/%i/home:${home}"
      "${links}/%i/workspaces:${workspaces}"
    ];
  };
}
