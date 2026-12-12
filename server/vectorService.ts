import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as lancedb from '@lancedb/lancedb';
import type { VectorChunkHit, VectorIndexStats } from '../src/types/ide.ts';
import { getWorkspaceRoot, listAllCodeFilePaths, readFileSafe } from './workspaceService.ts';

const TABLE_NAME = 'code_chunks';
const FALLBACK_DIMS = 384;
const EMBED_CONCURRENCY = 4;

interface LanceChunkRow {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
  vector: number[];
  [key: string]: unknown;
}

const indexMetadataByWorkspace = new Map<string, VectorIndexStats>();

function computeLocalDeterministicVector(text: string): number[] {
  const vec = new Array<number>(FALLBACK_DIMS).fill(0);
  const normalized = text.toLowerCase();

  const tokens = normalized.split(/[^a-z0-9_]+/).filter((t) => t.length >= 2);
  for (const token of tokens) {
    let h = 2166136261;
    for (let i = 0; i < token.length; i += 1) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % FALLBACK_DIMS;
    vec[idx] += 2.0;

    for (let j = 0; j <= token.length - 3; j += 1) {
      const tri = token.slice(j, j + 3);
      let th = 5381;
      for (let k = 0; k < tri.length; k += 1) {
        th = (th * 33) ^ tri.charCodeAt(k);
      }
      vec[Math.abs(th) % FALLBACK_DIMS] += 0.6;
    }
  }

  let norm = 0;
  for (let i = 0; i < FALLBACK_DIMS; i += 1) {
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < FALLBACK_DIMS; i += 1) {
    vec[i] = vec[i] / norm;
  }
  return vec;
}

async function fetchOllamaEmbedding(
  text: string,
  ollamaUrl: string,
  embeddingModel: string,
): Promise<number[] | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`${ollamaUrl.replace(/\/+$/, '')}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: embeddingModel, prompt: text }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as { embedding?: number[] };
    if (Array.isArray(data.embedding) && data.embedding.length > 0) {
      return data.embedding;
    }
    return null;
  } catch {
    return null;
  }
}

function chunkFileContent(filePath: string, content: string): Array<{
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
}> {
  const lines = content.split(/\r?\n/);
  const chunkSize = 40;
  const overlap = 8;
  const chunks: Array<{
    id: string;
    filePath: string;
    startLine: number;
    endLine: number;
    content: string;
  }> = [];

  if (lines.length === 0) {
    return chunks;
  }

  let start = 0;
  let idx = 0;
  while (start < lines.length) {
    const end = Math.min(lines.length, start + chunkSize);
    const slice = lines.slice(start, end).join('\n').trim();
    if (slice.length > 0) {
      chunks.push({
        id: `${filePath}:${start + 1}-${end}:${idx}`,
        filePath,
        startLine: start + 1,
        endLine: end,
        content: `// File: ${filePath} (lines ${start + 1}-${end})\n${slice}`,
      });
      idx += 1;
    }
    if (end >= lines.length) {
      break;
    }
    start += chunkSize - overlap;
  }

  return chunks;
}

function getDbDirectory(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.forgecode', 'lancedb');
}

function getStatsFilePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.forgecode', 'lancedb-stats.json');
}

function getHashesFilePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.forgecode', 'vector-hashes.json');
}

function hashContent(content: string): string {
  return crypto.createHash('sha1').update(content).digest('hex');
}

function loadHashes(workspaceRoot: string): Record<string, string> {
  try {
    const file = getHashesFilePath(workspaceRoot);
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, string>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveHashes(workspaceRoot: string, hashes: Record<string, string>): void {
  try {
    const file = getHashesFilePath(workspaceRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(hashes, null, 2), 'utf-8');
  } catch {
    // Non-fatal
  }
}

function loadPersistedStats(workspaceRoot: string): VectorIndexStats | null {
  try {
    const file = getStatsFilePath(workspaceRoot);
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw) as VectorIndexStats;
    if (typeof parsed.indexed === 'boolean' && typeof parsed.chunkCount === 'number') {
      indexMetadataByWorkspace.set(workspaceRoot, parsed);
      return parsed;
    }
  } catch {
    // Ignore malformed persisted stats
  }
  return null;
}

function savePersistedStats(workspaceRoot: string, stats: VectorIndexStats): void {
  try {
    const file = getStatsFilePath(workspaceRoot);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(stats, null, 2), 'utf-8');
  } catch {
    // Non-fatal
  }
}

export function getVectorStats(embeddingModel = 'nomic-embed-text'): VectorIndexStats {
  const root = getWorkspaceRoot();
  if (!root) {
    return {
      indexed: false,
      fileCount: 0,
      chunkCount: 0,
      embeddingModel,
      embeddingMode: 'local-lexical',
      lastIndexedAt: null,
      dbPath: '.forgecode/lancedb',
    };
  }
  const cached = indexMetadataByWorkspace.get(root) || loadPersistedStats(root);
  if (cached) {
    return cached;
  }
  const dbPath = getDbDirectory(root);
  return {
    indexed: false,
    fileCount: 0,
    chunkCount: 0,
    embeddingModel,
    embeddingMode: 'local-lexical',
    lastIndexedAt: null,
    dbPath,
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return results;
}

export async function indexWorkspaceToLanceDB(
  ollamaUrl: string,
  embeddingModel = 'nomic-embed-text',
): Promise<VectorIndexStats> {
  const root = getWorkspaceRoot();
  if (!root) {
    throw new Error('Open a local project folder first before indexing with LanceDB.');
  }
  const dbPath = getDbDirectory(root);
  fs.mkdirSync(dbPath, { recursive: true });

  const filePaths = listAllCodeFilePaths(root);
  const rawChunks: Array<{
    id: string;
    filePath: string;
    startLine: number;
    endLine: number;
    content: string;
  }> = [];

  const hashes: Record<string, string> = {};
  for (const relPath of filePaths) {
    try {
      const { content } = readFileSafe(relPath);
      hashes[relPath] = hashContent(content);
      rawChunks.push(...chunkFileContent(relPath, content));
    } catch {
      // Skip unreadable files
    }
  }

  let usingOllama = false;
  let expectedDims = FALLBACK_DIMS;
  if (rawChunks.length > 0) {
    const probe = await fetchOllamaEmbedding(rawChunks[0].content, ollamaUrl, embeddingModel);
    if (probe && probe.length > 0) {
      usingOllama = true;
      expectedDims = probe.length;
    }
  }

  let ollamaVectors: Array<number[] | null> = [];
  if (usingOllama) {
    ollamaVectors = await mapWithConcurrency(rawChunks, EMBED_CONCURRENCY, (chunk) =>
      fetchOllamaEmbedding(chunk.content, ollamaUrl, embeddingModel),
    );
    // Ensure consistent vector dimensions across every row in LanceDB
    const hasDimensionMismatchOrFailure = ollamaVectors.some(
      (v) => !v || v.length !== expectedDims,
    );
    if (hasDimensionMismatchOrFailure) {
      usingOllama = false;
      expectedDims = FALLBACK_DIMS;
    }
  }

  const rows: LanceChunkRow[] = rawChunks.map((chunk, idx) => ({
    id: chunk.id,
    filePath: chunk.filePath,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    content: chunk.content,
    vector: usingOllama
      ? (ollamaVectors[idx] as number[])
      : computeLocalDeterministicVector(chunk.content),
  }));

  const db = await lancedb.connect(dbPath);
  const existingTables = await db.tableNames();
  if (existingTables.includes(TABLE_NAME)) {
    await db.dropTable(TABLE_NAME);
  }

  if (rows.length > 0) {
    await db.createTable(TABLE_NAME, rows);
  }

  const stats: VectorIndexStats = {
    indexed: true,
    fileCount: filePaths.length,
    chunkCount: rows.length,
    embeddingModel,
    embeddingMode: usingOllama ? 'ollama' : 'local-lexical',
    lastIndexedAt: Date.now(),
    dbPath,
  };

  indexMetadataByWorkspace.set(root, stats);
  savePersistedStats(root, stats);
  saveHashes(root, hashes);
  return stats;
}

export async function updateLanceDBIncremental(
  changedPaths: string[],
  deletedPaths: string[],
  ollamaUrl: string,
  embeddingModel = 'nomic-embed-text',
): Promise<VectorIndexStats> {
  const root = getWorkspaceRoot();
  if (!root) return getVectorStats(embeddingModel);

  const currentStats = getVectorStats(embeddingModel);
  const dbPath = getDbDirectory(root);
  if (!currentStats.indexed || !fs.existsSync(dbPath)) {
    return indexWorkspaceToLanceDB(ollamaUrl, embeddingModel);
  }

  const hashes = loadHashes(root);
  const actualChanged: string[] = [];
  const rawChunks: Array<{
    id: string;
    filePath: string;
    startLine: number;
    endLine: number;
    content: string;
  }> = [];

  for (const relPath of changedPaths) {
    try {
      const { content } = readFileSafe(relPath);
      const nextHash = hashContent(content);
      if (hashes[relPath] !== nextHash) {
        hashes[relPath] = nextHash;
        actualChanged.push(relPath);
        rawChunks.push(...chunkFileContent(relPath, content));
      }
    } catch {
      // File may have been deleted right after change event
    }
  }

  const actualDeleted = deletedPaths.filter((p) => p in hashes);
  for (const relPath of actualDeleted) {
    delete hashes[relPath];
  }

  if (actualChanged.length === 0 && actualDeleted.length === 0) {
    return currentStats;
  }

  try {
    const db = await lancedb.connect(dbPath);
    const tableNames = await db.tableNames();
    if (!tableNames.includes(TABLE_NAME)) {
      return indexWorkspaceToLanceDB(ollamaUrl, embeddingModel);
    }
    const table = await db.openTable(TABLE_NAME);

    const pathsToRemove = [...actualChanged, ...actualDeleted];
    for (const relPath of pathsToRemove) {
      const escaped = relPath.replace(/'/g, "''");
      await table.delete(`"filePath" = '${escaped}'`).catch(async () => {
        await table.delete(`filePath = '${escaped}'`);
      });
    }

    if (rawChunks.length > 0) {
      let usingOllama = currentStats.embeddingMode === 'ollama';
      let ollamaVectors: Array<number[] | null> = [];
      if (usingOllama) {
        ollamaVectors = await mapWithConcurrency(rawChunks, EMBED_CONCURRENCY, (chunk) =>
          fetchOllamaEmbedding(chunk.content, ollamaUrl, embeddingModel),
        );
        if (ollamaVectors.some((v) => !v || v.length === 0)) {
          // Mode changed or embedding failed -> full rebuild keeps vector dimensions consistent
          return indexWorkspaceToLanceDB(ollamaUrl, embeddingModel);
        }
      }

      const newRows: LanceChunkRow[] = rawChunks.map((chunk, idx) => ({
        id: chunk.id,
        filePath: chunk.filePath,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        content: chunk.content,
        vector: usingOllama
          ? (ollamaVectors[idx] as number[])
          : computeLocalDeterministicVector(chunk.content),
      }));

      await table.add(newRows);
    }

    const totalRows = await table.countRows();
    const nextStats: VectorIndexStats = {
      ...currentStats,
      indexed: true,
      fileCount: Object.keys(hashes).length,
      chunkCount: totalRows,
      lastIndexedAt: Date.now(),
    };
    indexMetadataByWorkspace.set(root, nextStats);
    savePersistedStats(root, nextStats);
    saveHashes(root, hashes);
    return nextStats;
  } catch {
    return indexWorkspaceToLanceDB(ollamaUrl, embeddingModel);
  }
}

export async function queryLanceDB(
  queryText: string,
  ollamaUrl: string,
  embeddingModel = 'nomic-embed-text',
  limit = 6,
): Promise<{ hits: VectorChunkHit[]; stats: VectorIndexStats }> {
  const root = getWorkspaceRoot();
  if (!root) {
    return { hits: [], stats: getVectorStats(embeddingModel) };
  }
  const dbPath = getDbDirectory(root);
  let stats = getVectorStats(embeddingModel);

  if (!stats.indexed && !fs.existsSync(dbPath)) {
    stats = await indexWorkspaceToLanceDB(ollamaUrl, embeddingModel);
  }

  const db = await lancedb.connect(dbPath);
  const tableNames = await db.tableNames();
  if (!tableNames.includes(TABLE_NAME)) {
    return { hits: [], stats };
  }

  const table = await db.openTable(TABLE_NAME);
  let queryVector: number[] | null = null;
  if (stats.embeddingMode === 'ollama') {
    queryVector = await fetchOllamaEmbedding(queryText, ollamaUrl, embeddingModel);
    if (!queryVector) {
      // Table has Ollama-sized vectors, cannot safely query with 384-dim lexical vector
      return { hits: [], stats };
    }
  } else {
    queryVector = computeLocalDeterministicVector(queryText);
  }

  const results = await table.vectorSearch(queryVector).limit(limit).toArray();
  const hits: VectorChunkHit[] = results.map((row) => {
    const distance = typeof row._distance === 'number' ? row._distance : 1;
    const similarity = Math.max(0, Math.min(1, 1 / (1 + distance)));
    return {
      id: String(row.id),
      filePath: String(row.filePath),
      startLine: Number(row.startLine),
      endLine: Number(row.endLine),
      content: String(row.content).replace(/^\/\/ File: .*?\n/, ''),
      score: Number(similarity.toFixed(3)),
    };
  });

  return { hits, stats };
}
