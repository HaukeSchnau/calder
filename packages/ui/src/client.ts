import { UiRpcs } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRpc from "effect/reactivity/AtomRpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

export type Connection = "connecting" | "live" | "offline";

export const connectionAtom = Atom.make<Connection>("connecting").pipe(Atom.keepAlive);

/** Next to the page, which is at `/` on the private network and at `/app/` for the web. */
const url = new URL("rpc", location.href);

url.protocol = location.protocol === "https:" ? "wss:" : "ws:";

/**
 * Goes to sign-in when the session is over. Browsers don't say why a server refused a socket, so this asks for
 * the page, which the server then refuses too. Only in the tab someone looks at: a browser has one sign-in at a
 * time, and another tab's would replace it.
 */
const signInAgain = async () => {
  if (document.hidden) return;
  const { status } = await fetch(location.pathname, { cache: "no-store" });

  if (status === 401) location.reload();
};

/** The controller's UI RPCs over one WebSocket next to the page, reconnecting on its own. */
export class Calder extends AtomRpc.Service<Calder>()("Calder", {
  group: UiRpcs,
  protocol: (get) =>
    RpcClient.layerProtocolSocket({ retryTransientErrors: true }).pipe(
      Layer.provide([
        Socket.layerWebSocket(url.href).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
        RpcSerialization.layerJson,
        Layer.succeed(RpcClient.ConnectionHooks)({
          onConnect: Effect.sync(() => get.registry.set(connectionAtom, "live")),
          // After each attempt that failed, too. Reconnecting doesn't wait for the answer.
          onDisconnect: Effect.sync(() => {
            get.registry.set(connectionAtom, "offline");
            signInAgain().catch(() => {});
          }),
        }),
      ]),
    ),
}) {}
