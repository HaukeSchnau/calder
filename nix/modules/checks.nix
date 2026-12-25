# Unit tests for the modules' Python helpers, plain Python on any system, a VM that switches
# through calder-switch (switch.nix) as an agent does, and two whose controller (controller.nix) and agent
# (agent.nix) run jobs of two projects in a pool.
{
  lib,
  pkgs,
  agent,
  controller,
}:
# x86_64-linux only, on a builder with KVM (.calder/ci.ts).
lib.optionalAttrs (pkgs.stdenv.hostPlatform.system == "x86_64-linux") {
  # The agent's user switches to a specialisation and back, a switch that leaves a unit failed exits 4
  # and keeps the system, the unit refuses a store path that isn't one of the host's systems, and
  # polkit refuses every other user.
  calder-switch = pkgs.testers.runNixOSTest {
    name = "calder-switch";
    nodes.machine = {
      imports = [ ./switch.nix ];
      services.calder.switch.users = [ "agent" ];
      # A switch installs the boot loader, which the test VM's disk can't take.
      boot.loader.grub.enable = false;
      users.users.agent = {
        isSystemUser = true;
        group = "agent";
      };
      users.groups.agent = { };
      users.users.other = {
        isSystemUser = true;
        group = "other";
      };
      users.groups.other = { };
      environment.systemPackages = [ pkgs.hello ];
      environment.etc.generation.text = "first";
      specialisation.second.configuration.environment.etc.generation.text = lib.mkForce "second";
      specialisation.failing.configuration.systemd.services.broken = {
        wantedBy = [ "multi-user.target" ];
        serviceConfig = {
          Type = "oneshot";
          ExecStart = "${pkgs.coreutils}/bin/false";
        };
      };
    };

    testScript = { nodes, ... }: ''
      switch = "${lib.getExe nodes.machine.services.calder.switch.command}"
      machine.wait_for_unit("multi-user.target")
      first = machine.succeed("readlink -f /run/current-system").strip()
      second = first + "/specialisation/second"
      second = machine.succeed(f"readlink -f {second}").strip()
      failing = machine.succeed(f"readlink -f {first}/specialisation/failing").strip()

      def as_agent(command, user="agent"):
          return machine.execute(f"runuser -u {user} -- {command} 2>&1")

      status, output = as_agent(f"{switch} {second}")
      print(output)
      assert status == 0, f"switching to the specialisation exited {status}"
      assert "activating the configuration" in output, "the client didn't print the switch's output"
      machine.succeed("grep -qx second /etc/generation")
      assert machine.succeed("readlink -f /run/current-system").strip() == second
      assert machine.succeed("readlink -f /nix/var/nix/profiles/system").strip() == second

      status, output = as_agent(f"{switch} {failing}")
      print(output)
      assert status == 4, f"a switch that left a unit failed exited {status}, not 4"
      assert "broken.service" in output
      assert machine.succeed("readlink -f /run/current-system").strip() == failing

      status, output = as_agent(f"{switch} {first}")
      assert status == 0, f"switching back exited {status}: {output}"
      machine.succeed("grep -qx first /etc/generation")

      status, output = as_agent(f"{switch} ${pkgs.hello}")
      assert status == 1 and "is not one of machine's NixOS systems" in output, output
      assert machine.succeed("readlink -f /run/current-system").strip() == first

      status, output = as_agent(f"{switch} {second}", user="other")
      assert status == 1 and "could not start" in output, output
      assert machine.succeed("readlink -f /run/current-system").strip() == first
    '';
  };

  # A job's unit reads its own token and no other job's of its pool, whose user may read them all,
  # neither in the jobs' directory nor through the other job's processes. It finds its project's home and
  # workspaces, where an earlier job of the project left files, and no other project's. A pull request's unit has a
  # link that is up beside loopback, so a browser in it reports online, and still no route out.
  calder-job-sandbox = pkgs.testers.runNixOSTest {
    name = "calder-job-sandbox";
    nodes.machine = {
      imports = [ controller ];
      services.calder.controller = {
        enable = true;
        # As on srv-2: the units start the worker under the workspaces' lock.
        retention.enable = true;
        # A worker that says what it reads, also through the other job's view of the file system, in
        # Calder's place, so the test runs again only when the modules change.
        package =
          pkgs.writeShellScriptBin "calder" ''
            workspaces=/var/lib/calder/workspaces/pr
            echo "$2" >>"$HOME/jobs"
            echo "$2" >>"$workspaces/jobs"
            echo "$2" >/dev/shm/left
            ${pkgs.util-linux}/bin/ipcmk -M 4096
            [[ $2 == other ]] && exec sleep infinity
            {
              echo "home $HOME" $(ls "$HOME")
              echo "workspaces" $(ls "$workspaces")
              echo "homes" $(ls /var/lib/calder/home) "all" $(ls /var/lib/calder/workspaces)
              echo "projects" $(ls /var/lib/calder/projects)
              for root in "" /proc/[0-9]*/root; do
                ls $root/var/lib/calder/projects/pr/ebb 2>/dev/null && echo "through '$root'"
              done
              touch /var/lib/calder/home/x 2>/dev/null && echo "wrote beside the home"
              echo "links" $(ls /run/calder-projects 2>&1)
              echo "shared memory" $(ls /dev/shm) $(${pkgs.util-linux}/bin/ipcs -m | grep -c 0x)
              echo "state" $(ls /var/lib/calder)
              echo "mirrors" $(ls /var/lib/calder/mirrors) "revs" $(ls /var/lib/calder/revs)
              cat /var/lib/calder/{mirrors/{app,lib,ebb}.git,revs/{app,ebb}}/content
              touch /var/lib/calder/mirrors/app.git/x 2>/dev/null && echo "wrote into the mirror"
              ${pkgs.iproute2}/bin/ip -o link show up | sed 's/^/up /'
              ${pkgs.iproute2}/bin/ip route get 1.1.1.1 || echo "no route to 1.1.1.1"
              ${pkgs.iproute2}/bin/ip route get 2606:4700::1111 || echo "no route to 2606:4700::1111"
              echo "own $(cat "$CALDER_TOKEN_FILE")"
              echo "listed" /run/calder/jobs/*
              cat /run/calder/jobs/other.token
              for root in /proc/[0-9]*/root; do
                cat "$root/run/calder/jobs/other.token" 2>/dev/null && echo "through $root"
              done
            } >"$HOME/probe" 2>&1
          ''
          // {
            sdk = "/sdk";
            ui = "/ui";
          };
        port = 18110;
        url = "http://localhost:18110";
        publicUrl = "http://localhost/app";
        web = {
          port = 18111;
          pds = "https://pds.example.org";
          users = [ ];
        };
        gitea = {
          url = "http://localhost:3000";
          tokenFile = "/dev/null";
          webhookSecretFile = "/dev/null";
        };
        promotionTokenFile = "/dev/null";
        owners = [ ];
        cache.url = "http://localhost:5000";
        slots = {
          plans = 1;
          builds = 1;
          tasks = 1;
          actions = 1;
        };
      };
      # Only the units are under test, not the controller.
      systemd.services.calder.wantedBy = lib.mkForce [ ];
    };

    testScript = ''
      machine.wait_for_unit("multi-user.target")
      # What the controller writes before it starts a job's unit (Jobs.ts).
      machine.succeed("install -d -m 0750 -o calder -g calder-workers /run/calder /run/calder/jobs")
      for source in ["mirrors/app.git", "mirrors/lib.git", "mirrors/ebb.git", "revs/app", "revs/ebb"]:
          machine.succeed(f"install -d -m 2750 -o calder -g calder-workers /var/lib/calder/{source}")
          machine.succeed(f"echo {source} is here > /var/lib/calder/{source}/content")
      # The project app, whose flake names lib, which was never mirrored under the name gone, and ebb.
      machine.succeed("printf 'app.git\nlib.git\ngone.git\n' > /run/calder/jobs/own.mirrors")
      machine.succeed("echo ebb.git > /run/calder/jobs/other.mirrors")
      for job in ["own", "other"]:
          machine.succeed(f"echo token-{job} > /run/calder/jobs/{job}.token")
          machine.succeed(f"echo -n {'ebb' if job == 'other' else 'app'} > /run/calder/jobs/{job}.project")
          machine.succeed(f"chown calder:calder-pr /run/calder/jobs/{job}.token")
          machine.succeed(f"chmod 0640 /run/calder/jobs/{job}.token")

      machine.succeed("systemctl start calder-job-pr@other.service")
      # The probe's last read fails, and so does its unit.
      machine.execute("systemctl start --wait calder-job-pr@own.service")
      probe = machine.succeed("cat /var/lib/calder/projects/pr/app/home/probe")
      print(probe)
      state = "/var/lib/calder/projects/pr"
      assert "home /var/lib/calder/home/pr jobs probe\n" in probe, "the job's home isn't its project's"
      assert "workspaces jobs\n" in probe, "the job's workspaces aren't its project's"
      assert "homes pr all pr\n" in probe, "the job sees other pools' homes or workspaces"
      assert "projects\n" in probe and "through" not in probe, "the job sees the projects' state"
      assert "wrote" not in probe, "the job may write beside its home or into a mirror"
      assert "state home mirrors revs workspaces\n" in probe, "the job sees more of the controller's state"
      assert "mirrors app.git lib.git revs app\n" in probe, "the job doesn't see its flake's mirrors alone"
      for source in ["mirrors/app.git", "mirrors/lib.git", "revs/app"]:
          assert f"{source} is here" in probe, f"the job doesn't read {source}"
      assert "ebb.git is here" not in probe and "revs/ebb is here" not in probe, "the job reads another project's code"
      assert "links" in probe and "links other" not in probe, "the job sees which projects' jobs run"
      assert "shared memory left 1\n" in probe, "the job sees another job's shared memory"
      # The other job still runs: its mounts stay, and what the ended one showed is where it was.
      machine.succeed("mountpoint /run/calder-projects/other/mirrors/ebb.git")
      # Systemd stops a job's state a moment after the job.
      machine.wait_until_succeeds("test ! -e /run/calder-projects/own", timeout=10)
      machine.succeed("systemctl stop calder-job-pr@other.service")
      machine.wait_until_succeeds("test ! -e /run/calder-projects/other", timeout=10)
      machine.fail("grep -q calder-projects /proc/self/mounts")
      for source in ["mirrors/app.git", "mirrors/lib.git", "mirrors/ebb.git", "revs/app", "revs/ebb"]:
          machine.succeed(f"grep -q 'is here' /var/lib/calder/{source}/content")
      for directory in ["home", "workspaces"]:
          machine.succeed(f"grep -qx own {state}/app/{directory}/jobs", f"grep -qx other {state}/ebb/{directory}/jobs")
          machine.fail(f"grep -q other {state}/app/{directory}/jobs")

      # The project's next job finds what the last one left. One whose controller names no project gets the
      # pool's, and one with a name that leads elsewhere doesn't start.
      machine.succeed("echo -n app > /run/calder/jobs/next.project", "touch /run/calder/jobs/{next,old,bad}.token")
      machine.succeed("echo -n ../ebb > /run/calder/jobs/bad.project")
      # One whose list names something else than a mirror doesn't start either, and leaves nothing mounted.
      machine.succeed("echo -n app > /run/calder/jobs/lists.project", "touch /run/calder/jobs/lists.token")
      machine.succeed("printf 'app.git\n../revs\n' > /run/calder/jobs/lists.mirrors")
      # A project's name may begin with a dot.
      machine.succeed("install -d /var/lib/calder/mirrors/.github.git", "touch /run/calder/jobs/dot.token")
      machine.succeed("echo -n .github > /run/calder/jobs/dot.project", "echo .github.git > /run/calder/jobs/dot.mirrors")
      for job in ["next", "old", "bad", "lists", "dot"]:
          machine.execute(f"systemctl start --wait calder-job-pr@{job}.service")
      machine.wait_until_succeeds("test -z \"$(ls /run/calder-projects)\"", timeout=10)
      machine.fail("grep -q calder-projects /proc/self/mounts")
      machine.fail("grep -qx lists /var/lib/calder/projects/pr/app/home/jobs")
      machine.succeed(f"test $(grep -cxE 'own|next' {state}/app/home/jobs) = 2")
      machine.succeed("grep -qx old /var/lib/calder/home/pr/jobs")
      machine.fail("grep -rqx bad /var/lib/calder")
      assert "own token-own" in probe, "the job didn't read its own token"
      assert "listed /run/calder/jobs/own.token\n" in probe, "the job sees other jobs' tokens"
      assert "token-other" not in probe, "the job read another job's token"
      up = [l for l in probe.splitlines() if l.startswith("up ") and ": lo:" not in l and "LOWER_UP" in l]
      assert up, "no link but loopback is up in a pull request's job, so a browser there reports offline"
      for address in ["1.1.1.1", "2606:4700::1111"]:
          assert f"no route to {address}" in probe, f"a pull request's job has a route to {address}"
    '';
  };

  # On an agent's host a job's unit also has its project's home and workspaces alone, and so has the
  # retention that works through them: a git repository whose hook runs there, or a link in place of a
  # directory that retention moves, reaches no other project.
  calder-agent-sandbox = pkgs.testers.runNixOSTest {
    name = "calder-agent-sandbox";
    nodes.machine =
      { config, ... }:
      {
        imports = [ agent ];
        services.calder.agent = {
          enable = true;
          package = pkgs.writeShellScriptBin "calder" ''
            [[ $1 == worker ]] || exec sleep infinity
            echo "$2" >>"$HOME/jobs"
            mkdir -p "$CALDER_WORKSPACES/pr"
            find /var/lib/calder-jobs -mindepth 1 -maxdepth 3 >"$HOME/probe"
          '';
          name = "machine";
          url = "http://localhost:1";
          agentsUrl = "http://localhost:1/agents.json";
          tokenFile = "/dev/null";
          slots = 1;
        };
        networking.firewall.enable = true;
        environment.systemPackages = [ pkgs.git ];
        virtualisation.diskSize = 2048;
        systemd.services.${config.services.calder.agent.service}.wantedBy = lib.mkForce [ ];
        systemd.timers.calder-jobs-retention.wantedBy = lib.mkForce [ ];
      };

    testScript =
      { nodes, ... }:
      let
        cfg = nodes.machine.services.calder.agent;
      in
      ''
        machine.wait_for_unit("multi-user.target")
        machine.succeed("install -d /var/lib/${cfg.service} && ln -sfn ${cfg.package} /var/lib/${cfg.service}/calder")
        for job, project in [("a1", "app"), ("e1", "ebb")]:
            directory = f"/run/${cfg.service}/jobs/{job}"
            machine.succeed(
                f"install -d -m 0750 -g calder-pr {directory}",
                f"echo token > {directory}/token",
                f"echo -n {project} > {directory}/project",
                f"systemctl start --wait calder-job-pr@{job}.service",
            )
        state = "/var/lib/calder-jobs/projects/pr"
        for project, job in [("app", "a1"), ("ebb", "e1")]:
            machine.succeed(f"grep -qx {job} {state}/{project}/home/jobs")
        machine.fail(f"grep /projects/ {state}/app/home/probe")

        # What a job of app could leave for its retention, and what ebb must not lose or give away.
        # Both homes were emptied lately, so this run leaves them.
        machine.succeed(
            f"echo secret > {state}/ebb/home/kept",
            f"touch {state}/ebb/home/.calder-retention {state}/app/home/.calder-retention",
            f"chown -R calder-pr:calder-pr {state}/ebb/home {state}/app/home",
        )
        slot = f"{state}/app/workspaces/pr/app/slot-0"
        hook = f"{slot}/src/.git/hooks/reference-transaction"
        git = f"git -c safe.directory=* -c user.name=a -c user.email=a@a -C {slot}/src"
        machine.succeed(
            f"mkdir -p {slot}/src {slot}/cache",
            f"git init -q {slot}/src",
            f"{git} commit -q --allow-empty -m one && {git} commit -q --allow-empty -m two",
            f"head -c 540M /dev/urandom > {slot}/src/.git/objects/large",
            f"printf '#!/bin/sh\\n{{ ls /var/lib/calder-jobs/projects {state}/ebb/home; ls /proc | grep -c \"^[0-9]\"; cat /proc/[0-9]*/root{state}/ebb/home/kept; }} >/var/lib/calder-jobs/home/pr/hook 2>&1\\n' > {hook}",
            f"chmod +x {hook}",
            f"ln -s {state}/ebb/home {state}/app/workspaces/.derivations",
            f"chown -hR calder-pr:calder-pr {state}/app/workspaces",
        )
        # A job of ebb runs meanwhile, whose files its pool's user reads through its process.
        machine.succeed(f"systemd-run --unit busy --uid calder-pr -p BindPaths={state}/ebb/home sleep infinity")
        # A project's name may begin with a dot.
        machine.succeed(f"install -d -o calder-pr -g calder-pr {state}/.github/home {state}/.github/workspaces")
        # A job uses the project busy, which waits without holding up the others.
        machine.succeed(f"install -d -o calder-pr -g calder-pr {state}/busy/home {state}/busy/workspaces")
        machine.succeed(f"systemd-run --unit uses flock --shared {state}/busy/workspaces $(command -v sleep) infinity")
        machine.wait_until_fails(f"flock --nonblock {state}/busy/workspaces true", timeout=10)
        machine.succeed("systemctl start calder-jobs-retention.service")
        assert machine.succeed("systemctl show -P ActiveState calder-jobs-retention-pr@busy.service").strip() == "activating"
        machine.succeed("systemctl stop uses.service")
        machine.wait_until_succeeds("journalctl -u calder-jobs-retention-pr@busy.service | grep 'since the run started'", timeout=20)
        for project in ["app", "ebb", ".github"]:
            machine.succeed(f"journalctl -u calder-jobs-retention-pr@{project}.service | grep 'since the run started'")
        print(machine.succeed("journalctl -o cat -u 'calder-jobs-retention*'"))
        machine.succeed("journalctl -u calder-jobs-retention-pr@app.service | grep 'compacted the git of pr/app/slot-0'")
        found = machine.succeed(f"cat {state}/app/home/hook")
        print(found)
        # The hook ran, and found neither the directory nor a process that has it.
        assert "/projects': No such file" in found and "secret" not in found, "retention of app read ebb's home"
        machine.succeed(f"grep -qx secret {state}/ebb/home/kept")
      '';
  };
}
// {
  calder-linux-vm =
    pkgs.runCommand "calder-linux-vm-tests" { nativeBuildInputs = [ pkgs.python3 ]; }
      ''
        cp ${./linux-vm-governor.py} linux-vm-governor.py
        cp ${./test_linux_vm_governor.py} test_linux_vm_governor.py
        python3 -m unittest test_linux_vm_governor
        touch "$out"
      '';
  calder-agent-retention =
    pkgs.runCommand "calder-agent-retention-tests"
      {
        nativeBuildInputs = [
          pkgs.git
          pkgs.python3
        ];
      }
      ''
        cp ${./agent-retention.py} agent-retention.py
        cp ${./test_agent_retention.py} test_agent_retention.py
        python3 -B -m unittest test_agent_retention
        touch "$out"
      '';
  calder-agent-slots =
    pkgs.runCommand "calder-agent-slots-tests" { nativeBuildInputs = [ pkgs.python3 ]; }
      ''
        cp ${./agent-slots.py} agent-slots.py
        cp ${./test_agent_slots.py} test_agent_slots.py
        python3 -B -m unittest test_agent_slots
        touch "$out"
      '';
  calder-workspace-retention =
    pkgs.runCommand "calder-workspace-retention-tests" { nativeBuildInputs = [ pkgs.python3 ]; }
      ''
        cp ${./workspace-retention.py} workspace-retention.py
        cp ${./test_workspace_retention.py} test_workspace_retention.py
        python3 -B -m unittest test_workspace_retention
        touch "$out"
      '';
}
// lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
  # A deploy-only agent's idle check counts only its own deploys: srv-2's job units are the controller's,
  # and counting them kept srv-2's agent on an old Calder for 2.5 hours on 6 Dec.
  calder-agent-idle =
    let
      idle =
        (pkgs.nixos {
          imports = [ (import ./agent.nix { self = null; }) ];
          services.calder.agent = {
            enable = true;
            name = "srv-2";
            url = "https://ci.example";
            agentsUrl = "https://ci.example/agents.json";
            tokenFile = "/run/token";
            slots = 0;
            deploys.enable = true;
          };
          system.stateVersion = "26.11";
        }).config.services.calder.agent.idle;
    in
    pkgs.runCommand "calder-agent-idle-tests" { } ''
      if grep -q list-units ${idle}; then
        echo "a deploy-only agent's idle check counts the host's job units" >&2
        exit 1
      fi
      grep -q "pgrep -u calder-agent -f 'main.ts worker'" ${idle} || {
        echo "a deploy-only agent's idle check doesn't count its deploys" >&2
        exit 1
      }
      touch "$out"
    '';
}
