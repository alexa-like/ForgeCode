import fs from 'fs';
import path from 'path';
import { getFileTree, getWorkspaceInfo, getWorkspaceRoot, isTextCodeFile } from './workspaceService.ts';
import { getVectorStats, updateLanceDBIncremental } from './vectorService.ts';

type WorkspaceListener = (event: {
  type: 'workspace_fs_changed';
  changedPaths: string[];
  deletedPaths: string[];
  info: ReturnType<typeof getWorkspaceInfo>;
  tree: ReturnType<typeof getFileTree>['tree'];
  vectorStats?: ReturnType<typeof getVectorStats>;
}) => void;

let activeWatcher: fs.FSWatcher | null = null;
let watchedRoot: string | null = null;
let debounceTimer: NodeJS.Timeout | null = null;
const pendingChanged = new Set<string>();
const pendingDeleted = new Set<string>();
const listeners = new Set<WorkspaceListener>();

let activeOllamaUrl = 'http://127.0.0.1:11434';
let activeEmbeddingModel = 'nomic-embed-text';

const IGNORED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.forgecode',
  'target',
  '.next',
  '.turbo',
  'build',
]);

export function configureWatcherVectorSettings(ollamaUrl: string, embeddingModel: string): void {
  if (ollamaUrl) activeOllamaUrl = ollamaUrl;
  if (embeddingModel) activeEmbeddingModel = embeddingModel;
}

function shouldIgnoreRelPath(relPath: string): boolean {
  const parts = relPath.split(/[\\/]/).filter(Boolean);
  return parts.some((p) => IGNORED_SEGMENTS.has(p));
}

async function flushChanges(): Promise<void> {
  const root = watchedRoot;
  if (!root || root !== getWorkspaceRoot()) return;

  const changed = Array.from(pendingChanged);
  const deleted = Array.from(pendingDeleted);
  pendingChanged.clear();
  pendingDeleted.clear();

  if (changed.length === 0 && deleted.length === 0) return;

  let nextVectorStats = getVectorStats(activeEmbeddingModel);
  if (nextVectorStats.indexed) {
    const codeChanged = changed.filter((p) => isTextCodeFile(p));
    const codeDeleted = deleted.filter((p) => isTextCodeFile(p));
    if (codeChanged.length > 0 || codeDeleted.length > 0) {
      try {
        nextVectorStats = await updateLanceDBIncremental(
          codeChanged,
          codeDeleted,
          activeOllamaUrl,
          activeEmbeddingModel,
        );
      } catch {
        // Non-fatal incremental vector update failure
      }
    }
  }

  const info = getWorkspaceInfo();
  const { tree } = getFileTree();
  const payload = {
    type: 'workspace_fs_changed' as const,
    changedPaths: changed,
    deletedPaths: deleted,
    info,
    tree,
    vectorStats: nextVectorStats,
  };

  for (const listener of listeners) {
    try {
      listener(payload);
    } catch {
      // Ignore closed listeners
    }
  }
}

export function ensureWorkspaceWatcher(): void {
  const root = getWorkspaceRoot();
  if (root === watchedRoot && activeWatcher) return;

  if (activeWatcher) {
    try {
      activeWatcher.close();
    } catch {
      // ignore
    }
    activeWatcher = null;
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  pendingChanged.clear();
  pendingDeleted.clear();
  watchedRoot = root;

  if (!root || !fs.existsSync(root)) return;

  try {
    activeWatcher = fs.watch(root, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      const rel = String(filename).split(path.sep).join('/');
      if (!rel || shouldIgnoreRelPath(rel)) return;

      const full = path.join(root, rel);
      try {
        if (fs.existsSync(full)) {
          if (fs.statSync(full).isFile()) {
            pendingChanged.add(rel);
            pendingDeleted.delete(rel);
          }
        } else {
          pendingDeleted.add(rel);
          pendingChanged.delete(rel);
        }
      } catch {
        pendingDeleted.add(rel);
      }

      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void flushChanges();
      }, 450);
    });
  } catch {
    // Some containers/filesystems may limit recursive watch; fail gracefully
  }
}

export function subscribeWorkspaceEvents(listener: WorkspaceListener): () => void {
  listeners.add(listener);
  ensureWorkspaceWatcher();
  return () => {
    listeners.delete(listener);
  };
}
