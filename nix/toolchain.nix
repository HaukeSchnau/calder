# Bun and Node from projects-sdk, shared by the dev shell and the package. Calder runs on Bun. The
# tests also start std's step scripts, which pass values as arguments after `node -e`, and Bun started
# as `node` drops the first of them (oven-sh/bun#40482).
{ pkgs, sdk }:
import "${sdk}/lib/toolchain.nix" {
  inherit pkgs;
  root = ../.;
  realNode = true;
}
