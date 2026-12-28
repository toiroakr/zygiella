import { join, resolve } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readsInFlight } from "../src/reads.ts";
import { resolveOptions } from "../src/options.ts";
import { trackMoves } from "../src/moves.ts";
import { seedEntries, toSnapshot } from "../src/snapshot.ts";
import type { Entry, SnapshotEntry } from "../src/types.ts";

const flush = () => new Promise<void>((done) => setImmediate(done));

describe("watcher queue and boundary properties", () => {
  it("waits for every read regardless of directory collisions and completion order", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.integer({ min: 0, max: 12 }), { minLength: 1 }),
        async (order) => {
          const reads = readsInFlight();
          const finish = new Map<number, () => void>();
          for (const index of [...order].sort((a, b) => a - b)) {
            const promise = new Promise<void>((done) => finish.set(index, done));
            reads.track(`directory-${index % 3}`, promise);
          }
          let completed = false;
          const all = reads.all()!;
          void all.then(() => {
            completed = true;
          });
          expect(reads.all()).toBe(all);
          for (const [index, value] of order.entries()) {
            finish.get(value)!();
            await flush();
            expect(completed).toBe(index === order.length - 1);
          }
          await all;
          expect(reads.all()).toBeUndefined();
        },
      ),
      { numRuns: 100, examples: [[[3, 0]], [[6, 3, 0]], [[1, 0, 2]], [[2, 1, 0]]] },
    );
  });

  it("keeps an existing wait independent of reads added afterwards", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.string(), { minLength: 1, maxLength: 10 }), async (names) => {
        const reads = readsInFlight();
        const finish: Array<() => void> = [];
        for (const name of names) reads.track(name, new Promise<void>((done) => finish.push(done)));
        const first = reads.all()!;
        let laterDone!: () => void;
        reads.track(
          "later",
          new Promise<void>((done) => {
            laterDone = done;
          }),
        );
        const later = reads.all()!;
        expect(later).not.toBe(first);
        let settled = false;
        void later.then(() => {
          settled = true;
        });
        finish.forEach((done) => done());
        await first;
        await flush();
        expect(settled).toBe(false);
        laterDone();
        await later;
        expect(reads.all()).toBeUndefined();
      }),
      { numRuns: 100 },
    );
  });

  it("accepts timer-safe intervals and rejects non-finite and out-of-range values", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), (interval) => {
        expect(resolveOptions({ rescanInterval: interval }).rescanInterval).toBe(interval);
      }),
      { numRuns: 300, examples: [[0], [2 ** 31 - 1]] },
    );
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -100000, max: -1 }),
          fc.integer({ min: 2 ** 31, max: Number.MAX_SAFE_INTEGER }),
          fc.constantFrom(NaN, Infinity, -Infinity),
        ),
        (interval) => {
          expect(() => resolveOptions({ rescanInterval: interval })).toThrow(RangeError);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("does not pair files whose identity or observed contents differ", () => {
    const metadata = fc.record({
      ino: fc.integer({ min: 1, max: 10000 }),
      dev: fc.nat(1000),
      size: fc.nat(10000),
      mtimeMs: fc.nat(10000),
    });
    fc.assert(
      fc.property(metadata, fc.constantFrom("ino", "dev", "size", "mtimeMs"), (data, key) => {
        const before: Entry = { dir: false, ...data };
        const after = { ...before, [key]: data[key] + 1 };
        const moves = trackMoves(() => 0);
        expect(moves.removed("before", before)).toBeUndefined();
        expect(moves.added("after", after)).toBeUndefined();
      }),
      { numRuns: 300 },
    );
  });

  it("prunes ignored branches and descendants of missing or non-directory parents", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 0, max: 11 }),
        fc.boolean(),
        (count, selected, remove) => {
          const root = resolve("property-root");
          const blocked = selected % count;
          const entries: SnapshotEntry[] = [{ path: root, dir: true, ino: 1, size: 0, mtimeMs: 0 }];
          for (let index = 0; index < count; index++) {
            if (index !== blocked || !remove)
              entries.push({
                path: join(root, `d${index}`),
                dir: index !== blocked,
                ino: index + 2,
                size: 0,
                mtimeMs: 0,
              });
            entries.push({
              path: join(root, `d${index}`, "file"),
              dir: false,
              ino: index + 20,
              size: 1,
              mtimeMs: 0,
            });
          }
          const ignored = join(root, `d${(blocked + 1) % count}`);
          const result = seedEntries(
            toSnapshot(entries),
            [root],
            Infinity,
            (path) => path === ignored,
          );
          expect(result.some((entry) => entry.path === join(root, `d${blocked}`, "file"))).toBe(
            false,
          );
          const expected = entries.filter(
            (entry) =>
              entry.path !== ignored &&
              entry.path !== join(ignored, "file") &&
              entry.path !== join(root, `d${blocked}`, "file"),
          );
          expect(result.map((entry) => entry.path).sort()).toEqual(
            expected.map((entry) => entry.path).sort(),
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});
