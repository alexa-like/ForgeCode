import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FileNode, WorkspaceInfo } from '../src/types/ide.js';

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
  currentWorkspaceRoot = resolved;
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
      ? parentDir
      : path.join(os.homedir(), 'ForgeProjects');

  const targetDir = path.join(baseDir, cleanName);
  fs.mkdirSync(targetDir, { recursive: true });
  setWorkspaceRoot(targetDir);
  return { info: getWorkspaceInfo(), tree: getFileTree().tree };
}

export function createFolderSafe(relativePath: string): string {
  if (!currentWorkspaceRoot) {
    initWorkspaceProject('my-project');
  }
  const root = requireWorkspaceRoot();
  const target = resolveConfinedPath(relativePath, root);
  fs.mkdirSync(target, { recursive: true });
  return path.relative(root, target).split(path.sep).join('/');
}

export function resolveConfinedPath(relativePath: string, root?: string | null): string {
  const activeRoot = root ?? (currentWorkspaceRoot || initWorkspaceProject('my-project').info.rootPath);
  const cleanRel = relativePath.replace(/^[/\\]+/, '');
  const resolvedRoot = path.resolve(activeRoot);
  const resolvedTarget = path.resolve(resolvedRoot, cleanRel);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error('Access denied: path escapes workspace root.');
  }
  return resolvedTarget;
}

export function isTextCodeFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath);
  return TEXT_EXTENSIONS.has(ext) || base === 'Dockerfile' || base === '.gitignore';
}

function walkDirectory(dirPath: string, rootPath: string, stats: { fileCount: number }): FileNode[] {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const nodes: FileNode[] = [];

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    const relPath = path.relative(rootPath, fullPath).split(path.sep).join('/');

    if (entry.isDirectory()) {
      const children = walkDirectory(fullPath, rootPath, stats);
      nodes.push({
        name: entry.name,
        path: relPath,
        type: 'directory',
        children,
      });
    } else if (entry.isFile()) {
      stats.fileCount += 1;
      const fileStat = fs.statSync(fullPath);
      let lines: number | undefined;
      if (isTextCodeFile(entry.name) && fileStat.size < 512 * 1024) {
        const content = fs.readFileSync(fullPath, 'utf-8');
        lines = content.split(/\r?\n/).length;
      }
      nodes.push({
        name: entry.name,
        path: relPath,
        type: 'file',
        size: fileStat.size,
        lines,
      });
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
    const full = resolveConfinedPath(candidate, currentWorkspaceRoot);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      previewEntry = candidate;
      break;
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

export function listAllCodeFilePaths(dirPath?: string): string[] {
  const baseRoot = dirPath ?? currentWorkspaceRoot;
  if (!baseRoot || !fs.existsSync(baseRoot)) {
    return [];
  }
  const results: string[] = [];
  const entries = fs.readdirSync(baseRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(baseRoot, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAllCodeFilePaths(full));
    } else if (entry.isFile() && isTextCodeFile(entry.name) && currentWorkspaceRoot) {
      const stat = fs.statSync(full);
      if (stat.size <= 256 * 1024) {
        results.push(path.relative(currentWorkspaceRoot, full).split(path.sep).join('/'));
      }
    }
  }
  return results;
}
