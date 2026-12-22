import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import * as Layer from "effect/Layer";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { pages } from "#/controller/Http.ts";

let root: string;

/** Writes a file as the Nix store holds it, dated 1970. */
const store = (path: string, text: string) => {
  writeFileSync(join(root, path), text);
  utimesSync(join(root, path), 1, 1);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "calder-pages-"));
  mkdirSync(join(root, "assets"));
  store("index.html", "build 1");
  store("assets/index-1.js", "script");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe.each([
  ["at the private listener's root", "/", ""],
  ["under the web's prefix", "/app", "/app"],
] as const)("the UI's files %s", (_, prefix, base) => {
  const open = () => {
    const { handler, dispose } = HttpRouter.toWebHandler(
      pages(root, prefix).pipe(
        Layer.provide(HttpPlatform.layer),
        Layer.provide([BunFileSystem.layer, BunPath.layer]),
      ),
      { disableLogger: true },
    );

    return {
      dispose,
      get: (path: string, headers: Readonly<Record<string, string>> = {}) =>
        handler(new Request(`http://calder.test${base}${path}`, { headers })),
    };
  };

  it("sends the page anew each time, also to a browser that has one of the same size and date", async () => {
    const { get, dispose } = open();
    const first = await get("/");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.text()).toBe("build 1");

    store("index.html", "build 2");

    const second = await get("/", {
      "if-none-match": first.headers.get("etag") ?? "",
      "if-modified-since": first.headers.get("last-modified") ?? "",
    });

    expect(second.status).toBe(200);
    expect(await second.text()).toBe("build 2");
    await dispose();
  });

  it("lets browsers keep the assets", async () => {
    const { get, dispose } = open();
    const asset = await get("/assets/index-1.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toBeNull();

    const again = await get("/assets/index-1.js", {
      "if-none-match": asset.headers.get("etag") ?? "",
    });

    expect(again.status).toBe(304);
    await dispose();
  });
});
