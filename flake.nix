{
  description = "Calder: CI/CD written in Effect TypeScript, built on Nix";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    projects-sdk = {
      # projects-sdk#20's commit, for fetchBunDeps' platform lists, until its tag is cut.
      url = "git+https://git.schnau.dev/schnau/projects-sdk?ref=feat/bun-deps-platform-lists&rev=848de72930f1283067c780afea390f48d7da8ab4";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      projects-sdk,
    }:
    let
      systems = [
        "aarch64-linux"
        "x86_64-linux"
        "aarch64-darwin"
      ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      toolchain = pkgs: import ./nix/toolchain.nix { inherit pkgs; sdk = projects-sdk; };
    in
    {
      packages = forAll (pkgs: rec {
        calder = pkgs.callPackage ./nix/package.nix {
          toolchain = toolchain pkgs;
          sdk = projects-sdk;
        };
        site = pkgs.callPackage ./nix/site.nix { };
        default = calder;
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = builtins.attrValues (toolchain pkgs) ++ [
            pkgs.git
            # What the package puts on the worker's PATH for its locks (nix/package.nix).
            pkgs.flock
            # calder check's tests run it against a jj workspace.
            pkgs.jujutsu
          ];
        };
      });

      # Modules that run Calder on NixOS and macOS (nix/modules/README.md). A host's own settings,
      # such as its addresses and secrets, go in their options.
      nixosModules = {
        controller = import ./nix/modules/controller.nix { inherit self; };
        agent = import ./nix/modules/agent.nix { inherit self; };
        switch = ./nix/modules/switch.nix;
        rollbackDrill = ./nix/modules/rollback-drill.nix;
      };
      darwinModules = {
        deployAgent = import ./nix/modules/darwin-agent.nix { inherit self; };
        switch = ./nix/modules/darwin-switch.nix;
        linuxVm = import ./nix/modules/linux-vm.nix { inherit self nixpkgs; };
      };
      lib = {
        # `calder-agent-follow`, which starts an agent on the controller's Calder (agent-follow.nix).
        agentFollow = import ./nix/modules/agent-follow.nix;
        # The alert rules, as vmalert rule groups (alerts.nix).
        alerts = import ./nix/modules/alerts.nix;
      };

      checks = forAll (
        pkgs:
        {
          package = self.packages.${pkgs.stdenv.hostPlatform.system}.calder;
          site = self.packages.${pkgs.stdenv.hostPlatform.system}.site;
        }
        // import ./nix/modules/checks.nix {
          inherit pkgs;
          inherit (nixpkgs) lib;
          inherit (self.nixosModules) controller;
        }
      );
    };
}
