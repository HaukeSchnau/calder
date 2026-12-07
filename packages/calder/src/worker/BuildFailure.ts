/**
 * Whether a failed `nix build` failed for an infrastructure reason: Nix couldn't reach or use a builder
 * or its store, and no derivation failed to build. Returns what went wrong, in one line, or null for a
 * real build failure. `lines` are the messages Nix itself printed, in order, without the builds' own logs.
 *
 * infra-887's m1 build failed when the SSH connection to the Mac builder dropped, and infra-909's mbp
 * build when srv-2's garbage collector had deleted its derivation: both would pass when tried again.
 */
export const infrastructure = (lines: ReadonlyArray<string>): string | null => {
  // A derivation that ran and failed, also when an unreachable builder shows up beside it.
  const built =
    /builder for '[^']*' failed|build of '[^']*' on '[^']*' failed|Reason: builder failed|hash mismatch in fixed-output derivation|timed out after \d+ seconds|cycle detected in build of|no output reference for|killed after writing more than/;

  // A connection to a Nix daemon that drops in the middle of a build, such as srv-2's to the Mac builder:
  // Nix says the daemon disconnected, and the build hook, which exits 1 after that, makes the goal report
  // "builder failed with exit code 1". That bare report says nothing about the derivation then; a remote
  // build that really failed also says "build of '…' on '…' failed", which always counts.
  // calder-672 and infra-1048 failed so when srv-2's SSH connection to the Mac builder was killed.
  const disconnected = lines.some((line) =>
    line.startsWith("error: Nix daemon disconnected unexpectedly"),
  );

  const builderFailed =
    /^error: Cannot build '[^']*'\.\s+Reason: builder failed with exit code \d+/;

  if (lines.some((line) => built.test(line) && !(disconnected && builderFailed.test(line))))
    return null;

  const causes: ReadonlyArray<(line: string) => string | null> = [
    (line) => {
      const m = /failed to start SSH connection to '([^']+)'/.exec(line);

      return m === null
        ? null
        : `the builder ${m[1]} could not be reached: failed to start SSH connection`;
    },
    (line) => {
      const m = /ssh: connect to host (\S+) port \d+: (.+)/.exec(line);

      return m === null ? null : `the builder ${m[1]} could not be reached: ${m[2]!.trim()}`;
    },
    (line) => {
      const m = /cannot build on '([^']+)': (?:error: )?(.+)/.exec(line);

      return m === null ? null : `the builder ${host(m[1]!)} could not be used: ${m[2]!.trim()}`;
    },
    (line) => {
      const m = /failed to obtain derivation of '([^']+)'/.exec(line);

      return m === null ? null : `the store lost ${m[1]}`;
    },
    (line) =>
      /don't know how to build these paths/.test(line) ? "the store lost the derivation" : null,
    (line) =>
      /cannot open connection to remote store|kex_exchange_identification|Connection reset by peer|Connection closed by|Broken pipe|unexpected end-of-file/.test(
        line,
      )
        ? `Nix lost its connection to a builder or store: ${line.replace(/^error:\s*/, "").trim()}`
        : null,
    (line) =>
      /Failed to find a machine for remote build/.test(line)
        ? "no remote builder could take the build"
        : null,
    // A host whose Nix and builders lack a system feature a derivation needs, such as an agent's for a NixOS
    // test that needs kvm, or a system one of its dependencies has.
    (line) => {
      const m = /missing system features[\s\S]*?Required features: \{([^}]*)\}/.exec(line);

      return m === null ? null : `no builder here has the system features ${m[1]!.trim()}`;
    },
    (line) => {
      const m = /platform mismatch[\s\S]*?Required system: '(?:\x1b\[[0-9;]*m)?([^'\x1b]+)/.exec(
        line,
      );

      return m === null ? null : `no builder here builds for ${m[1]}`;
    },
    (line) =>
      line.startsWith("error: Nix daemon disconnected unexpectedly")
        ? "Nix lost its connection to a Nix daemon, its own or a builder's, in the middle of the build"
        : null,
  ];

  // The first kind of cause, in that order, that any line shows: an address says more than a lost connection.
  for (const cause of causes) {
    for (const line of lines) {
      const found = cause(line);

      if (found !== null) return found;
    }
  }

  return null;
};

/**
 * The first derivation that Nix says failed to build itself, rather than because a dependency failed,
 * or null when it names none. `lines` are as `infrastructure` takes them.
 */
export const failedDerivation = (lines: ReadonlyArray<string>): string | null => {
  const own = [
    // Any reason but a dependency that failed, such as a builder that failed or a log over its limit.
    /Cannot build '([^']+\.drv)'\.\s+Reason: (?!\d+ dependenc)/,
    /build of '([^']+\.drv)' on '[^']*' failed/,
    // Older Nix and Lix word it so.
    /builder for '([^']+\.drv)' failed/,
    /hash mismatch in fixed-output derivation '([^']+\.drv)'/,
    /building derivation '([^']+\.drv)' killed after writing more than/,
  ];

  for (const line of lines) {
    for (const pattern of own) {
      const m = pattern.exec(line);

      if (m !== null) return m[1]!;
    }
  }

  return null;
};

/** The host of a builder's store URI, such as `100.83.228.36` of `ssh-ng://hauke@100.83.228.36?remote-program=...`. */
const host = (uri: string) => /^[a-z-]+:\/\/(?:[^@/]*@)?([^:/?]+)/.exec(uri)?.[1] ?? uri;
