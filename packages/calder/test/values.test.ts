import { describe, expect, it } from "@effect/vitest";
import { Calder } from "@calder-ci/core";
import * as Schema from "effect/Schema";
import * as Values from "#/Values.ts";

class Live extends Calder.Result<Live>("@test/values")("Live", {
  revision: Schema.String,
  hosts: Schema.Array(Schema.String),
}) {}

class Busy extends Calder.Failure<Busy>("@test/values")("Busy", { target: Schema.String }) {}

describe("Values", () => {
  it("round-trips Calder results and failures through JSON", () => {
    const live = Live.make({ revision: "abc", hosts: ["host-a"] });
    const json = JSON.parse(JSON.stringify(Values.encode({ live, n: 1, path: "/nix/store/x" })));
    expect(json.live.$calder).toBe("@test/values/Live");
    const back = Values.decode(json) as { live: Live; n: number };
    expect(back.live._tag).toBe("Live");
    expect(back.live.hosts).toEqual(["host-a"]);
    expect(back.n).toBe(1);
    expect(Values.decode(Values.encode(Busy.make({ target: "host-b" })))).toMatchObject({
      _tag: "Busy",
      target: "host-b",
    });
  });
  it("describes values for statuses", () => {
    expect(
      Values.describe(
        Values.encode(
          Live.make({ revision: "0123456789abcdef0123456789abcdef01234567", hosts: [] }),
        ),
      ),
    ).toBe("Live (revision: 0123456789ab, hosts: [])");
    expect(Values.describe("/nix/store/abc-release")).toBe("/nix/store/abc-release");
  });
});
