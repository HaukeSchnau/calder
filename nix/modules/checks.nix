# Unit tests for the modules' Python helpers, plain Python on any system, a VM that switches
# through calder-switch (switch.nix) as an agent does, and one whose controller (controller.nix)
# runs two jobs of a pool.
{
  lib,
  pkgs,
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
  # neither in the jobs' directory nor through the other job's processes. A pull request's unit has a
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
            [[ $2 == other ]] && exec sleep infinity
            {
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
          oauthClientId = "calder";
          oauthClientSecretFile = "/dev/null";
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
      for job in ["own", "other"]:
          machine.succeed(f"echo token-{job} > /run/calder/jobs/{job}.token")
          machine.succeed(f"chown calder:calder-pr /run/calder/jobs/{job}.token")
          machine.succeed(f"chmod 0640 /run/calder/jobs/{job}.token")

      machine.succeed("systemctl start calder-job-pr@other.service")
      # The probe's last read fails, and so does its unit.
      machine.execute("systemctl start --wait calder-job-pr@own.service")
      probe = machine.succeed("cat /var/lib/calder/home/pr/probe")
      print(probe)
      assert "own token-own" in probe, "the job didn't read its own token"
      assert "listed /run/calder/jobs/own.token\n" in probe, "the job sees other jobs' tokens"
      assert "token-other" not in probe, "the job read another job's token"
      up = [l for l in probe.splitlines() if l.startswith("up ") and ": lo:" not in l and "LOWER_UP" in l]
      assert up, "no link but loopback is up in a pull request's job, so a browser there reports offline"
      for address in ["1.1.1.1", "2606:4700::1111"]:
          assert f"no route to {address}" in probe, f"a pull request's job has a route to {address}"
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
