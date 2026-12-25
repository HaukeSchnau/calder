/**
 * The options of `T`, or of every member of a union: its keys but those that can only be left out or
 * `undefined`, which a type declares to forbid an option.
 */
type Keys<T> = T extends unknown
  ? { [K in keyof T]-?: [Exclude<T[K], undefined>] extends [never] ? never : K }[keyof T]
  : never;

/**
 * A check that an options object has only the options in `known`, for a function `.calder/ci.ts` calls.
 * The controller plans a pipeline with the Calder it runs, which can be older than the one the pipeline
 * was written against: without the check, an option that Calder doesn't know yet, or a misspelled one,
 * would change nothing and fail nowhere. `known` lists every option of `T`, so the compiler keeps the
 * list complete. An unknown option whose value is `undefined` passes, since it asks for nothing.
 * `dropped` says, for an option Calder no longer has, what to do about a branch that still names it.
 */
export const strict =
  <T extends object>(
    fn: string,
    known: { readonly [K in Keys<T>]: true },
    dropped: { readonly [option: string]: string } = {},
  ) =>
  (options: object, name?: string): void => {
    const unknown = Object.keys(options).filter(
      (key) =>
        !Object.hasOwn(known, key) && (options as Record<string, unknown>)[key] !== undefined,
    );

    if (unknown.length === 0) return;
    const call = name === undefined ? fn : `${fn}(${JSON.stringify(name)})`;
    const gone = unknown.find((key) => Object.hasOwn(dropped, key));

    if (gone !== undefined)
      throw new Error(`${call}: Calder no longer takes ${JSON.stringify(gone)}. ${dropped[gone]}`);
    const names = unknown.map((key) => JSON.stringify(key)).join(", ");

    throw new Error(
      `${call}: this Calder doesn't know the option${unknown.length === 1 ? "" : "s"} ${names}, which may be newer than it or misspelled. It knows ${Object.keys(known).join(", ")}.`,
    );
  };
