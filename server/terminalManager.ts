import crypto from 'crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import os from 'os';
import type { BackgroundProcessInfo } from '../src/types/ide.ts';
import { getWorkspaceRoot } from './workspaceService.ts';

interface ActiveInteractiveProcess {
  id: string;
  child: ChildProcessWithoutNullStreams;
}

interface ManagedBackgroundProcess {
  id: string;
  command: string;
  cwd: string;
  running: boolean;
  exitCode: number | null;
  startedAt: number;
  logs: string;
  detectedUrls: string[];
  child: ChildProcessWithoutNullStreams | null;
}

const activeInteractive = new Map<string, ActiveInteractiveProcess>();
const backgroundProcesses = new Map<string, ManagedBackgroundProcess>();
const MAX_BG_LOG_CHARS = 64 * 1024;
const MAX_BG_HISTORY = 12;

function extractLocalhostUrls(text: string, existing: string[]): string[] {
  const found = new Set<string>(existing);
  const regex = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})\b[^\s"'`)]*/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const port = Number(match[1]);
    if (port >= 1 && port <= 65535) {
      const normalized = match[0].replace('0.0.0.0', 'localhost');
      found.add(normalized);
    }
  }
  return Array.from(found).slice(0, 5);
}

function spawnShell(command: string, cwd: string): ChildProcessWithoutNullStreams {
  const isWin = process.platform === 'win32';
  return isWin
    ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        cwd,
        windowsHide: true,
      })
    : spawn('sh', ['-c', command], { cwd });
}

export async function runInteractiveStreamCommand(
  command: string,
  cwd: string = getWorkspaceRoot() || os.homedir(),
  onEvent: (ev:
    | { type: 'start'; processId: string; cwd: string }
    | { type: 'stdout'; chunk: string }
    | { type: 'stderr'; chunk: string }
    | { type: 'exit'; exitCode: number | null; durationMs: number }
    | { type: 'error'; message: string }) => void,
  abortSignal?: AbortSignal,
  timeoutMs = 180000,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; durationMs: number }> {
  const started = Date.now();
  const processId = `proc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

  return new Promise((resolve) => {
    const child = spawnShell(command, cwd);
    activeInteractive.set(processId, { id: processId, child });
    onEvent({ type: 'start', processId, cwd });

    let stdout = '';
    let stderr = '';
    const maxBytes = 128 * 1024;
    let settled = false;

    const killChild = () => {
      try {
        if (!child.killed) {
          child.kill('SIGTERM');
          setTimeout(() => {
            try {
              if (!child.killed) child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 500);
        }
      } catch {
        // ignore
      }
    };

    const cleanup = () => {
      activeInteractive.delete(processId);
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      const durationMs = Date.now() - started;
      const cancelNote = '\n[Process stopped by user]';
      stderr = `${stderr}${cancelNote}`.trim().slice(0, maxBytes);
      onEvent({ type: 'stderr', chunk: cancelNote });
      onEvent({ type: 'exit', exitCode: 130, durationMs });
      resolve({ stdout, stderr, exitCode: 130, durationMs });
    };

    if (abortSignal?.aborted) {
      onAbort();
      return;
    }
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        killChild();
        const timeoutMsg = `\nCommand timed out after ${Math.round(timeoutMs / 1000)}s. Use "Run in Background" for long-running servers.`;
        stderr = `${stderr}${timeoutMsg}`.trim().slice(0, maxBytes);
        onEvent({ type: 'stderr', chunk: timeoutMsg });
        const durationMs = Date.now() - started;
        onEvent({ type: 'exit', exitCode: 124, durationMs });
        resolve({ stdout, stderr, exitCode: 124, durationMs });
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      if (stdout.length < maxBytes) {
        stdout += text;
      }
      onEvent({ type: 'stdout', chunk: text });
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      if (stderr.length < maxBytes) {
        stderr += text;
      }
      onEvent({ type: 'stderr', chunk: text });
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const durationMs = Date.now() - started;
      onEvent({ type: 'error', message: err.message });
      onEvent({ type: 'exit', exitCode: 1, durationMs });
      resolve({ stdout, stderr: err.message, exitCode: 1, durationMs });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const durationMs = Date.now() - started;
      onEvent({ type: 'exit', exitCode: code, durationMs });
      resolve({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode: code, durationMs });
    });
  });
}

export function writeStdinToProcess(processId: string, input: string): boolean {
  const proc = activeInteractive.get(processId);
  if (!proc || !proc.child.stdin.writable) {
    return false;
  }
  proc.child.stdin.write(input);
  return true;
}

export function listBackgroundProcesses(): BackgroundProcessInfo[] {
  return Array.from(backgroundProcesses.values())
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((p) => ({
      id: p.id,
      command: p.command,
      cwd: p.cwd,
      running: p.running,
      exitCode: p.exitCode,
      startedAt: p.startedAt,
      detectedUrls: p.detectedUrls,
      logsTail: p.logs.slice(-6000),
    }));
}

export function startBackgroundProcess(
  command: string,
  cwd: string = getWorkspaceRoot() || os.homedir(),
): BackgroundProcessInfo {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error('Command cannot be empty.');
  }

  // Prune oldest stopped processes if limit exceeded
  const all = Array.from(backgroundProcesses.values()).sort((a, b) => b.startedAt - a.startedAt);
  if (all.length >= MAX_BG_HISTORY) {
    for (const old of all.slice(MAX_BG_HISTORY - 1)) {
      if (!old.running) {
        backgroundProcesses.delete(old.id);
      }
    }
  }

  const id = `bg-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const child = spawnShell(trimmed, cwd);

  const record: ManagedBackgroundProcess = {
    id,
    command: trimmed,
    cwd,
    running: true,
    exitCode: null,
    startedAt: Date.now(),
    logs: '',
    detectedUrls: [],
    child,
  };
  backgroundProcesses.set(id, record);

  const appendLog = (chunk: string) => {
    record.logs = (record.logs + chunk).slice(-MAX_BG_LOG_CHARS);
    record.detectedUrls = extractLocalhostUrls(chunk, record.detectedUrls);
  };

  child.stdout.on('data', (chunk: Buffer) => appendLog(chunk.toString('utf-8')));
  child.stderr.on('data', (chunk: Buffer) => appendLog(chunk.toString('utf-8')));

  child.on('error', (err) => {
    appendLog(`\n[Process error: ${err.message}]\n`);
    record.running = false;
    record.exitCode = 1;
    record.child = null;
  });

  child.on('close', (code) => {
    record.running = false;
    record.exitCode = code;
    record.child = null;
    appendLog(`\n[Exited with code ${code ?? '?'}]\n`);
  });

  return {
    id: record.id,
    command: record.command,
    cwd: record.cwd,
    running: record.running,
    exitCode: record.exitCode,
    startedAt: record.startedAt,
    detectedUrls: record.detectedUrls,
    logsTail: record.logs,
  };
}

export function stopBackgroundProcess(id: string): BackgroundProcessInfo {
  const record = backgroundProcesses.get(id);
  if (!record) {
    throw new Error('Background process not found.');
  }
  if (record.child && !record.child.killed) {
    try {
      record.child.kill('SIGTERM');
      setTimeout(() => {
        try {
          if (record.child && !record.child.killed) {
            record.child.kill('SIGKILL');
          }
        } catch {
          // ignore
        }
      }, 600);
    } catch {
      // ignore
    }
  }
  record.running = false;
  return {
    id: record.id,
    command: record.command,
    cwd: record.cwd,
    running: record.running,
    exitCode: record.exitCode,
    startedAt: record.startedAt,
    detectedUrls: record.detectedUrls,
    logsTail: record.logs.slice(-6000),
  };
}

export function clearStoppedBackgroundProcesses(): BackgroundProcessInfo[] {
  for (const [id, proc] of backgroundProcesses.entries()) {
    if (!proc.running) {
      backgroundProcesses.delete(id);
    }
  }
  return listBackgroundProcesses();
}
