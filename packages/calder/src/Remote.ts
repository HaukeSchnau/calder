import { BunSocket } from "@effect/platform-bun";
import { UiRpcs } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Cli from "./Cli.ts";
import * as Operator from "./Operator.ts";

/** A client of a controller's UI RPC, for `calder trigger` and friends. */
export const client = RpcClient.make(UiRpcs);

export const layer = (url: string) => {
  let opened = 0;

  return Layer.mergeAll(
    Operator.layer,
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        BunSocket.layerWebSocket(url.replace(/^http/, "ws").replace(/\/$/, "") + "/rpc"),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(
        Layer.succeed(RpcClient.ConnectionHooks)({
          onConnect: Effect.sync(() => {
            opened++;
          }),
          onDisconnect: Effect.void,
        }),
      ),
    ),
    Layer.succeed(Cli.Connections)({ opened: () => opened }),
  );
};
