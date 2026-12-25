import { Operator, Refused } from "@calder-ci/api";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as Build from "./Build.ts";

/** The header that names the build of the CLI that calls (Build.ts `id`). */
export const buildHeader = "calder-build";

/** Where the CLI finds the operator token. `CALDER_TOKEN_FILE` is a job's own token. */
export const tokenFile = () =>
  process.env.CALDER_OPERATOR_TOKEN_FILE ?? join(homedir(), ".config", "calder", "token");

/** The token in `file`, or why there is none, for people. */
export const readToken = (
  file: string,
): { readonly token: string } | { readonly missing: string } => {
  try {
    const token = readFileSync(file, "utf8").trim();

    return token === "" ? { missing: `${file} is empty` } : { token };
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;

    return {
      missing: code === "ENOENT" ? `${file} doesn't exist` : `${file} can't be read (${code})`,
    };
  }
};

/** The CLI's side of `Operator`: sends the token, read anew for each of these calls, and the CLI's build. */
export const layer = RpcMiddleware.layerClient(Operator, ({ request, next }) =>
  Effect.suspend(() => {
    const read = readToken(tokenFile());

    return next({
      ...request,
      headers: Headers.setAll(request.headers, {
        [buildHeader]: Build.id,
        ...("token" in read ? { authorization: `Bearer ${read.token}` } : {}),
      }),
    });
  }),
);

/** What an error says to people: of a call refused for its token also which file the CLI read, and what to do. */
export const explain = (e: Error) => {
  if (!(e instanceof Refused) || e.token === undefined) return e.message;
  const file = tokenFile();
  const read = readToken(file);

  return `${e.message}: ${"token" in read ? `${file} holds another one` : read.missing}. The host's configuration writes that file, so deploy the host again, or name another file in $CALDER_OPERATOR_TOKEN_FILE`;
};
