/**
 * Packed in-memory embedding matrix + exact top-k cosine search.
 *
 * The SQLite vector store has no ANN index, so every query is a full scan.
 * Scanning used to convert each row with Array.from() and sort all scores,
 * which made a 20k x 768 scan cost ~400ms. Packing the vectors into one
 * Float32Array, precomputing norms and keeping only the best k in a heap keeps
 * the same exact ranking at a fraction of the cost.
 */

export interface EmbeddingRow {
  id: string;
  embedding: Uint8Array | null;
}

export interface EmbeddingMatrix {
  ids: string[];
  dim: number;
  vectors: Float32Array;
  norms: Float64Array;
  /** Rows with no usable embedding: NULL, empty, or not whole float32s. */
  skippedMissing: number;
  /** Rows whose dimension differs from the dominant one. */
  skippedDimension: number;
}

function usableDim(embedding: Uint8Array | null): number {
  if (!embedding || embedding.byteLength === 0 || embedding.byteLength % 4 !== 0) return 0;
  return embedding.byteLength / 4;
}

export interface ScoredIndex {
  index: number;
  score: number;
}

/**
 * Pack rows into a matrix. Rows whose dimension differs from `forcedDim`, or
 * by default from the most common one (e.g. leftovers from a previous
 * embedding model), are skipped: comparing vectors of different sizes yields
 * meaningless scores.
 */
export function buildEmbeddingMatrix(rows: EmbeddingRow[], forcedDim?: number): EmbeddingMatrix {
  const dimCounts = new Map<number, number>();
  let missing = 0;
  for (const row of rows) {
    const d = usableDim(row.embedding);
    if (d === 0) missing++;
    else dimCounts.set(d, (dimCounts.get(d) ?? 0) + 1);
  }

  let dim = 0;
  let best = 0;
  if (forcedDim !== undefined) {
    dim = forcedDim;
    best = dimCounts.get(forcedDim) ?? 0;
  } else {
    for (const [d, count] of dimCounts) {
      if (count > best) {
        best = count;
        dim = d;
      }
    }
  }

  const vectors = new Float32Array(best * dim);
  // Copy bytes rather than viewing the blob as Float32Array: a blob's
  // byteOffset is not guaranteed to be 4-byte aligned.
  const bytes = new Uint8Array(vectors.buffer);
  const norms = new Float64Array(best);
  const ids: string[] = new Array(best);

  let n = 0;
  for (const row of rows) {
    if (dim === 0 || usableDim(row.embedding) !== dim) continue;
    bytes.set(row.embedding!, n * dim * 4);
    const base = n * dim;
    let sq = 0;
    for (let j = 0; j < dim; j++) {
      const v = vectors[base + j];
      sq += v * v;
    }
    norms[n] = Math.sqrt(sq);
    ids[n] = row.id;
    n++;
  }

  return {
    ids,
    dim,
    vectors,
    norms,
    skippedMissing: missing,
    skippedDimension: rows.length - missing - best,
  };
}

/**
 * Exact top-k by cosine similarity, highest first. Returns [] when the query
 * dimension does not match the matrix. Zero-norm vectors score 0.
 */
export function topKCosine(
  matrix: EmbeddingMatrix,
  query: ArrayLike<number>,
  k: number,
): ScoredIndex[] {
  const { dim, vectors, norms } = matrix;
  const n = norms.length;
  // A fractional k would size the heap below the number of insertions it allows.
  const kInt = Math.floor(k);
  if (!(kInt > 0) || n === 0 || query.length !== dim) return [];

  const q = Float64Array.from(query as ArrayLike<number>);
  let qsq = 0;
  for (let j = 0; j < dim; j++) qsq += q[j] * q[j];
  const qNorm = Math.sqrt(qsq);

  const size = Math.min(kInt, n);
  // Min-heap of the best `size` so far; heap[0] is the weakest. "Weaker" means
  // lower score, or equal score and later row, so ties resolve exactly like the
  // previous stable sort of every score (earlier row wins).
  const heapIdx = new Int32Array(size);
  const heapScore = new Float64Array(size);
  const weaker = (s1: number, i1: number, s2: number, i2: number) =>
    s1 < s2 || (s1 === s2 && i1 > i2);
  let filled = 0;

  for (let i = 0; i < n; i++) {
    const base = i * dim;
    let dot = 0;
    for (let j = 0; j < dim; j++) dot += q[j] * vectors[base + j];
    const denom = qNorm * norms[i];
    const score = denom === 0 ? 0 : dot / denom;

    if (filled < size) {
      let c = filled++;
      while (c > 0) {
        const p = (c - 1) >> 1;
        if (!weaker(score, i, heapScore[p], heapIdx[p])) break;
        heapScore[c] = heapScore[p];
        heapIdx[c] = heapIdx[p];
        c = p;
      }
      heapScore[c] = score;
      heapIdx[c] = i;
    } else if (weaker(heapScore[0], heapIdx[0], score, i)) {
      let c = 0;
      for (;;) {
        const l = 2 * c + 1;
        if (l >= size) break;
        const r = l + 1;
        const m = r < size && weaker(heapScore[r], heapIdx[r], heapScore[l], heapIdx[l]) ? r : l;
        if (!weaker(heapScore[m], heapIdx[m], score, i)) break;
        heapScore[c] = heapScore[m];
        heapIdx[c] = heapIdx[m];
        c = m;
      }
      heapScore[c] = score;
      heapIdx[c] = i;
    }
  }

  const out: ScoredIndex[] = new Array(filled);
  for (let i = 0; i < filled; i++) out[i] = { index: heapIdx[i], score: heapScore[i] };
  out.sort((a, b) => b.score - a.score || a.index - b.index);
  return out;
}
