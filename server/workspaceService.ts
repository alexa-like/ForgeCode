import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FileNode, WorkspaceInfo } from '../src/types/ide.ts';

let currentWorkspaceRoot: string | null = null;

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.forgecode',
  'target',
  '.next',
  '.turbo',
  'build',
]);

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.html', '.css', '.scss', '.md', '.txt',
  '.rs', '.toml', '.yml', '.yaml', '.py', '.sql', '.sh', '.env.example',
]);

export function getWorkspaceRoot(): string | null {
  return currentWorkspaceRoot;
}

export function requireWorkspaceRoot(): string {
  if (!currentWorkspaceRoot) {
    throw new Error('No project folder is currently open. Open a local folder first.');
  }
  return currentWorkspaceRoot;
}

export function setWorkspaceRoot(requestedPath: string): WorkspaceInfo {
  const trimmed = requestedPath.trim();
  if (!trimmed) {
    throw new Error('Workspace path cannot be empty.');
  }
  const resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Directory does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolved}`);
  }
  currentWorkspaceRoot = fs.realpathSync(resolved);
  return getWorkspaceInfo();
}

export function initWorkspaceProject(
  name: string,
  parentDir?: string,
): { info: WorkspaceInfo; tree: FileNode[] } {
  const cleanName =
    name
      .trim()
      .replace(/[^a-zA-Z0-9_.-]/g, '-')
      .replace(/^-+|-+$/g, '') || 'my-project';
  const baseDir =
    parentDir && fs.existsSync(parentDir)
      ? path.resolve(parentDir)
      : path.join(os.homedir(), 'ForgeProjects');

  const targetDir = path.join(baseDir, cleanName);
  fs.mkdirSync(targetDir, { recursive: true });
  setWorkspaceRoot(targetDir);
  return { info: getWorkspaceInfo(), tree: getFileTree().tree };
}

export function createFolderSafe(relativePath: string): string {
  const root = requireWorkspaceRoot();
  const target = resolveConfinedPath(relativePath, root);
  fs.mkdirSync(target, { recursive: true });
  return path.relative(root, target).split(path.sep).join('/');
}

function assertRealPathInsideRoot(candidatePath: string, realRoot: string): void {
  // Walk up until we find an existing path to resolve symlinks safely
  let probe = candidatePath;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      break;
    }
    probe = parent;
  }

  if (fs.existsSync(probe)) {
    const realExisting = fs.realpathSync(probe);
    if (
      realExisting !== realRoot &&
      !realExisting.startsWith(realRoot + path.sep)
    ) {
      throw new Error('Access denied: symlink target escapes workspace root.');
    }
  }
}

export function resolveConfinedPath(relativePath: string, root?: string | null): string {
  const activeRoot = root ?? requireWorkspaceRoot();
  const resolvedRoot = fs.existsSync(activeRoot)
    ? fs.realpathSync(path.resolve(activeRoot))
    : path.resolve(activeRoot);

  const trimmed = relativePath.trim();
  const resolvedTarget = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed.replace(/^[/\\]+/, ''));

  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error('Access denied: path escapes workspace root.');
  }

  assertRealPathInsideRoot(resolvedTarget, resolvedRoot);
  return resolvedTarget;
}

export function isTextCodeFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath);
  return TEXT_EXTENSIONS.has(ext) || base === 'Dockerfile' || base === '.gitignore';
}

function walkDirectory(dirPath: string, rootPath: string, stats: { fileCount: number }): FileNode[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const nodes: FileNode[] = [];

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    const relPath = path.relative(rootPath, fullPath).split(path.sep).join('/');

    // Skip symlinks that escape the workspace root
    if (entry.isSymbolicLink()) {
      try {
        const real = fs.realpathSync(fullPath);
        if (real !== rootPath && !real.startsWith(rootPath + path.sep)) {
          continue;
        }
      } catch {
        continue;
      }
    }

    try {
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        const children = walkDirectory(fullPath, rootPath, stats);
        nodes.push({
          name: entry.name,
          path: relPath,
          type: 'directory',
          children,
        });
      } else if (stat.isFile()) {
        stats.fileCount += 1;
        let lines: number | undefined;
        if (isTextCodeFile(entry.name) && stat.size < 512 * 1024) {
          try {
            const content = fs.readFileSync(fullPath, 'utf-8');
            lines = content.split(/\r?\n/).length;
          } catch {
            // Skip line counting for unreadable files
          }
        }
        nodes.push({
          name: entry.name,
          path: relPath,
          type: 'file',
          size: stat.size,
          lines,
        });
      }
    } catch {
      // Skip broken symlinks or permission-restricted entries
    }
  }

  nodes.sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === 'directory' ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  return nodes;
}

export function getFileTree(): { tree: FileNode[]; fileCount: number } {
  if (!currentWorkspaceRoot) {
    return { tree: [], fileCount: 0 };
  }
  const stats = { fileCount: 0 };
  const tree = walkDirectory(currentWorkspaceRoot, currentWorkspaceRoot, stats);
  return { tree, fileCount: stats.fileCount };
}

export function getWorkspaceInfo(): WorkspaceInfo {
  if (!currentWorkspaceRoot) {
    return {
      rootPath: '',
      name: 'No Project Open',
      hasWorkspace: false,
      fileCount: 0,
      hasHtmlPreview: false,
      previewEntry: null,
    };
  }

  const { fileCount } = getFileTree();
  const candidates = ['index.html', 'public/index.html', 'dist/index.html'];
  let previewEntry: string | null = null;
  for (const candidate of candidates) {
    try {
      const full = resolveConfinedPath(candidate, currentWorkspaceRoot);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        previewEntry = candidate;
        break;
      }
    } catch {
      // Skip invalid candidate
    }
  }

  return {
    rootPath: currentWorkspaceRoot,
    name: path.basename(currentWorkspaceRoot) || currentWorkspaceRoot,
    hasWorkspace: true,
    fileCount,
    hasHtmlPreview: previewEntry !== null,
    previewEntry,
  };
}

export function readFileSafe(relativePath: string): { path: string; content: string; size: number } {
  const target = resolveConfinedPath(relativePath);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new Error(`File not found: ${relativePath}`);
  }
  const content = fs.readFileSync(target, 'utf-8');
  const size = fs.statSync(target).size;
  return { path: relativePath, content, size };
}

export function writeFileSafe(relativePath: string, content: string): { path: string; size: number } {
  const target = resolveConfinedPath(relativePath);
  const parentDir = path.dirname(target);
  fs.mkdirSync(parentDir, { recursive: true });
  fs.writeFileSync(target, content, 'utf-8');
  const size = fs.statSync(target).size;
  return { path: relativePath, size };
}

export function deleteFileSafe(relativePath: string): void {
  const root = requireWorkspaceRoot();
  const target = resolveConfinedPath(relativePath, root);
  if (target === root) {
    throw new Error('Cannot delete workspace root.');
  }
  if (!fs.existsSync(target)) {
    throw new Error(`File not found: ${relativePath}`);
  }
  fs.rmSync(target, { recursive: true, force: true });
}

export function listAllCodeFilePaths(dirPath?: string, rootOverride?: string): string[] {
  const activeRoot = rootOverride ?? currentWorkspaceRoot;
  const baseRoot = dirPath ?? activeRoot;
  if (!baseRoot || !activeRoot || !fs.existsSync(baseRoot)) {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: string[] = [];
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(baseRoot, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        const real = fs.realpathSync(full);
        if (real !== activeRoot && !real.startsWith(activeRoot + path.sep)) {
          continue;
        }
      } catch {
        continue;
      }
    }
    try {
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        results.push(...listAllCodeFilePaths(full, activeRoot));
      } else if (stat.isFile() && isTextCodeFile(entry.name) && stat.size <= 256 * 1024) {
        results.push(path.relative(activeRoot, full).split(path.sep).join('/'));
      }
    } catch {
      // Skip unreadable entries
    }
  }
  return results;
}
