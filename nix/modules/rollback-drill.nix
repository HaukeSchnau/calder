# A rollback drill for Calder's Deploy.host: added to a host's own system, it gives the system a unit
# that fails. A deploy of that system whose probes name the unit has to go back to the system the
# host ran.
{ pkgs, ... }:
{
  systemd.services.calder-rollback-drill = {
    description = "Fails, so that Calder's rollback drill goes back";
    wantedBy = [ "multi-user.target" ];
    serviceConfig = {
      Type = "oneshot";
      ExecStart = "${pkgs.coreutils}/bin/false";
    };
  };
}
