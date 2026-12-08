import { describe, test, expect } from "bun:test";
import { buildEmbeddingMatrix, topKCosine } from "../data/vector/embedding-matrix.js";

function blob(values: number[]): Uint8Array {
  return new Uint8Array(new Float32Array(values).buffer);
}

// The ranking the store used before the packed matrix: score every row with a
// plain cosine over Float32-rounded values, stable-sort, take the first k.
function naiveTopK(rows: { id: string; v: number[] }[], q: number[], k: number) {
  const cos = (a: number[], b: number[]) => {
    let d = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    const den = Math.sqrt(na) * Math.sqrt(nb);
    return den === 0 ? 0 : d / den;
  };
  return rows
    .map(r => ({ id: r.id, score: cos(q, Array.from(new Float32Array(r.v))) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  };
}

describe("topKCosine", () => {
  test("matches the previous full-sort ranking on random data", () => {
    const rand = rng(42);
    const dim = 64;
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: `d${i}`,
      v: Array.from({ length: dim }, rand),
    }));
    const matrix = buildEmbeddingMatrix(rows.map(r => ({ id: r.id, embedding: blob(r.v) })));

    for (const k of [1, 10, 50, 500, 1000]) {
      const q = Array.from({ length: dim }, rand);
      const expected = naiveTopK(rows, q, k);
      const got = topKCosine(matrix, q, k).map(t => ({ id: matrix.ids[t.index], score: t.score }));
      expect(got.map(g => g.id)).toEqual(expected.map(e => e.id));
      got.forEach((g, i) => expect(g.score).toBeCloseTo(expected[i].score, 6));
    }
  });

  test("breaks ties by row order, like a stable sort", () => {
    const same = [1, 0, 0];
    const rows = ["a", "b", "c", "d"].map(id => ({ id, embedding: blob(same) }));
    rows.splice(1, 0, { id: "best", embedding: blob([2, 0, 0.0001]) });
    const matrix = buildEmbeddingMatrix(rows);
    const ids = topKCosine(matrix, [1, 0, 0], 3).map(t => matrix.ids[t.index]);
    expect(ids).toEqual(["a", "b", "c"]);
  });

  test("scores zero-norm vectors as 0 instead of NaN", () => {
    const matrix = buildEmbeddingMatrix([
      { id: "zero", embedding: blob([0, 0]) },
      { id: "x", embedding: blob([1, 0]) },
    ]);
    const top = topKCosine(matrix, [1, 0], 2);
    expect(top.map(t => [matrix.ids[t.index], t.score])).toEqual([["x", 1], ["zero", 0]]);
    expect(topKCosine(matrix, [0, 0], 2).every(t => t.score === 0)).toBe(true);
  });

  test("truncates a fractional k instead of overrunning the heap", () => {
    const matrix = buildEmbeddingMatrix([
      { id: "best", embedding: blob([1, 0]) },
      { id: "worse", embedding: blob([1, 1]) },
    ]);
    const top = topKCosine(matrix, [1, 0], 1.5);
    expect(top.map(t => matrix.ids[t.index])).toEqual(["best"]);
    expect(topKCosine(matrix, [1, 0], 0.5)).toEqual([]);
    expect(topKCosine(matrix, [1, 0], NaN)).toEqual([]);
  });

  test("returns nothing for a query of another dimension or k <= 0", () => {
    const matrix = buildEmbeddingMatrix([{ id: "x", embedding: blob([1, 0, 0]) }]);
    expect(topKCosine(matrix, [1, 0], 5)).toEqual([]);
    expect(topKCosine(matrix, [1, 0, 0], 0)).toEqual([]);
  });
});

describe("buildEmbeddingMatrix", () => {
  test("keeps the dominant dimension and skips the rest", () => {
    const matrix = buildEmbeddingMatrix([
      { id: "old", embedding: blob([1, 0]) },
      { id: "a", embedding: blob([1, 0, 0]) },
      { id: "b", embedding: blob([0, 1, 0]) },
      { id: "null", embedding: null },
    ]);
    expect(matrix.dim).toBe(3);
    expect(matrix.ids).toEqual(["a", "b"]);
    expect(matrix.skippedDimension).toBe(1);
    expect(matrix.skippedMissing).toBe(1);
  });

  test("treats empty blobs as missing, even when no row has a vector", () => {
    const matrix = buildEmbeddingMatrix([
      { id: "empty", embedding: new Uint8Array(0) },
      { id: "odd", embedding: new Uint8Array(3) },
    ]);
    expect(matrix.dim).toBe(0);
    expect(matrix.ids).toEqual([]);
    expect(matrix.norms.length).toBe(0);
    expect(matrix.skippedMissing).toBe(2);
    expect(matrix.skippedDimension).toBe(0);
    expect(topKCosine(matrix, [], 5)).toEqual([]);
  });

  test("reads blobs that are not 4-byte aligned", () => {
    const backing = new Uint8Array(13);
    backing.set(blob([3, 4, 0]), 1);
    const matrix = buildEmbeddingMatrix([{ id: "u", embedding: backing.subarray(1) }]);
    expect(Array.from(matrix.vectors)).toEqual([3, 4, 0]);
    expect(matrix.norms[0]).toBe(5);
  });
});
