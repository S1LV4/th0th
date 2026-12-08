/**
 * SQLite Vector Store
 * 
 * Implementation of vector store using SQLite with projectId namespace support.
 * Replaces ChromaDB dependency with a simpler, multi-tenant SQLite solution.
 * 
 * Features:
 * - Project-based namespace isolation
 * - Embedding storage and similarity search
 * - Integration with existing embedding service
 * - No external dependencies (uses SQLite FTS5 + custom vector similarity)
 */

import { Database } from 'bun:sqlite';
import { IVectorStore, IVectorCollection, VectorDocument, VectorStoreStats, ProjectInfo } from '@th0th-ai/shared';
import { SearchResult, SearchSource } from '@th0th-ai/shared';
import { config } from '@th0th-ai/shared';
import { logger } from '@th0th-ai/shared';
import { EmbeddingService as ChromaEmbeddingService } from '../chromadb/vector-store.js';
import { buildEmbeddingMatrix, topKCosine, type EmbeddingMatrix, type EmbeddingRow } from './embedding-matrix.js';
import fs from 'fs';
import path from 'path';

/** Rows per batch when a cold scan streams instead of building the full matrix. */
const STREAM_BATCH_ROWS = 2048;

interface RankedId {
  id: string;
  score: number;
}

/**
 * Vector Store implementation using SQLite
 */
export class SQLiteVectorStore implements IVectorStore {
  private db!: Database;
  private dbPath: string;
  private embeddingService: ChromaEmbeddingService;

  /**
   * Packed embeddings per project ('' = all projects), so repeated queries do
   * not re-read and re-decode every blob. Each entry carries the write stamp
   * it was built at and is rebuilt when the stamp moves (see writeStamp).
   */
  private matrixCache = new Map<string, { stamp: string; matrix: EmbeddingMatrix }>();
  private readonly maxCachedMatrices = Math.max(
    0,
    Number.parseInt(process.env.SQLITE_VECTOR_CACHE_MAX_PROJECTS ?? '4', 10) || 0,
  );
  /** Byte budget for all cached matrices together (27.8k x 1024 is ~110MB). */
  private readonly maxCachedBytes =
    Math.max(0, Number.parseFloat(process.env.SQLITE_VECTOR_CACHE_MAX_MB ?? '512') || 0) * 1024 * 1024;

  constructor() {
    const vectorConfig = config.get('vectorStore');
    this.dbPath = vectorConfig.dbPath;
    this.embeddingService = new ChromaEmbeddingService();
    
    this.initialize();
  }

  /**
   * Initialize SQLite database with vector storage
   */
  private initialize(): void {
    try {
      // Ensure directory exists
      const dir = path.dirname(this.dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      this.db = new Database(this.dbPath);

      // Create vector documents table with projectId namespace
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS vector_documents (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          content TEXT NOT NULL,
          metadata TEXT,
          embedding BLOB,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        -- Index for project-based queries
        CREATE INDEX IF NOT EXISTS idx_vector_project_id ON vector_documents(project_id);
        
        -- Composite index for incremental metadata lookups (critical for staleness checks)
        CREATE INDEX IF NOT EXISTS idx_vector_project_file ON vector_documents(project_id, json_extract(metadata, '$.filePath'));
        
        -- Index for content search
        CREATE INDEX IF NOT EXISTS idx_vector_content ON vector_documents(content);
        
        -- Index for recency
        CREATE INDEX IF NOT EXISTS idx_vector_created_at ON vector_documents(created_at);
      `);

      logger.info('SQLite Vector Store initialized', {
        dbPath: this.dbPath
      });

    } catch (error) {
      logger.error('Failed to initialize SQLite Vector Store', error as Error);
      throw error;
    }
  }

  /**
   * Add document to vector store with projectId namespace
   */
  async addDocument(
    id: string,
    content: string,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    try {
      const projectId = metadata?.projectId as string || 'default';
      
      // Generate embedding
      const embedding = await this.embeddingService.embed(content);
      
      const stmt = this.db.prepare(`
        INSERT OR REPLACE INTO vector_documents 
        (id, project_id, content, metadata, embedding, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      
      stmt.run(
        id,
        projectId,
        content,
        JSON.stringify(metadata || {}),
        Buffer.from(new Float32Array(embedding).buffer),
        Date.now(),
        Date.now()
      );

      logger.debug('Document added to vector store', { id, projectId });

    } catch (error) {
      logger.error('Failed to add document to vector store', error as Error, { id });
      throw error;
    }
  }

  /**
   * Add multiple documents in batch
   *
   * Uses sub-batching to prevent overwhelming Ollama:
   * - Splits documents into small sub-batches (EMBED_SUB_BATCH_SIZE)
   * - Each sub-batch gets its own embedBatch() call
   * - If a sub-batch fails, falls back to per-document embedding for that sub-batch only
   *
   * This avoids the previous problem where 50+ chunks from a large .md file
   * would be sent as a single Ollama API call, causing 500 errors.
   */
  async addDocuments(documents: VectorDocument[]): Promise<void> {
    if (documents.length === 0) return;

    // Sub-batch size: max texts per single embedBatch() call to Ollama
    // Ollama bge-m3 crashes on large batches (50+), 8 is safe and fast
    const EMBED_SUB_BATCH_SIZE = 8;

    const insertStmt = this.db.prepare(`
      INSERT OR REPLACE INTO vector_documents 
      (id, project_id, content, metadata, embedding, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const insertMany = this.db.transaction((docs: VectorDocument[], embeds: number[][]) => {
      const now = Date.now();
      for (let i = 0; i < docs.length; i++) {
        const doc = docs[i];
        const projectId = doc.metadata?.projectId as string || 'default';
        
        insertStmt.run(
          doc.id,
          projectId,
          doc.content,
          JSON.stringify(doc.metadata || {}),
          Buffer.from(new Float32Array(embeds[i]).buffer),
          now,
          now
        );
      }
    });

    let totalInserted = 0;
    let totalFailed = 0;

    // Process in sub-batches
    for (let i = 0; i < documents.length; i += EMBED_SUB_BATCH_SIZE) {
      const subBatch = documents.slice(i, i + EMBED_SUB_BATCH_SIZE);

      try {
        const embeddings = await this.embeddingService.embedBatch(
          subBatch.map(d => d.content)
        );

        insertMany(subBatch, embeddings);
        totalInserted += subBatch.length;

        logger.debug('Sub-batch embedded and inserted', {
          subBatchIndex: Math.floor(i / EMBED_SUB_BATCH_SIZE),
          count: subBatch.length,
          totalProgress: `${Math.min(i + EMBED_SUB_BATCH_SIZE, documents.length)}/${documents.length}`,
        });

      } catch (error) {
        logger.warn('Sub-batch embedding failed, falling back to per-document', {
          subBatchIndex: Math.floor(i / EMBED_SUB_BATCH_SIZE),
          count: subBatch.length,
          error: (error as Error).message,
        });

        // Per-document fallback for this sub-batch only
        for (const doc of subBatch) {
          try {
            const embedding = await this.embeddingService.embed(doc.content);
            const projectId = doc.metadata?.projectId as string || 'default';
            const now = Date.now();

            insertStmt.run(
              doc.id,
              projectId,
              doc.content,
              JSON.stringify(doc.metadata || {}),
              Buffer.from(new Float32Array(embedding).buffer),
              now,
              now
            );

            totalInserted++;
          } catch (singleError) {
            totalFailed++;
            logger.warn('Skipping document due to embedding error', {
              id: doc.id,
              error: (singleError as Error).message,
            });
          }
        }
      }
    }

    logger.debug('Batch documents added to vector store', {
      inserted: totalInserted,
      failed: totalFailed,
      total: documents.length,
    });

    if (totalInserted === 0 && documents.length > 0) {
      throw new Error('Failed to embed all documents in batch and fallback modes');
    }
  }

  /**
   * Search for similar documents with projectId filter
   * 
   * NOTE: SQLite implementation performs O(n) similarity search in-memory.
   * For large datasets (>10k documents), consider using PostgreSQL with pgvector.
   * Set SQLITE_VECTOR_PREFILTER=true to enable optional pre-filtering (reduces quality).
   */
  async search(
    query: string, 
    limit: number = 10,
    projectId?: string
  ): Promise<SearchResult[]> {
    try {
      // COUNT(*) only: getStats() also sums the length of every row's
      // content, which is a full read of the table on every query.
      const totalDocuments = this.countDocuments(projectId);

      if (totalDocuments > 10000) {
        logger.warn('SQLite vector search is O(n) and may be slow for large datasets.', {
          documents: totalDocuments,
          projectId,
          recommendation: 'Consider PostgreSQL with pgvector for better performance (set VECTOR_STORE_TYPE=postgres)'
        });
      }

      // Above the threshold, fall back to the recency prefilter to bound
      // memory. The packed matrix costs dim*4 bytes per row (27k x 1024 is
      // ~110MB), so the threshold sits far higher than the old 5000, which
      // silently dropped older but relevant chunks on mid-sized projects.
      const autoThreshold =
        Number.parseInt(process.env.SQLITE_VECTOR_PREFILTER_THRESHOLD ?? '', 10) || 50000;
      if (process.env.SQLITE_VECTOR_PREFILTER === 'true' || totalDocuments > autoThreshold) {
        return this.searchWithPrefilter(query, limit, projectId);
      }

      // Default: Full O(n) search for smaller datasets
      return this.searchFull(query, limit, projectId);

    } catch (error) {
      logger.error('Vector search failed', error as Error, { query, projectId });
      return [];
    }
  }

  /**
   * Full O(n) vector search - calculates similarity for all documents
   * This is the default, honest approach that guarantees semantic search quality.
   */
  private async searchFull(
    query: string,
    limit: number,
    projectId?: string
  ): Promise<SearchResult[]> {
    const queryEmbedding = await this.embeddingService.embed(query);
    return this.consistentRead(() =>
      this.hydrate(this.rankProject(projectId, queryEmbedding, limit)),
    );
  }

  /**
   * Pre-filtered search - limits dataset before similarity calculation
   * 
   * WARNING: This is a trade-off approach that reduces search quality.
   * Pre-filtering by recency can hide semantically relevant older documents.
   * Only use this if you accept the quality trade-off for performance.
   * 
   * Enabled via: SQLITE_VECTOR_PREFILTER=true
   */
  private async searchWithPrefilter(
    query: string,
    limit: number,
    projectId?: string
  ): Promise<SearchResult[]> {
    // Generate query embedding
    const queryEmbedding = await this.embeddingService.embed(query);

    // Pre-filter: select most recent 5000 document ids + embeddings only.
    // Content and metadata are fetched in a second query for the top-N winners,
    // matching the same 2-phase strategy used in searchFull.
    const prefilterLimit = 5000;

    return this.consistentRead(() => {
      let rows: EmbeddingRow[];

      if (projectId) {
        const stmt = this.db.prepare(`
          SELECT id, embedding
          FROM vector_documents
          WHERE project_id = ?
          ORDER BY updated_at DESC
          LIMIT ?
        `);
        rows = stmt.all(projectId, prefilterLimit) as any;
      } else {
        const stmt = this.db.prepare(`
          SELECT id, embedding
          FROM vector_documents
          ORDER BY updated_at DESC
          LIMIT ?
        `);
        rows = stmt.all(prefilterLimit) as any;
      }

      logger.debug('Pre-filtered vector search', {
        totalDocs: rows.length,
        prefilterLimit,
        projectId,
        warning: 'Quality may be reduced - older relevant documents excluded',
      });

      return this.hydrate(this.rankMatrix(buildEmbeddingMatrix(rows), queryEmbedding, limit, projectId));
    });
  }

  /**
   * Delete document from vector store
   */
  async delete(id: string): Promise<boolean> {
    try {
      const stmt = this.db.prepare('DELETE FROM vector_documents WHERE id = ?');
      const result = stmt.run(id);
      
      logger.debug('Document deleted from vector store', { id });
      return result.changes > 0;

    } catch (error) {
      logger.error('Failed to delete document from vector store', error as Error, { id });
      return false;
    }
  }

  /**
   * Delete all documents for a project
   */
  async deleteByProject(projectId: string): Promise<number> {
    try {
      const stmt = this.db.prepare('DELETE FROM vector_documents WHERE project_id = ?');
      const result = stmt.run(projectId);
      
      logger.info('Project documents deleted from vector store', { 
        projectId, 
        count: result.changes 
      });
      return result.changes;

    } catch (error) {
      logger.error('Failed to delete project documents', error as Error, { projectId });
      return 0;
    }
  }

  /**
   * Update document in vector store
   */
  async update(
    id: string,
    content: string,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    try {
      // Delete and re-add to update embedding
      await this.delete(id);
      await this.addDocument(id, content, metadata);

      logger.debug('Document updated in vector store', { id });

    } catch (error) {
      logger.error('Failed to update document in vector store', error as Error, { id });
      throw error;
    }
  }

  /**
   * List all indexed projects with stats
   */
  async listProjects(): Promise<ProjectInfo[]> {
    try {
      const rows = this.db.prepare(`
        SELECT 
          project_id,
          COUNT(*) as document_count,
          SUM(LENGTH(content)) as total_size,
          MAX(updated_at) as last_updated
        FROM vector_documents
        WHERE id NOT LIKE '_metadata:%'
        GROUP BY project_id
        ORDER BY last_updated DESC
      `).all() as Array<{
        project_id: string;
        document_count: number;
        total_size: number;
        last_updated: number;
      }>;

      // Enrich with metadata from _metadata: documents
      const metadataStmt = this.db.prepare(`
        SELECT content FROM vector_documents 
        WHERE id = ? AND project_id = ?
      `);

      return rows.map((row) => {
        let projectPath: string | null = null;
        try {
          const meta = metadataStmt.get(`_metadata:${row.project_id}`, row.project_id) as { content: string } | undefined;
          if (meta) {
            const parsed = JSON.parse(meta.content);
            projectPath = parsed.projectPath || null;
          }
        } catch {
          // ignore parse errors
        }

        return {
          projectId: row.project_id,
          projectPath,
          documentCount: row.document_count,
          totalSize: row.total_size || 0,
          lastIndexed: row.last_updated ? new Date(row.last_updated).toISOString() : null,
        };
      });
    } catch (error) {
      logger.error('Failed to list projects', error as Error);
      return [];
    }
  }

  /**
   * Get collection statistics
   */
  async getStats(projectId?: string): Promise<{
    totalDocuments: number;
    totalSize: number;
    embeddingDimensions?: number;
    indexType?: string;
    indexStatus?: 'building' | 'ready' | 'stale' | 'none';
  }> {
    try {
      let result: { count: number; size: number };

      if (projectId) {
        const stmt = this.db.prepare(`
          SELECT 
            COUNT(*) as count,
            SUM(LENGTH(content) + LENGTH(COALESCE(metadata, '')) + LENGTH(COALESCE(embedding, ''))) as size
          FROM vector_documents 
          WHERE project_id = ?
        `);
        result = stmt.get(projectId) as any;
      } else {
        const stmt = this.db.prepare(`
          SELECT 
            COUNT(*) as count,
            SUM(LENGTH(content) + LENGTH(COALESCE(metadata, '')) + LENGTH(COALESCE(embedding, ''))) as size
          FROM vector_documents
        `);
        result = stmt.get() as any;
      }

      return {
        totalDocuments: result?.count || 0,
        totalSize: result?.size || 0,
        indexType: 'none',
        indexStatus: 'none'
      };

    } catch (error) {
      logger.error('Failed to get vector store stats', error as Error);
      return { 
        totalDocuments: 0, 
        totalSize: 0,
        indexType: 'none',
        indexStatus: 'none'
      };
    }
  }

  /**
   * Search by pre-computed embedding vector
   */
  async searchByEmbedding(
    embedding: number[],
    limit: number = 10,
    projectId?: string
  ): Promise<SearchResult[]> {
    try {
      return this.consistentRead(() =>
        this.hydrate(this.rankProject(projectId, embedding, limit)),
      );
    } catch (error) {
      logger.error('Vector search by embedding failed', error as Error, { projectId });
      return [];
    }
  }

  private countDocuments(projectId?: string): number {
    const row = projectId
      ? (this.db.prepare('SELECT COUNT(*) AS count FROM vector_documents WHERE project_id = ?').get(projectId) as { count: number } | null)
      : (this.db.prepare('SELECT COUNT(*) AS count FROM vector_documents').get() as { count: number } | null);
    return row?.count ?? 0;
  }

  /**
   * Changes whenever the table may have changed: total_changes() counts rows
   * written through this connection (both this class and the collections
   * share it), data_version moves when another connection commits to the file.
   */
  private writeStamp(): string {
    const row = this.db
      .prepare('SELECT total_changes() AS tc, (SELECT data_version FROM pragma_data_version) AS dv')
      .get() as { tc: number; dv: number };
    return `${row.tc}:${row.dv}`;
  }

  /**
   * Ranking and hydration are separate reads, so a commit from another
   * connection in between could pair a score with newer content. Re-run the
   * read when the write stamp moved while it ran; give up after a few tries
   * under constant writes rather than spin.
   */
  private consistentRead(read: () => SearchResult[]): SearchResult[] {
    let results: SearchResult[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = this.writeStamp();
      results = read();
      if (this.writeStamp() === before) break;
    }
    return results;
  }

  private cachedBytes(): number {
    let total = 0;
    for (const { matrix } of this.matrixCache.values()) total += matrix.vectors.byteLength;
    return total;
  }

  private evictOldest(): void {
    this.matrixCache.delete(this.matrixCache.keys().next().value!);
  }

  /**
   * Rank a project's vectors against the query. A cached matrix is reused
   * while the write stamp holds. Otherwise the matrix is rebuilt and cached
   * when it fits the cache budget; when it would not be cached anyway, the
   * rows are scanned in bounded batches instead, so a cold search never holds
   * the whole project in memory at once.
   */
  private rankProject(
    projectId: string | undefined,
    queryEmbedding: ArrayLike<number>,
    limit: number,
  ): RankedId[] {
    const key = projectId ?? '';
    const stamp = this.writeStamp();
    const cached = this.matrixCache.get(key);
    if (cached && cached.stamp === stamp) {
      // Re-insert to mark as most recently used.
      this.matrixCache.delete(key);
      this.matrixCache.set(key, cached);
      return this.rankMatrix(cached.matrix, queryEmbedding, limit, projectId);
    }
    this.matrixCache.delete(key);

    // Stored vectors that can match the query have its dimension.
    const estimate = this.countDocuments(projectId) * queryEmbedding.length * 4;
    if (this.maxCachedMatrices === 0 || estimate > this.maxCachedBytes) {
      return this.rankStreaming(projectId, queryEmbedding, limit);
    }

    // Free older matrices before allocating the new one, so the peak stays
    // near the budget.
    while (this.matrixCache.size > 0 && this.cachedBytes() + estimate > this.maxCachedBytes) {
      this.evictOldest();
    }

    const rows = (projectId
      ? this.db.prepare('SELECT id, embedding FROM vector_documents WHERE project_id = ?').all(projectId)
      : this.db.prepare('SELECT id, embedding FROM vector_documents').all()) as EmbeddingRow[];
    const matrix = buildEmbeddingMatrix(rows);
    this.warnSkipped(projectId, matrix.skippedMissing, matrix.skippedDimension, matrix.dim);

    if (matrix.vectors.byteLength <= this.maxCachedBytes) {
      this.matrixCache.set(key, { stamp, matrix });
      while (
        this.matrixCache.size > this.maxCachedMatrices ||
        this.cachedBytes() > this.maxCachedBytes
      ) {
        this.evictOldest();
      }
    }
    return this.rankMatrix(matrix, queryEmbedding, limit, projectId);
  }

  /**
   * Exact top-k over rows read in batches of STREAM_BATCH_ROWS. Rows whose
   * dimension differs from the query's cannot be compared and are skipped.
   * Ties resolve by scan order, as in the matrix path.
   */
  private rankStreaming(
    projectId: string | undefined,
    queryEmbedding: ArrayLike<number>,
    limit: number,
  ): RankedId[] {
    const dim = queryEmbedding.length;
    const candidates: Array<RankedId & { order: number }> = [];
    let batch: EmbeddingRow[] = [];
    let offset = 0;
    let missing = 0;
    let otherDim = 0;

    const flush = () => {
      if (batch.length === 0) return;
      const matrix = buildEmbeddingMatrix(batch, dim);
      missing += matrix.skippedMissing;
      otherDim += matrix.skippedDimension;
      for (const t of topKCosine(matrix, queryEmbedding, limit)) {
        candidates.push({ id: matrix.ids[t.index], score: t.score, order: offset + t.index });
      }
      offset += matrix.ids.length;
      batch = [];
    };

    const stmt = projectId
      ? this.db.prepare('SELECT id, embedding FROM vector_documents WHERE project_id = ?')
      : this.db.prepare('SELECT id, embedding FROM vector_documents');
    const rows = (projectId ? stmt.iterate(projectId) : stmt.iterate()) as Iterable<EmbeddingRow>;
    for (const row of rows) {
      batch.push(row);
      if (batch.length >= STREAM_BATCH_ROWS) flush();
    }
    flush();

    this.warnSkipped(projectId, missing, otherDim, dim);
    candidates.sort((a, b) => b.score - a.score || a.order - b.order);
    return candidates.slice(0, Math.max(0, Math.floor(limit) || 0)).map(({ id, score }) => ({ id, score }));
  }

  private warnSkipped(
    projectId: string | undefined,
    missing: number,
    otherDim: number,
    dimension: number,
  ): void {
    if (otherDim > 0) {
      logger.warn('Vector rows skipped: embedding dimension differs from the rest of the project', {
        projectId,
        skipped: otherDim,
        dimension,
        hint: 'Reindex the project after changing the embedding model',
      });
    }
    if (missing > 0) {
      logger.warn('Vector rows skipped: no usable embedding stored', {
        projectId,
        skipped: missing,
      });
    }
  }

  private rankMatrix(
    matrix: EmbeddingMatrix,
    queryEmbedding: ArrayLike<number>,
    limit: number,
    projectId?: string,
  ): RankedId[] {
    if (matrix.ids.length > 0 && queryEmbedding.length !== matrix.dim) {
      logger.warn('Query embedding dimension differs from the stored vectors', {
        projectId,
        queryDimension: queryEmbedding.length,
        storedDimension: matrix.dim,
        hint: 'Reindex the project after changing the embedding model',
      });
      return [];
    }
    return topKCosine(matrix, queryEmbedding, limit).map(t => ({
      id: matrix.ids[t.index],
      score: t.score,
    }));
  }

  /**
   * Load content/metadata for the ranked ids only, keeping their order.
   */
  private hydrate(ranked: RankedId[]): SearchResult[] {
    if (ranked.length === 0) return [];

    const placeholders = ranked.map(() => '?').join(',');
    const fullDocs = this.db.prepare(`
      SELECT id, content, metadata
      FROM vector_documents
      WHERE id IN (${placeholders})
    `).all(...ranked.map(r => r.id)) as Array<{ id: string; content: string; metadata: string }>;

    const docMap = new Map(fullDocs.map(d => [d.id, d]));

    const results: SearchResult[] = [];
    for (const r of ranked) {
      const doc = docMap.get(r.id);
      if (!doc) continue;
      results.push({
        id: r.id,
        content: doc.content,
        score: r.score,
        source: SearchSource.VECTOR,
        metadata: JSON.parse(doc.metadata || '{}'),
      });
    }
    return results;
  }

  /**
   * Health check - verifies database connection
   */
  async healthCheck(): Promise<boolean> {
    try {
      const stmt = this.db.prepare('SELECT 1');
      stmt.get();
      return true;
    } catch (error) {
      logger.error('Health check failed', error as Error);
      return false;
    }
  }

  /**
   * Get or create a collection (for IVectorStore interface compatibility)
   */
  async getCollection(name: string): Promise<IVectorCollection> {
    // SQLite implementation uses projectId as collection name
    return new SQLiteVectorCollection(this.db, name, this.embeddingService);
  }

  /**
   * Close database connection
   */
  async close(): Promise<void> {
    try {
      this.matrixCache.clear();
      this.db?.close();
      logger.info('SQLite Vector Store closed');
    } catch (error) {
      logger.error('Failed to close SQLite Vector Store', error as Error);
    }
  }
}

/**
 * SQLite Vector Collection implementation
 */
class SQLiteVectorCollection implements IVectorCollection {
  constructor(
    private db: Database,
    public name: string,
    private embeddingService: ChromaEmbeddingService
  ) {}

  async count(): Promise<number> {
    const stmt = this.db.prepare(`
      SELECT COUNT(*) as count 
      FROM vector_documents 
      WHERE project_id = ?
    `);
    const result = stmt.get(this.name) as any;
    return result?.count || 0;
  }

  async query(params: any): Promise<SearchResult[]> {
    const nResults = params?.nResults || 10;
    const whereId = params?.where?.id as string | undefined;

    // Fast path used by IndexManager for metadata lookup
    if (whereId) {
      const stmt = this.db.prepare(`
        SELECT id, content, metadata
        FROM vector_documents
        WHERE project_id = ? AND id = ?
        LIMIT ?
      `);

      const rows = stmt.all(this.name, whereId, nResults) as Array<{
        id: string;
        content: string;
        metadata: string;
      }>;

      return rows.map((row) => ({
        id: row.id,
        content: row.content,
        score: 1,
        source: SearchSource.VECTOR,
        metadata: JSON.parse(row.metadata || '{}'),
      }));
    }

    // Fallback: simple project-scoped fetch
    const stmt = this.db.prepare(`
      SELECT id, content, metadata
      FROM vector_documents
      WHERE project_id = ?
      ORDER BY updated_at DESC
      LIMIT ?
    `);

    const rows = stmt.all(this.name, nResults) as Array<{
      id: string;
      content: string;
      metadata: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      content: row.content,
      score: 1,
      source: SearchSource.VECTOR,
      metadata: JSON.parse(row.metadata || '{}'),
    }));
  }

  async add(documents: VectorDocument[]): Promise<void> {
    if (!documents.length) return;

    // Batch embed all documents that don't have pre-computed embeddings
    const needsEmbedding = documents.filter(d => !d.embedding);
    if (needsEmbedding.length > 0) {
      const embeddings = await this.embeddingService.embedBatch(
        needsEmbedding.map(d => d.content),
      );
      needsEmbedding.forEach((d, i) => { d.embedding = embeddings[i]; });
    }

    const insertStmt = this.db.prepare(`
      INSERT OR REPLACE INTO vector_documents
      (id, project_id, content, metadata, embedding, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const now = Date.now();

    for (const doc of documents) {
      insertStmt.run(
        doc.id,
        this.name,
        doc.content,
        JSON.stringify(doc.metadata || {}),
        Buffer.from(new Float32Array(doc.embedding!).buffer),
        now,
        now,
      );
    }
  }

  async delete(ids: string[]): Promise<void> {
    const stmt = this.db.prepare(`
      DELETE FROM vector_documents 
      WHERE id = ? AND project_id = ?
    `);
    
    for (const id of ids) {
      stmt.run(id, this.name);
    }
  }
}

