import { join, relative, resolve, sep } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { matcher, within } from "../src/match.ts";
import { trackMoves } from "../src/moves.ts";
import { seedEntries, toSnapshot } from "../src/snapshot.ts";
import type { Entry, SnapshotEntry } from "../src/types.ts";

const segment = fc
  .array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789"), {
    minLength: 1,
    maxLength: 12,
  })
  .map((chars) => chars.join(""));
const path = fc.array(segment, { minLength: 1, maxLength: 5 }).map((parts) => resolve(...parts));

describe("watcher state properties", () => {
  it("agrees with path.relative about normalized path containment", () => {
    fc.assert(
      fc.property(path, path, (root, target) => {
        const rest = relative(root, target);
        const expected = rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`));
        expect(within(root, target)).toBe(expected);
        expect(within(root, join(root, "child"))).toBe(true);
        expect(within(root, `${root}other`)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it("restarts stateful ignored regexes for every path", () => {
    fc.assert(
      fc.property(fc.array(segment, { maxLength: 30 }), segment, (parts, ignored) => {
        const expression = new RegExp(ignored, "g");
        const match = matcher(expression);
        const paths = [...parts, ignored, ignored, ...parts].map((part) => resolve(part));
        for (const target of paths) {
          expect(match.byPath(target)).toBe(new RegExp(ignored).test(target.split(sep).join("/")));
        }
      }),
      { numRuns: 300 },
    );
  });

  it("seeds only reachable snapshot entries within the configured depth", () => {
    fc.assert(
      fc.property(
        fc.array(segment, { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 0, max: 8 }),
        (parts, depth) => {
          const root = resolve("property-root");
          const entries: SnapshotEntry[] = [
            root,
            ...parts.map((_, index) => join(root, ...parts.slice(0, index + 1))),
          ].map((path) => ({ path, dir: true, mtimeMs: 1, size: 0, ino: 1 }));
          const snapshot = toSnapshot([...entries].reverse());
          const before = structuredClone(snapshot);
          const result = seedEntries(snapshot, [root], depth, () => false);
          expect(result).toEqual(entries.slice(0, depth + 2));
          expect(snapshot).toEqual(before);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("pairs moves in either event order exactly once within the matching window", () => {
    fc.assert(
      fc.property(
        fc.record({
          ino: fc.integer({ min: 1, max: 1000000 }),
          dev: fc.integer({ min: 0, max: 100 }),
          size: fc.nat(),
          mtimeMs: fc.nat(),
        }),
        fc.integer({ min: 0, max: 1500 }),
        fc.boolean(),
        (metadata, delay, additionFirst) => {
          let now = 0;
          const moves = trackMoves(() => now);
          const entry: Entry = { dir: false, ...metadata };
          const first = additionFirst ? moves.added : moves.removed;
          const second = additionFirst ? moves.removed : moves.added;
          expect(first("old", entry)).toBeUndefined();
          now = delay;
          expect(second("new", entry)).toBe(delay <= 1000 ? "old" : undefined);
          expect(second("third", entry)).toBeUndefined();
        },
      ),
      { numRuns: 300 },
    );
  });
});
