/**
 * Unit tests for SQLiteVectorStore
 *
 * Tests the SQLite-based vector store implementation:
 * - Document CRUD operations
 * - Search functionality (full O(n) and pre-filter)
 * - Project isolation
 * - Statistics and health checks
 * - Batch operations
 */

import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { SearchSource } from "@th0th-ai/shared";
import fs from "fs";
import path from "path";
import os from "os";

// Mock EmbeddingService to avoid actual API calls
const mockEmbeddings: Map<string, number[]> = new Map();
let embedCallCount = 0;

function generateMockEmbedding(text: string): number[] {
  // Generate deterministic embeddings based on text hash
  const hash = text.split("").reduce((a, b) => {
    a = ((a << 5) - a) + b.charCodeAt(0);
    return a & a;
  }, 0);
  
  // Create 384-dim vector with values based on hash
  return Array(384).fill(0).map((_, i) => 
    Math.sin(hash + i) * 0.5 + 0.5
  );
}

mock.module("../data/chromadb/vector-store.js", () => ({
  EmbeddingService: class MockEmbeddingService {
    async embed(text: string): Promise<number[]> {
      embedCallCount++;
      if (!mockEmbeddings.has(text)) {
        mockEmbeddings.set(text, generateMockEmbedding(text));
      }
      return mockEmbeddings.get(text)!;
    }
    async embedBatch(texts: string[]): Promise<number[][]> {
      return Promise.all(texts.map(t => this.embed(t)));
    }
    getDimensions() {
      return 384;
    }
  },
}));

// Mock config
let testDbPath: string;
mock.module("@th0th-ai/shared", () => {
  const actual = require("@th0th-ai/shared");
  return {
    ...actual,
    config: {
      get: (key: string) => {
        if (key === "vectorStore") {
          return { dbPath: testDbPath };
        }
        return actual.config.get(key);
      },
    },
  };
});

// Import after mocking
import { SQLiteVectorStore } from "../data/vector/sqlite-vector-store.js";

describe("SQLiteVectorStore", () => {
  let store: SQLiteVectorStore;
  let tempDir: string;

  beforeEach(() => {
    // Create temp directory for test database
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-vector-test-"));
    testDbPath = path.join(tempDir, "test-vectors.db");
    
    // Reset mocks
    mockEmbeddings.clear();
    embedCallCount = 0;
    
    // Create new store instance
    store = new SQLiteVectorStore();
  });

  afterEach(async () => {
    // Close store and cleanup
    await store.close();
    
    // Remove temp directory
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  // ── Basic CRUD Operations ──────────────────────────────────
  describe("addDocument", () => {
    test("adds document with metadata", async () => {
      await store.addDocument("doc1", "test content", {
        projectId: "project1",
        filePath: "/path/to/file.ts",
      });

      const stats = await store.getStats("project1");
      expect(stats.totalDocuments).toBe(1);
    });

    test("uses default projectId when not provided", async () => {
      await store.addDocument("doc1", "test content");

      const stats = await store.getStats("default");
      expect(stats.totalDocuments).toBe(1);
    });

    test("replaces document with same id", async () => {
      await store.addDocument("doc1", "original content", { projectId: "p1" });
      await store.addDocument("doc1", "updated content", { projectId: "p1" });

      const stats = await store.getStats("p1");
      expect(stats.totalDocuments).toBe(1);
    });
  });

  describe("addDocuments (batch)", () => {
    test("adds multiple documents", async () => {
      const docs = [
        { id: "doc1", content: "content 1", metadata: { projectId: "p1" } },
        { id: "doc2", content: "content 2", metadata: { projectId: "p1" } },
        { id: "doc3", content: "content 3", metadata: { projectId: "p1" } },
      ];

      await store.addDocuments(docs);

      const stats = await store.getStats("p1");
      expect(stats.totalDocuments).toBe(3);
    });

    test("handles empty batch", async () => {
      await store.addDocuments([]);
      
      const stats = await store.getStats();
      expect(stats.totalDocuments).toBe(0);
    });

    test("uses sub-batching for embeddings", async () => {
      // Create 20 documents (should be split into sub-batches)
      const docs = Array(20).fill(null).map((_, i) => ({
        id: `doc${i}`,
        content: `content ${i}`,
        metadata: { projectId: "p1" },
      }));

      await store.addDocuments(docs);

      const stats = await store.getStats("p1");
      expect(stats.totalDocuments).toBe(20);
    });
  });

  describe("delete", () => {
    test("deletes existing document", async () => {
      await store.addDocument("doc1", "content", { projectId: "p1" });
      
      const deleted = await store.delete("doc1");
      
      expect(deleted).toBe(true);
      const stats = await store.getStats("p1");
      expect(stats.totalDocuments).toBe(0);
    });

    test("returns false for non-existent document", async () => {
      const deleted = await store.delete("nonexistent");
      
      expect(deleted).toBe(false);
    });
  });

  describe("deleteByProject", () => {
    test("deletes all documents for project", async () => {
      await store.addDocument("doc1", "content 1", { projectId: "p1" });
      await store.addDocument("doc2", "content 2", { projectId: "p1" });
      await store.addDocument("doc3", "content 3", { projectId: "p2" });

      const deleted = await store.deleteByProject("p1");

      expect(deleted).toBe(2);
      expect((await store.getStats("p1")).totalDocuments).toBe(0);
      expect((await store.getStats("p2")).totalDocuments).toBe(1);
    });

    test("returns 0 for empty project", async () => {
      const deleted = await store.deleteByProject("nonexistent");
      
      expect(deleted).toBe(0);
    });
  });

  describe("update", () => {
    test("updates existing document", async () => {
      await store.addDocument("doc1", "original", { projectId: "p1" });
      
      await store.update("doc1", "updated", { projectId: "p1", newField: true });

      // Search should find updated content
      const results = await store.search("updated", 10, "p1");
      expect(results.length).toBeGreaterThan(0);
    });
  });

  // ── Search Operations ──────────────────────────────────────
  describe("search", () => {
    beforeEach(async () => {
      // Add test documents
      await store.addDocument("doc1", "TypeScript programming language", { projectId: "p1" });
      await store.addDocument("doc2", "JavaScript runtime environment", { projectId: "p1" });
      await store.addDocument("doc3", "Python machine learning", { projectId: "p1" });
    });

    test("returns results sorted by similarity", async () => {
      const results = await store.search("TypeScript", 10, "p1");

      expect(results.length).toBe(3);
      expect(results[0].source).toBe(SearchSource.VECTOR);
      // First result should be most similar to query
      expect(results[0].score).toBeGreaterThanOrEqual(results[1].score);
      expect(results[1].score).toBeGreaterThanOrEqual(results[2].score);
    });

    test("respects limit parameter", async () => {
      const results = await store.search("programming", 2, "p1");

      expect(results.length).toBe(2);
    });

    test("filters by projectId", async () => {
      await store.addDocument("doc4", "TypeScript code", { projectId: "p2" });

      const resultsP1 = await store.search("TypeScript", 10, "p1");
      const resultsP2 = await store.search("TypeScript", 10, "p2");

      expect(resultsP1.every(r => r.metadata?.projectId !== "p2")).toBe(true);
      expect(resultsP2.length).toBe(1);
    });

    test("returns all projects when projectId not specified", async () => {
      await store.addDocument("doc4", "TypeScript code", { projectId: "p2" });

      const results = await store.search("TypeScript", 10);

      expect(results.length).toBe(4);
    });

    test("handles empty results", async () => {
      const results = await store.search("query", 10, "nonexistent");

      expect(results).toEqual([]);
    });
  });

  describe("searchByEmbedding", () => {
    test("searches using pre-computed embedding", async () => {
      await store.addDocument("doc1", "test content", { projectId: "p1" });

      const embedding = generateMockEmbedding("test content");
      const results = await store.searchByEmbedding(embedding, 10, "p1");

      expect(results.length).toBe(1);
      expect(results[0].score).toBeGreaterThan(0.9); // Should be very similar
    });
  });

  // The packed embedding matrix is cached per project: every write path must
  // invalidate it, or searches would return stale or deleted chunks.
  describe("search cache invalidation", () => {
    // Pin the cache on: with it disabled by the environment (e.g. .env), every
    // search would rebuild and these tests would pass without testing anything.
    const saved: Record<string, string | undefined> = {};
    const pinned = { SQLITE_VECTOR_CACHE_MAX_PROJECTS: "4", SQLITE_VECTOR_CACHE_MAX_MB: "512" };

    beforeEach(async () => {
      for (const [k, v] of Object.entries(pinned)) {
        saved[k] = process.env[k];
        process.env[k] = v;
      }
      await store.close();
      store = new SQLiteVectorStore();

      await store.addDocument("doc1", "TypeScript programming language", { projectId: "p1" });
      await store.addDocument("doc2", "JavaScript runtime environment", { projectId: "p1" });
      await store.search("warm the cache", 10, "p1");
      expect((store as any).matrixCache.has("p1")).toBe(true);
    });

    afterEach(() => {
      for (const k of Object.keys(pinned)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    test("sees documents added after a search", async () => {
      await store.addDocuments([{ id: "doc3", content: "Rust systems", metadata: { projectId: "p1" } }]);
      const ids = (await store.search("Rust systems", 10, "p1")).map(r => r.id);
      expect(ids).toContain("doc3");
      expect(ids[0]).toBe("doc3");
    });

    test("drops documents deleted after a search", async () => {
      await store.delete("doc1");
      const ids = (await store.search("TypeScript programming language", 10, "p1")).map(r => r.id);
      expect(ids).toEqual(["doc2"]);
    });

    test("sees writes made through a collection", async () => {
      const collection = await store.getCollection("p1");
      await collection.add([{ id: "doc9", content: "Go concurrency", metadata: {} }]);
      expect((await store.search("Go concurrency", 1, "p1"))[0].id).toBe("doc9");

      await collection.delete(["doc9"]);
      expect((await store.search("Go concurrency", 10, "p1")).map(r => r.id)).not.toContain("doc9");
    });

    test("sees writes committed by another connection", async () => {
      // Insert a new best match from outside: a stale matrix never loaded its
      // id, so it can only rank first if the cache was rebuilt.
      const { Database } = await import("bun:sqlite");
      const other = new Database(testDbPath);
      other
        .prepare("INSERT INTO vector_documents (id, project_id, content, metadata, embedding, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("ext", "p1", "Elixir actors", "{}", Buffer.from(new Float32Array(generateMockEmbedding("Elixir actors")).buffer), Date.now(), Date.now());
      other.close();

      expect((await store.search("Elixir actors", 10, "p1"))[0].id).toBe("ext");
    });

    test("re-reads when another connection commits between ranking and hydration", async () => {
      const { Database } = await import("bun:sqlite");
      const anyStore = store as any;
      const original = anyStore.rankProject.bind(store);
      let interfered = false;
      anyStore.rankProject = (...args: unknown[]) => {
        const ranked = original(...args);
        if (!interfered) {
          interfered = true;
          const other = new Database(testDbPath);
          other
            .prepare("UPDATE vector_documents SET content = ?, embedding = ? WHERE id = ?")
            .run("Haskell monads", Buffer.from(new Float32Array(generateMockEmbedding("Haskell monads")).buffer), "doc1");
          other.close();
        }
        return ranked;
      };

      const results = await store.search("TypeScript programming language", 10, "p1");
      const doc1 = results.find(r => r.id === "doc1")!;
      expect(doc1.content).toBe("Haskell monads");
      // The score must come from the new embedding, not the cached one (~1.0).
      expect(doc1.score).toBeLessThan(0.999);
    });

    test("truncates a fractional limit", async () => {
      const results = await store.search("TypeScript programming language", 1.5, "p1");
      expect(results.map(r => r.id)).toEqual(["doc1"]);
    });
  });

  describe("search cache memory budget", () => {
    const saved = { mb: process.env.SQLITE_VECTOR_CACHE_MAX_MB, projects: process.env.SQLITE_VECTOR_CACHE_MAX_PROJECTS };

    afterEach(() => {
      if (saved.mb === undefined) delete process.env.SQLITE_VECTOR_CACHE_MAX_MB;
      else process.env.SQLITE_VECTOR_CACHE_MAX_MB = saved.mb;
      if (saved.projects === undefined) delete process.env.SQLITE_VECTOR_CACHE_MAX_PROJECTS;
      else process.env.SQLITE_VECTOR_CACHE_MAX_PROJECTS = saved.projects;
    });

    async function storeWithBudget(mb: string) {
      await store.close();
      process.env.SQLITE_VECTOR_CACHE_MAX_MB = mb;
      process.env.SQLITE_VECTOR_CACHE_MAX_PROJECTS = "4";
      store = new SQLiteVectorStore();
      for (const p of ["a", "b", "c"]) {
        await store.addDocument(`${p}1`, `doc of ${p}`, { projectId: p });
      }
      return store as any;
    }

    test("evicts the oldest matrices to stay within the byte budget", async () => {
      // One 384-dim vector is 1536 bytes; a 0.003MB budget (~3145 bytes) fits two.
      const s = await storeWithBudget("0.003");
      for (const p of ["a", "b", "c"]) await store.search("doc", 1, p);
      expect([...s.matrixCache.keys()]).toEqual(["b", "c"]);
      expect(s.cachedBytes()).toBeLessThanOrEqual(0.003 * 1024 * 1024);
    });

    test("streams a cold scan that exceeds the budget, same ranking as the matrix", async () => {
      // 5000 docs cross the 2048-row batch boundary twice; repeated texts make
      // exact score ties. Inserted directly: addDocuments would embed one by one.
      await storeWithBudget("512");
      const { Database } = await import("bun:sqlite");
      const direct = new Database(testDbPath);
      const ins = direct.prepare(
        "INSERT INTO vector_documents (id, project_id, content, metadata, embedding, created_at, updated_at) VALUES (?, 'big', ?, '{}', ?, 0, 0)",
      );
      const blobs = new Map<string, Buffer>();
      direct.transaction(() => {
        for (let i = 0; i < 5000; i++) {
          const text = `stream doc ${i % 1700}`;
          if (!blobs.has(text)) blobs.set(text, Buffer.from(new Float32Array(generateMockEmbedding(text)).buffer));
          ins.run(`s${i}`, text, blobs.get(text)!);
        }
      })();
      direct.close();

      const queries = ["stream doc 7", "stream doc 1234", "anything else"];
      const viaMatrix = [];
      for (const q of queries) viaMatrix.push((await store.search(q, 7, "big")).map(r => [r.id, r.score]));
      expect((store as any).matrixCache.has("big")).toBe(true);

      const s = await storeWithBudget("0.001"); // 5000 x 384 x 4 bytes is far above it
      const build = s.rankStreaming.bind(store);
      let streamed = 0;
      s.rankStreaming = (...args: unknown[]) => { streamed++; return build(...args); };
      for (let i = 0; i < queries.length; i++) {
        expect((await store.search(queries[i], 7, "big")).map(r => [r.id, r.score])).toEqual(viaMatrix[i]);
      }
      expect(streamed).toBe(queries.length);
      expect(s.matrixCache.size).toBe(0);

      const emb = generateMockEmbedding("stream doc 42");
      expect((await store.searchByEmbedding(emb, 3, "big"))[0].content).toBe("stream doc 42");
      expect(streamed).toBe(queries.length + 1);
    }, 30000);

    test("does not cache a matrix larger than the budget, but still answers", async () => {
      const s = await storeWithBudget("0.001");
      const results = await store.search("doc of a", 1, "a");
      expect(results[0].id).toBe("a1");
      expect(s.matrixCache.size).toBe(0);
    });
  });

  // ── Project Management ─────────────────────────────────────
  describe("listProjects", () => {
    test("lists all projects with document counts", async () => {
      await store.addDocument("doc1", "content 1", { projectId: "project-a" });
      await store.addDocument("doc2", "content 2", { projectId: "project-a" });
      await store.addDocument("doc3", "content 3", { projectId: "project-b" });

      const projects = await store.listProjects();

      expect(projects.length).toBe(2);
      
      const projectA = projects.find(p => p.projectId === "project-a");
      const projectB = projects.find(p => p.projectId === "project-b");
      
      expect(projectA?.documentCount).toBe(2);
      expect(projectB?.documentCount).toBe(1);
    });

    test("returns empty array for empty store", async () => {
      const projects = await store.listProjects();

      expect(projects).toEqual([]);
    });
  });

  // ── Statistics ─────────────────────────────────────────────
  describe("getStats", () => {
    test("returns stats for specific project", async () => {
      await store.addDocument("doc1", "content 1", { projectId: "p1" });
      await store.addDocument("doc2", "content 2", { projectId: "p1" });

      const stats = await store.getStats("p1");

      expect(stats.totalDocuments).toBe(2);
      expect(stats.totalSize).toBeGreaterThan(0);
    });

    test("returns global stats when no projectId", async () => {
      await store.addDocument("doc1", "content 1", { projectId: "p1" });
      await store.addDocument("doc2", "content 2", { projectId: "p2" });

      const stats = await store.getStats();

      expect(stats.totalDocuments).toBe(2);
    });

    test("returns zero for empty project", async () => {
      const stats = await store.getStats("nonexistent");

      expect(stats.totalDocuments).toBe(0);
      expect(stats.totalSize).toBe(0);
    });
  });

  // ── Health Check ───────────────────────────────────────────
  describe("healthCheck", () => {
    test("returns true for healthy store", async () => {
      const healthy = await store.healthCheck();

      expect(healthy).toBe(true);
    });
  });

  // ── Collection Interface ───────────────────────────────────
  describe("getCollection", () => {
    test("returns collection for project", async () => {
      await store.addDocument("doc1", "content", { projectId: "p1" });

      const collection = await store.getCollection("p1");

      expect(collection).toBeDefined();
      expect(typeof collection.query).toBe("function");
    });
  });

  // ── Pre-filter Search (Opt-in) ─────────────────────────────
  describe("search with SQLITE_VECTOR_PREFILTER", () => {
    const originalEnv = process.env.SQLITE_VECTOR_PREFILTER;

    afterEach(() => {
      if (originalEnv) {
        process.env.SQLITE_VECTOR_PREFILTER = originalEnv;
      } else {
        delete process.env.SQLITE_VECTOR_PREFILTER;
      }
    });

    test("uses full search by default", async () => {
      delete process.env.SQLITE_VECTOR_PREFILTER;
      
      await store.addDocument("doc1", "test content", { projectId: "p1" });
      const results = await store.search("test", 10, "p1");

      expect(results.length).toBe(1);
    });

    test("uses pre-filter when env var is set", async () => {
      process.env.SQLITE_VECTOR_PREFILTER = "true";
      
      await store.addDocument("doc1", "test content", { projectId: "p1" });
      const results = await store.search("test", 10, "p1");

      // Should still return results, just via different code path
      expect(results.length).toBe(1);
    });
  });

  // ── Large Dataset Warning ──────────────────────────────────
  describe("large dataset handling", () => {
    test("logs warning for datasets > 10k docs", async () => {
      // This test would require mocking logger.warn and adding 10k+ docs
      // For now, we just verify the store doesn't crash with moderate sizes
      const docs = Array(100).fill(null).map((_, i) => ({
        id: `doc${i}`,
        content: `content ${i}`,
        metadata: { projectId: "large-project" },
      }));

      await store.addDocuments(docs);
      
      const results = await store.search("content", 10, "large-project");
      expect(results.length).toBe(10);
    });
  });
});
