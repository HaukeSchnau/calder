import { BunCrypto, BunServices } from "@effect/platform-bun";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Agents from "./Agents.ts";
import * as Cache from "./Cache.ts";
import * as Catchup from "./Catchup.ts";
import * as Closes from "./Closes.ts";
import * as Comments from "./Comments.ts";
import * as Config from "./Config.ts";
import * as Db from "./Db.ts";
import * as Delivery from "./Delivery.ts";
import * as Egress from "./Egress.ts";
import * as Fleet from "./Fleet.ts";
import * as Forges from "./Forges.ts";
import * as Gitea from "./Gitea.ts";
import * as Health from "./Health.ts";
import * as Hosts from "./Hosts.ts";
import * as Http from "./Http.ts";
import * as Intake from "./Intake.ts";
import * as Jobs from "./Jobs.ts";
import * as Leases from "./Leases.ts";
import * as Live from "./Live.ts";
import * as Merges from "./Merges.ts";
import * as Mirror from "./Mirror.ts";
import * as Projects from "./Projects.ts";
import * as Runs from "./Runs.ts";
import * as Scheduler from "./Scheduler.ts";
import * as Statuses from "./Statuses.ts";
import { named, reportWhileStopping } from "./Stopping.ts";
import * as Spindle from "./tangled/Spindle.ts";
import * as Telemetry from "./Telemetry.ts";
import * as Visibility from "./Visibility.ts";
import * as Waits from "./Waits.ts";
import * as Web from "./Web.ts";
import * as WorkerServer from "./WorkerServer.ts";
import * as Workflow from "./Workflow.ts";

/** The controller: every service, the run driver, the worker socket, the HTTP server and the UI for the web. */
export const layer = (configPath: string) => {
  const platform = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer, BunCrypto.layer);
  const config = Config.fromFile(configPath);

  const visibility = Visibility.logger.pipe(
    Layer.provideMerge(Visibility.layer),
    Layer.provideMerge(config),
  );

  const db = named("Db", Db.layer);

  const jobs = named("Jobs", Jobs.layer).pipe(
    Layer.provideMerge(named("Agents", Agents.layer)),
    Layer.provide(db),
  );

  const base = Layer.mergeAll(
    db,
    named("Telemetry", Telemetry.layer),
    named("Gitea", Gitea.layer),
    named("Live", Live.layer),
    jobs,
  ).pipe(Layer.provideMerge(visibility), Layer.provideMerge(platform));

  const hosting = named("Hosting", Forges.hosting).pipe(Layer.provideMerge(base));
  const projects = named("Projects", Projects.layer).pipe(Layer.provideMerge(hosting));
  const mirror = named("Mirror", Mirror.layer).pipe(Layer.provideMerge(projects));

  // On Tangled Calder makes the merge itself, in the mirror.
  const pulls = named("Pulls", Forges.pulls).pipe(
    Layer.provideMerge(named("Statuses", Statuses.layer)),
    Layer.provideMerge(mirror),
  );

  const fleet = Layer.mergeAll(
    named("Cache", Cache.layer),
    named("Comments", Comments.layer),
    named("Fleet", Fleet.layer),
    named("Leases", Leases.layer),
  ).pipe(Layer.provideMerge(pulls));

  const hosts = named("Hosts", Hosts.layer).pipe(Layer.provideMerge(fleet));
  const core = named("Runs", Runs.layerCore).pipe(Layer.provideMerge(hosts));
  const runs = named("Workflow", Workflow.layer).pipe(Layer.provideMerge(core));
  const closing = named("Closes", Closes.layer).pipe(Layer.provideMerge(runs));
  const intake = named("Intake", Intake.layer).pipe(Layer.provideMerge(closing));
  const merging = named("Merges", Merges.layer).pipe(Layer.provideMerge(intake));
  const delivery = named("Delivery", Delivery.layer).pipe(Layer.provideMerge(merging));

  return Layer.mergeAll(
    reportWhileStopping,
    named("WorkerServer", WorkerServer.layer),
    named("Egress", Egress.layer),
    named("Scheduler", Scheduler.layer),
    named("Catchup", Catchup.layer),
    named("Spindle", Spindle.layer),
    named("Http", Http.layer),
    named("Web", Web.layer),
    named("Health", Health.layer),
    named("Waits", Waits.layer),
  ).pipe(Layer.provide(delivery));
};
