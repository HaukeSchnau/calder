# Bun and Node from projects-sdk, shared by the dev shell and the package. Calder runs on Bun, and
# Node runs Vite+ until tsrs runs under Bun (projects-sdk docs/toolchain.md).
{ pkgs, sdk }:
import "${sdk}/lib/toolchain.nix" {
  inherit pkgs;
  root = ../.;
}
