import fs from 'fs';
import path from 'path';
import * as lancedb from '@lancedb/lancedb';
import type { VectorChunkHit, VectorIndexStats } from '../src/types/ide.js';
import { getWorkspaceRoot, listAllCodeFilePaths, readFileSafe } from './workspaceService.js';

const TABLE_NAME = 'code_chunks';
const FALLBACK_DIMS = 384;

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

  // Word & identifier tokens
  const tokens = normalized.split(/[^a-z0-9_]+/).filter((t) => t.length >= 2);
  for (const token of tokens) {
    let h = 2166136261;
    for (let i = 0; i < token.length; i += 1) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % FALLBACK_DIMS;
    vec[idx] += 2.0;

    // Character trigrams for partial symbol matching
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
    const timer = setTimeout(() => controller.abort(), 3000);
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
  const cached = indexMetadataByWorkspace.get(root);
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

  for (const relPath of filePaths) {
    try {
      const { content } = readFileSafe(relPath);
      rawChunks.push(...chunkFileContent(relPath, content));
    } catch {
      // Skip unreadable files
    }
  }

  let usingOllama = false;
  if (rawChunks.length > 0) {
    const probe = await fetchOllamaEmbedding(rawChunks[0].content, ollamaUrl, embeddingModel);
    usingOllama = probe !== null;
  }

  const rows: LanceChunkRow[] = [];
  for (const chunk of rawChunks) {
    let vector: number[] | null = null;
    if (usingOllama) {
      vector = await fetchOllamaEmbedding(chunk.content, ollamaUrl, embeddingModel);
    }
    if (!vector) {
      vector = computeLocalDeterministicVector(chunk.content);
      usingOllama = false;
    }
    rows.push({
      id: chunk.id,
      filePath: chunk.filePath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      content: chunk.content,
      vector,
    });
  }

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
  return stats;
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
  }
  if (!queryVector) {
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

export async function updateLanceDBIncremental(
  changedPaths: string[],
  deletedPaths: string[],
  ollamaUrl: string,
  embeddingModel = 'nomic-embed-text',
): Promise<VectorIndexStats> {
  return indexWorkspaceToLanceDB(ollamaUrl, embeddingModel);
}

