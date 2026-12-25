# What a job's unit gets of its project's state, on the controller's host (controller.nix) and on an
# agent's (agent.nix): the home and the workspaces that its pool keeps for the project, at the paths
# `home` and `workspaces` of the pool, and nothing else in the directory `state`. They are in
# `<state>/projects/<pool>/<project>/{home,workspaces}`. On the controller's host (`sources`) also the
# mirrors that `<job>.mirrors` lists, its project's and its flake's inputs', and the pipelines extracted
# from its project's revisions, both read-only.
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
  state,
  links,
  home,
  workspaces,
  # `mirrorsFile`, and the directories `mirrors` and `revs`; null on an agent's host, which has none.
  sources ? null,
}:
let
  inherit (pkgs) lib;
  projects = "${state}/projects";
  user = "calder-${pool}";
  prepare = pkgs.writeShellScript "calder-project-state" (
    ''
      set -euo pipefail
      PATH=${pkgs.coreutils}/bin
      job=$1 file=$2
      if [[ -e $file ]]; then
        project=$(< "$file")
        if [[ ! $project =~ ^[A-Za-z0-9_.-]+$ || $project == . || $project == .. ]]; then
          echo "'$project' is no project's name" >&2
          exit 1
        fi
        own=${projects}/${pool}/$project
        # The project's directory stays root's, so a job can't put a link in place of either.
        install -d -m 0755 ${projects} ${projects}/${pool} "$own"
        install -d -m 0700 -o ${user} -g ${user} "$own/home" "$own/workspaces"
        home=$own/home workspaces=$own/workspaces
      else
        # A controller or an agent from before it wrote the name, which runs until it is idle.
        project= home=${home} workspaces=${workspaces}
      fi
      # Root's alone, since they show other jobs' mirrors. A job still finds the mounts' names in its mountinfo.
      install -d -m 0700 ${links} "${links}/$job"
      ln -sfn "$home" "${links}/$job/home"
      ln -sfn "$workspaces" "${links}/$job/workspaces"
    ''
    + lib.optionalString (sources != null) ''
      PATH=$PATH:${pkgs.util-linux}/bin
      if [[ -z $project || ! -e $3 ]]; then
        ln -sfn ${sources.mirrors} "${links}/$job/mirrors"
        ln -sfn ${sources.revs} "${links}/$job/revs"
        exit 0
      fi
      # Mounts, since a link in the job's view would lead to what it doesn't see.
      show() {
        [[ -d $1 && ! -L $1 ]] || return 0
        install -d -m 0755 "$2"
        mount --bind "$1" "$2"
      }
      install -d -m 0755 "${links}/$job/mirrors" "${links}/$job/revs"
      while read -r mirror; do
        if [[ ! $mirror =~ ^[A-Za-z0-9_.-]+[.]git$ ]]; then
          echo "'$mirror' is no mirror's name" >&2
          exit 1
        fi
        show "${sources.mirrors}/$mirror" "${links}/$job/mirrors/$mirror"
      done <"$3"
      show "${sources.revs}/$project" "${links}/$job/revs/$project"
    ''
  );
  # Never a recursive removal: what a mount shows is the mirror itself. `rmdir` leaves one that is still there.
  remove = pkgs.writeShellScript "calder-project-state-remove" ''
    PATH=${pkgs.coreutils}/bin:${pkgs.util-linux}/bin
    shopt -s nullglob dotglob
    cd ${links}/"$1" || exit 0
    for directory in mirrors revs; do
      [[ -d $directory && ! -L $directory ]] || continue
      for shown in "$directory"/*/; do umount "$shown"; done
      rmdir "$directory"/* "$directory"
    done
    rm -f home workspaces mirrors revs
    cd / && rmdir "${links}/$1"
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
      ExecStart =
        "${prepare} %i ${projectFile}" + lib.optionalString (sources != null) " ${sources.mirrorsFile}";
      # After a start that failed halfway, too.
      ExecStopPost = "${remove} %i";
    };
  };
  unit = rec {
    requires = [ "calder-project-${pool}@%i.service" ];
    after = requires;
  };
  service = {
    TemporaryFileSystem = [ "${state}:ro" ];
    BindPaths = [
      "${links}/%i/home:${home}"
      "${links}/%i/workspaces:${workspaces}"
    ];
    BindReadOnlyPaths = lib.optionals (sources != null) [
      "${links}/%i/mirrors:${sources.mirrors}"
      "${links}/%i/revs:${sources.revs}"
    ];
  };
}
