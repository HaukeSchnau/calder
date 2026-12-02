# Calder's alert rules as vmalert rule groups (`lib.alerts`): `logs` for VictoriaLogs (type vlogs), what
# runs don't show, such as a failed publish to the binary cache, which Calder treats as a warning; and
# `metrics` for the gauges the controller exports. Add rules of your own to a group's `rules`.
{
  # A regex of step names whose failures are expected, such as a rollback drill's, which fails when
  # the drill works.
  ignoreSteps ? null,
}:
{
  logs = {
    name = "calder-logs";
    type = "vlogs";
    interval = "1m";
    rules = [
      # A worker that dies leaves its step "died": CalderStepFailing reports that on a default branch,
      # this also on pull requests and other branches. Workers once reached their four-hour limit in
      # every run while the Nix daemon stalled, and nothing else alerted.
      {
        alert = "CalderWorkerDying";
        expr = ''_time:6h _stream:{service.name="calder"} _msg:~"^the (worker (exited|ran out of memory)|agent lost the worker)" | stats by ("calder.project", "calder.step") count() as deaths | filter deaths:>1 | rename "calder.project" as project, "calder.step" as step | format "<project>" as instance | fields instance, step, deaths'';
        for = "0s";
        labels.severity = "warning";
        annotations = {
          summary = "{{ $labels.instance }}'s {{ $labels.step }} worker died {{ $value }} times in 6 hours";
          description = "`calder logs <run> {{ $labels.step }}` shows how far it got. \"(timeout)\" means the worker reached its unit's RuntimeMaxSec; check the Nix daemon and the build slice's memory pressure on the host that ran it.";
        };
      }
      {
        alert = "CalderCachePublishFailing";
        expr = ''_time:30m _stream:{_SYSTEMD_UNIT="calder.service"} "to the binary cache failed" | stats by (_HOSTNAME) count() as failures | filter failures:>0 | format "<_HOSTNAME>" as instance | fields instance, failures'';
        for = "0s";
        labels.severity = "warning";
        annotations = {
          summary = "Calder on {{ $labels.instance }} cannot publish to the fleet cache";
          description = "{{ $value }} publishes failed in the last 30 minutes. `journalctl -u calder.service | grep 'binary cache failed'` on {{ $labels.instance }} shows why; the cache rejects paths that lack a trusted signature.";
        };
      }
      # Calder's footprint audit (nightly, or `calder audit <project>`) logs this line for each record whose
      # derivation a fresh evaluation contradicted. Plans that took it may have built or deployed the
      # wrong derivation; the line lists their runs.
      {
        alert = "CalderFootprintRecordWrong";
        expr = ''_time:24h _stream:{_SYSTEMD_UNIT="calder.service"} "footprint record wrong:" | extract "footprint record wrong: <project> <attr> at <revision> " from _msg | stats by (project, attr) count() as records | format "<project>" as instance | fields instance, attr, records'';
        for = "0s";
        labels.severity = "critical";
        annotations = {
          summary = "Calder's audit found a wrong footprint record for {{ $labels.instance }}'s {{ $labels.attr }}";
          description = "`journalctl -u calder.service | grep 'footprint record wrong'` names the derivations and the runs whose plans took the record; check what those runs deployed. Calder dropped the record, so plans evaluate the attribute again.";
        };
      }
    ];
  };

  # Failing steps, from the gauge the controller exports: in how many trusted runs of a default branch
  # in a row a step failed, and 0 once it passed again (Health.ts). The labels name when and in which
  # run the streak started, so one streak is one alert, which notifies when it starts and when it ends.
  # A controller that stops exporting keeps the alert for an hour.
  metrics = {
    name = "calder";
    interval = "1m";
    rules = [
      {
        alert = "CalderStepFailing";
        expr = "last_over_time(calder_failing_runs${
          if ignoreSteps == null then "" else "{step!~\"${ignoreSteps}\"}"
        }[1h]) > 0";
        for = "0s";
        labels.severity = "critical";
        annotations = {
          summary = "{{ $labels.project }}'s {{ $labels.step }} failed in {{ $value }} runs in a row since {{ $labels.since }}";
          description = "`calder status {{ $labels.first_run }}` says why it failed first; `calder runs {{ $labels.project }}` lists the runs since.";
          # The streak's length, for a notification's text.
          runs = "{{ $value }}";
        };
      }
    ];
  };
}
