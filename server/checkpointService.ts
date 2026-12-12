import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { CheckpointFileEntry, TurnCheckpoint } from '../src/types/ide.ts';
import { getWorkspaceRoot, resolveConfinedPath } from './workspaceService.ts';

const MAX_CHECKPOINTS = 25;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;

function getCheckpointsMetaPath(root: string): string {
  return path.join(root, '.forgecode', 'checkpoints.json');
}

function getSnapshotsDir(root: string): string {
  return path.join(root, '.forgecode', 'snapshots');
}

function readCheckpointsFile(root: string): TurnCheckpoint[] {
  const metaPath = getCheckpointsMetaPath(root);
  if (!fs.existsSync(metaPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as TurnCheckpoint[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeCheckpointsFile(root: string, checkpoints: TurnCheckpoint[]): void {
  const metaPath = getCheckpointsMetaPath(root);
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  const trimmed = checkpoints.slice(0, MAX_CHECKPOINTS);

  // Prune snapshot files no longer referenced by retained checkpoints
  const snapshotsDir = getSnapshotsDir(root);
  if (fs.existsSync(snapshotsDir)) {
    const activeSnaps = new Set<string>();
    for (const cp of trimmed) {
      for (const f of cp.files) {
        if (f.snapshotFile) activeSnaps.add(f.snapshotFile);
      }
    }
    try {
      for (const file of fs.readdirSync(snapshotsDir)) {
        if (!activeSnaps.has(file)) {
          fs.rmSync(path.join(snapshotsDir, file), { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  fs.writeFileSync(metaPath, JSON.stringify(trimmed, null, 2), 'utf-8');
}

export function listCheckpoints(workspaceRoot?: string | null): TurnCheckpoint[] {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root || !fs.existsSync(root)) return [];
  return readCheckpointsFile(root);
}

export function createTurnCheckpoint(promptSummary: string, workspaceRoot?: string | null): TurnCheckpoint | null {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root) return null;

  const checkpoint: TurnCheckpoint = {
    id: `cp-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    promptSummary: promptSummary.trim().slice(0, 120) || 'Agent turn',
    createdAt: Date.now(),
    restoredAt: null,
    files: [],
  };

  const list = readCheckpointsFile(root);
  list.unshift(checkpoint);
  writeCheckpointsFile(root, list);
  return checkpoint;
}

export function recordFileSnapshotBeforeChange(
  checkpointId: string,
  relPathRaw: string,
  action: 'create' | 'modify' | 'delete',
  workspaceRoot?: string | null,
): TurnCheckpoint | null {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root || !checkpointId) return null;

  const list = readCheckpointsFile(root);
  const cp = list.find((c) => c.id === checkpointId);
  if (!cp) return null;

  const fullPath = resolveConfinedPath(relPathRaw, root);
  const relPath = path.relative(root, fullPath).split(path.sep).join('/');

  // Already captured pre-turn state for this file in this checkpoint
  if (cp.files.some((f) => f.path === relPath)) {
    return cp;
  }

  const existed = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile();
  let snapshotFile: string | null = null;

  if (existed) {
    const stat = fs.statSync(fullPath);
    if (stat.size <= MAX_SNAPSHOT_BYTES) {
      const snapsDir = getSnapshotsDir(root);
      fs.mkdirSync(snapsDir, { recursive: true });
      snapshotFile = `${checkpointId}-${crypto.createHash('sha1').update(relPath).digest('hex').slice(0, 12)}.snap`;
      fs.copyFileSync(fullPath, path.join(snapsDir, snapshotFile));
    }
  }

  const entry: CheckpointFileEntry = {
    path: relPath,
    existedBefore: existed,
    snapshotFile,
    lastAction: action,
  };
  cp.files.push(entry);
  writeCheckpointsFile(root, list);
  return cp;
}

export function restoreTurnCheckpoint(
  checkpointId: string,
  workspaceRoot?: string | null,
): {
  checkpoint: TurnCheckpoint;
  restoredFiles: Array<{ path: string; existed: boolean; content: string }>;
} {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root) {
    throw new Error('No workspace is open.');
  }

  const list = readCheckpointsFile(root);
  const cp = list.find((c) => c.id === checkpointId);
  if (!cp) {
    throw new Error('Checkpoint not found.');
  }

  const snapsDir = getSnapshotsDir(root);
  const restoredFiles: Array<{ path: string; existed: boolean; content: string }> = [];

  for (const entry of cp.files) {
    const target = resolveConfinedPath(entry.path, root);
    if (!entry.existedBefore) {
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      restoredFiles.push({ path: entry.path, existed: false, content: '' });
    } else if (entry.snapshotFile) {
      const snapPath = path.join(snapsDir, entry.snapshotFile);
      if (fs.existsSync(snapPath)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(snapPath, target);
        let content = '';
        try {
          content = fs.readFileSync(target, 'utf-8');
        } catch {
          content = '';
        }
        restoredFiles.push({ path: entry.path, existed: true, content });
      }
    }
  }

  cp.restoredAt = Date.now();
  writeCheckpointsFile(root, list);
  return { checkpoint: cp, restoredFiles };
}
