import { execFile } from 'child_process';
import fs from 'fs';
import { promisify } from 'util';
import type { GitFileChange, GitStatusInfo } from '../src/types/ide.ts';
import { requireWorkspaceRoot, resolveConfinedPath } from './workspaceService.ts';

const execFileAsync = promisify(execFile);

async function runGitArgs(
  args: string[],
  cwd: string,
  timeout = 12000,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, {
    cwd,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
}

function assertValidBranchName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\s~^:?*[\]\\]|\.\./.test(trimmed)) {
    throw new Error('Invalid branch name.');
  }
  return trimmed;
}

export async function getGitStatus(): Promise<GitStatusInfo> {
  const root = requireWorkspaceRoot();

  try {
    await runGitArgs(['--version'], root, 4000);
  } catch {
    return {
      isRepo: false,
      gitAvailable: false,
      branch: '',
      branches: [],
      ahead: 0,
      behind: 0,
      changes: [],
      error: 'Git CLI is not installed on this machine.',
    };
  }

  try {
    const inside = await runGitArgs(['rev-parse', '--is-inside-work-tree'], root);
    if (inside.stdout.trim() !== 'true') {
      return {
        isRepo: false,
        gitAvailable: true,
        branch: '',
        branches: [],
        ahead: 0,
        behind: 0,
        changes: [],
      };
    }
  } catch {
    return {
      isRepo: false,
      gitAvailable: true,
      branch: '',
      branches: [],
      ahead: 0,
      behind: 0,
      changes: [],
    };
  }

  let branch = 'HEAD';
  let ahead = 0;
  let behind = 0;
  const changes: GitFileChange[] = [];

  try {
    const { stdout } = await runGitArgs(['status', '--porcelain=v1', '-b'], root);
    const lines = stdout.split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      if (line.startsWith('## ')) {
        const header = line.slice(3).trim();
        const branchPart = header.split('...')[0] || 'HEAD';
        branch = branchPart.replace(/^No commits yet on\s+/i, '').trim() || 'HEAD';
        const aheadMatch = header.match(/ahead (\d+)/);
        const behindMatch = header.match(/behind (\d+)/);
        if (aheadMatch) ahead = Number(aheadMatch[1]);
        if (behindMatch) behind = Number(behindMatch[1]);
        continue;
      }

      if (line.length < 4) continue;
      const x = line[0];
      const y = line[1];
      let filePath = line.slice(3).trim();
      if (filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ').pop() || filePath;
      }
      if (filePath.startsWith('"') && filePath.endsWith('"')) {
        filePath = filePath.slice(1, -1);
      }

      const untracked = x === '?' && y === '?';
      const staged = !untracked && x !== ' ';
      const unstaged = !untracked && y !== ' ';
      const status = untracked ? '??' : `${x}${y}`.trim() || 'M';

      changes.push({
        path: filePath,
        status,
        staged,
        unstaged,
        untracked,
      });
    }
  } catch (err) {
    return {
      isRepo: true,
      gitAvailable: true,
      branch,
      branches: [],
      ahead,
      behind,
      changes: [],
      error: err instanceof Error ? err.message : 'Failed to inspect git status.',
    };
  }

  let branches: string[] = [];
  try {
    const { stdout } = await runGitArgs(['branch', '--format=%(refname:short)'], root);
    branches = stdout
      .split(/\r?\n/)
      .map((b) => b.trim())
      .filter(Boolean);
  } catch {
    // Ignore branch listing errors on empty repo
  }

  return {
    isRepo: true,
    gitAvailable: true,
    branch,
    branches,
    ahead,
    behind,
    changes,
  };
}

export async function initGitRepo(): Promise<GitStatusInfo> {
  const root = requireWorkspaceRoot();
  await runGitArgs(['init'], root);
  return getGitStatus();
}

export async function getGitDiff(relPath?: string, staged = false): Promise<string> {
  const root = requireWorkspaceRoot();
  const args = ['diff'];
  if (staged) args.push('--staged');
  if (relPath && relPath.trim()) {
    const full = resolveConfinedPath(relPath, root);
    const rel = fs.existsSync(full) || relPath.trim() ? relPath.trim().replace(/^[/\\]+/, '') : '';
    if (rel) {
      args.push('--', rel);
    }
  }
  const { stdout } = await runGitArgs(args, root);
  return stdout;
}

export async function stageGitFiles(paths?: string[]): Promise<GitStatusInfo> {
  const root = requireWorkspaceRoot();
  if (!paths || paths.length === 0) {
    await runGitArgs(['add', '-A'], root);
    return getGitStatus();
  }
  const cleanPaths = paths.map((p) => {
    resolveConfinedPath(p, root);
    return p.trim().replace(/^[/\\]+/, '');
  });
  await runGitArgs(['add', '--', ...cleanPaths], root);
  return getGitStatus();
}

export async function unstageGitFiles(paths?: string[]): Promise<GitStatusInfo> {
  const root = requireWorkspaceRoot();
  if (!paths || paths.length === 0) {
    await runGitArgs(['reset', 'HEAD'], root).catch(async () => {
      await runGitArgs(['rm', '--cached', '-r', '.'], root).catch(() => {});
    });
    return getGitStatus();
  }
  const cleanPaths = paths.map((p) => {
    resolveConfinedPath(p, root);
    return p.trim().replace(/^[/\\]+/, '');
  });
  await runGitArgs(['restore', '--staged', '--', ...cleanPaths], root).catch(async () => {
    await runGitArgs(['reset', 'HEAD', '--', ...cleanPaths], root);
  });
  return getGitStatus();
}

export async function discardGitFile(relPath: string, untracked = false): Promise<GitStatusInfo> {
  const root = requireWorkspaceRoot();
  const full = resolveConfinedPath(relPath, root);
  const clean = relPath.trim().replace(/^[/\\]+/, '');
  if (untracked) {
    if (fs.existsSync(full)) {
      fs.rmSync(full, { recursive: true, force: true });
    }
  } else {
    await runGitArgs(['checkout', '--', clean], root);
  }
  return getGitStatus();
}

export async function checkoutGitBranch(branch: string, create = false): Promise<GitStatusInfo> {
  const root = requireWorkspaceRoot();
  const cleanBranch = assertValidBranchName(branch);
  const args = create ? ['checkout', '-b', cleanBranch] : ['checkout', cleanBranch];
  await runGitArgs(args, root);
  return getGitStatus();
}

export async function commitGitChanges(message: string): Promise<{ status: GitStatusInfo; output: string }> {
  const root = requireWorkspaceRoot();
  const trimmed = message.trim();
  if (!trimmed) {
    throw new Error('Commit message cannot be empty.');
  }
  const { stdout, stderr } = await runGitArgs(['commit', '-m', trimmed], root);
  const status = await getGitStatus();
  return { status, output: (stdout || stderr || 'Committed').trim() };
}

export async function generateCommitMessageWithOllama(
  ollamaUrl: string,
  model: string,
): Promise<string> {
  const root = requireWorkspaceRoot();
  let diffText = await getGitDiff(undefined, true);
  if (!diffText.trim()) {
    diffText = await getGitDiff(undefined, false);
  }
  if (!diffText.trim()) {
    const status = await getGitStatus();
    if (status.changes.length === 0) {
      throw new Error('No modified or staged changes to summarize.');
    }
    diffText = `Changed files:\n${status.changes.map((c) => `${c.status} ${c.path}`).join('\n')}`;
  }

  const clipped = diffText.slice(0, 6000);
  const res = await fetch(`${ollamaUrl.replace(/\/+$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      messages: [
        {
          role: 'system',
          content:
            'Write a concise conventional git commit message (1 summary line <= 72 chars, optional blank line + short bullet body). Output ONLY the commit message text with no quotes or markdown fences.',
        },
        {
          role: 'user',
          content: `Generate a commit message for these changes:\n\n${clipped}`,
        },
      ],
      options: { temperature: 0.2, num_ctx: 8192 },
    }),
    signal: AbortSignal.timeout(20000),
  });

  if (!res.ok) {
    throw new Error(`Ollama returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as { message?: { content?: string } };
  const msg = (data.message?.content || '').trim().replace(/^```[\w]*\n?|```$/g, '').trim();
  if (!msg) {
    throw new Error('Model returned an empty commit message.');
  }
  return msg;
}
