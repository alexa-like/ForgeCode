import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import {
  query,
  type CanUseTool,
  type HookCallback,
  type PostToolUseHookInput,
  type PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentGateFeedback,
  AgentToolTrace,
  ContextUsageInfo,
  FileNode,
  OllamaModelInfo,
  OllamaStatus,
  TerminalCommandProposal,
  TerminalPermissionRules,
  TurnCheckpoint,
  VectorChunkHit,
  VerifyResult,
  WorkspaceInfo,
} from '../src/types/ide.ts';
import {
  createFolderSafe,
  deleteFileSafe,
  getFileTree,
  getWorkspaceInfo,
  getWorkspaceRoot,
  initWorkspaceProject,
  listAllCodeFilePaths,
  readFileSafe,
  readProjectRules,
  resolveConfinedPath,
  writeFileSafe,
} from './workspaceService.ts';
import { queryLanceDB } from './vectorService.ts';
import {
  createTurnCheckpoint,
  listCheckpoints,
  recordFileSnapshotBeforeChange,
} from './checkpointService.ts';
import {
  evaluateTerminalCommandPermission,
  normalizePermissionRules,
} from './permissionService.ts';
import { formatVerifyOutput, getVerifyConfig } from './verifyService.ts';

export type AgentSseEvent =
  | { type: 'mode'; label: string }
  | { type: 'rag_hits'; hits: VectorChunkHit[] }
  | { type: 'tool_trace'; trace: AgentToolTrace }
  | { type: 'text_delta'; delta: string }
  | { type: 'file_applied'; filePath: string; content: string; summary: string }
  | { type: 'terminal_proposal'; proposal: TerminalCommandProposal }
  | { type: 'workspace_updated'; info: WorkspaceInfo; tree: FileNode[] }
  | { type: 'checkpoint_updated'; checkpoint: TurnCheckpoint }
  | { type: 'verify_result'; result: VerifyResult }
  | { type: 'context_usage'; usage: ContextUsageInfo }
  | { type: 'context_compacted'; summary: string; beforeTokens: number; afterTokens: number }
  | { type: 'done' }
  | { type: 'error'; message: string };

const MAX_NATIVE_TURNS = 16;
const MAX_SDK_TURNS = 20;

export function validateLocalOllamaUrl(rawUrl: string): string {
  const trimmed = (rawUrl || 'http://127.0.0.1:11434').trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid Ollama base URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Ollama URL must use http or https.');
  }

  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  const isPrivateLan =
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host);

  if (!isLoopback && !isPrivateLan) {
    throw new Error(
      'Privacy guard: only local loopback or private LAN Ollama endpoints are permitted.',
    );
  }

  return `${parsed.protocol}//${parsed.host}`;
}

export async function streamTerminalCommand(
  command: string,
  cwd: string = getWorkspaceRoot() || os.homedir(),
  onEvent: (ev:
    | { type: 'start'; cwd: string }
    | { type: 'stdout'; chunk: string }
    | { type: 'stderr'; chunk: string }
    | { type: 'exit'; exitCode: number | null; durationMs: number }
    | { type: 'error'; message: string }) => void,
  abortSignal?: AbortSignal,
  timeoutMs = 120000,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; durationMs: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const child = isWin
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
          cwd,
          windowsHide: true,
        })
      : spawn('sh', ['-c', command], { cwd });

    onEvent({ type: 'start', cwd });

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

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
        abortSignal?.removeEventListener('abort', onAbort);
        killChild();
        const timeoutMsg = `\nCommand timed out after ${Math.round(timeoutMs / 1000)}s.`;
        stderr = `${stderr}${timeoutMsg}`.trim().slice(0, maxBytes);
        onEvent({ type: 'stderr', chunk: timeoutMsg });
        const durationMs = Date.now() - started;
        onEvent({ type: 'exit', exitCode: 124, durationMs });
        resolve({ stdout, stderr, exitCode: 124, durationMs });
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      if (stdout.length < maxBytes) {
        stdout += text;
      }
      onEvent({ type: 'stdout', chunk: text });
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      if (stderr.length < maxBytes) {
        stderr += text;
      }
      onEvent({ type: 'stderr', chunk: text });
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        const durationMs = Date.now() - started;
        onEvent({ type: 'error', message: err.message });
        onEvent({ type: 'exit', exitCode: 1, durationMs });
        resolve({ stdout, stderr: err.message, exitCode: 1, durationMs });
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        const durationMs = Date.now() - started;
        onEvent({ type: 'exit', exitCode: code, durationMs });
        resolve({
          stdout: stdout.slice(0, maxBytes),
          stderr: stderr.slice(0, maxBytes),
          exitCode: code,
          durationMs,
        });
      }
    });
  });
}

export async function runTerminalCommand(
  command: string,
  cwd: string = getWorkspaceRoot() || os.homedir(),
  timeoutMs = 30000,
  abortSignal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; durationMs: number }> {
  return streamTerminalCommand(command, cwd, () => {}, abortSignal, timeoutMs);
}

async function probeOllamaEndpoint(url: string): Promise<Response | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(`${url}/api/tags`, { signal: controller.signal });
    clearTimeout(timer);
    return res;
  } catch {
    return null;
  }
}

async function probeOllamaAnthropicMessagesSupport(baseUrl: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'ollama',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({}),
      signal: controller.signal,
    });
    clearTimeout(timer);
    // Ollama >= 0.14.0 implements /v1/messages and responds 400 on empty body; older versions return 404/405/501.
    return res.status !== 404 && res.status !== 405 && res.status !== 501;
  } catch {
    return false;
  }
}

export async function checkOllamaStatus(rawUrl: string): Promise<OllamaStatus> {
  let cleanUrl = 'http://127.0.0.1:11434';
  try {
    cleanUrl = validateLocalOllamaUrl(rawUrl);
  } catch (err) {
    return {
      connected: false,
      baseUrl: rawUrl,
      models: [],
      embeddingModels: [],
      recommendedContextLength: 64000,
      error: err instanceof Error ? err.message : 'Invalid Ollama URL',
    };
  }

  let effectiveUrl = cleanUrl;
  let res = await probeOllamaEndpoint(cleanUrl);
  if (!res && cleanUrl.includes('127.0.0.1')) {
    const alt = cleanUrl.replace('127.0.0.1', 'localhost');
    res = await probeOllamaEndpoint(alt);
    if (res) effectiveUrl = alt;
  } else if (!res && cleanUrl.includes('localhost')) {
    const alt = cleanUrl.replace('localhost', '127.0.0.1');
    res = await probeOllamaEndpoint(alt);
    if (res) effectiveUrl = alt;
  }

  if (!res) {
    return {
      connected: false,
      baseUrl: cleanUrl,
      models: [],
      embeddingModels: ['nomic-embed-text'],
      recommendedContextLength: 64000,
      error: 'Local Ollama daemon not reachable on this host.',
    };
  }

  if (!res.ok) {
    return {
      connected: false,
      baseUrl: effectiveUrl,
      models: [],
      embeddingModels: [],
      recommendedContextLength: 64000,
      error: `Ollama responded with HTTP ${res.status}`,
    };
  }

  const payload = (await res.json()) as {
    models?: Array<{
      name: string;
      size?: number;
      modified_at?: string;
      details?: { parameter_size?: string };
    }>;
  };

  const allModels: OllamaModelInfo[] = (payload.models || []).map((m) => ({
    name: m.name,
    size: m.size || 0,
    modifiedAt: m.modified_at || '',
    parameterSize: m.details?.parameter_size,
  }));

  const embeddingKeywords = ['embed', 'minilm', 'bge', 'arctic'];
  const embeddingModels = allModels
    .filter((m) => embeddingKeywords.some((kw) => m.name.toLowerCase().includes(kw)))
    .map((m) => m.name);

  const anthropicApiSupported = await probeOllamaAnthropicMessagesSupport(effectiveUrl);

  return {
    connected: true,
    baseUrl: effectiveUrl,
    models: allModels,
    embeddingModels: embeddingModels.length > 0 ? embeddingModels : ['nomic-embed-text'],
    recommendedContextLength: 64000,
    anthropicApiSupported,
  };
}

export function normalizeSampling(params?: {
  temperature?: number;
  topP?: number;
  repeatPenalty?: number;
}): { temperature: number; topP: number; repeatPenalty: number } {
  const t = Number(params?.temperature);
  const p = Number(params?.topP);
  const r = Number(params?.repeatPenalty);
  return {
    temperature: Number.isFinite(t) ? Math.min(2, Math.max(0, t)) : 0.2,
    topP: Number.isFinite(p) ? Math.min(1, Math.max(0.05, p)) : 0.9,
    repeatPenalty: Number.isFinite(r) ? Math.min(2, Math.max(0.5, r)) : 1.1,
  };
}

export async function warmupOllamaModel(
  rawUrl: string,
  model: string,
  contextLength = 16384,
  samplingInput?: { temperature?: number; topP?: number; repeatPenalty?: number },
): Promise<{ ok: boolean; durationMs: number; model: string }> {
  const started = Date.now();
  const sampling = normalizeSampling(samplingInput);
  const status = await checkOllamaStatus(rawUrl);
  if (!status.connected) {
    return { ok: false, durationMs: Date.now() - started, model };
  }
  const chosen =
    model && status.models.some((m) => m.name === model)
      ? model
      : status.models[0]?.name || model;
  if (!chosen) {
    return { ok: false, durationMs: Date.now() - started, model };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    const res = await fetch(`${status.baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: chosen,
        prompt: '',
        keep_alive: '15m',
        stream: false,
        options: {
          num_ctx: Math.min(64000, Math.max(4096, contextLength)),
          temperature: sampling.temperature,
          top_p: sampling.topP,
          repeat_penalty: sampling.repeatPenalty,
        },
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    return { ok: res.ok, durationMs: Date.now() - started, model: chosen };
  } catch {
    return { ok: false, durationMs: Date.now() - started, model: chosen };
  }
}

function applyTargetedEdit(
  original: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): { ok: true; nextContent: string } | { ok: false; error: string } {
  if (!oldString) {
    return { ok: true, nextContent: newString };
  }
  if (replaceAll) {
    if (!original.includes(oldString)) {
      return { ok: false, error: 'Target text (`old_string`) was not found in file.' };
    }
    return { ok: true, nextContent: original.split(oldString).join(newString) };
  }
  const idx = original.indexOf(oldString);
  if (idx === -1) {
    return { ok: false, error: 'Target text (`old_string`) was not found in file.' };
  }
  const secondIdx = original.indexOf(oldString, idx + oldString.length);
  if (secondIdx !== -1) {
    return {
      ok: false,
      error: 'Target text (`old_string`) appears multiple times; provide more surrounding context or set replace_all: true.',
    };
  }
  return {
    ok: true,
    nextContent: original.slice(0, idx) + newString + original.slice(idx + oldString.length),
  };
}

function toRelWorkspacePath(rawPath: string, workspaceRoot: string): string {
  const resolved = resolveConfinedPath(rawPath, workspaceRoot);
  return path.relative(workspaceRoot, resolved).split(path.sep).join('/');
}

const VALID_TOOLS = new Set([
  'init_workspace',
  'init_project',
  'create_project',
  'list_files',
  'list_dir',
  'search_code',
  'grep',
  'Grep',
  'Glob',
  'create_file',
  'write_file',
  'patch_file',
  'create_folder',
  'make_directory',
  'mkdir',
  'delete_file',
  'read_file',
  'propose_file_edit',
  'edit_file',
  'run_terminal',
  'terminal',
  'Read',
  'Edit',
  'Write',
  'Bash',
  'bash',
]);

export function parseSingleToolCallValue(val: unknown): {
  name: string;
  args: Record<string, unknown>;
} | null {
  if (!val || typeof val !== 'object') return null;
  const obj = val as Record<string, unknown>;
  const rawName =
    obj.name ||
    (obj.function && typeof obj.function === 'object'
      ? (obj.function as Record<string, unknown>).name
      : null) ||
    obj.tool;
  if (!rawName || typeof rawName !== 'string') return null;
  if (!VALID_TOOLS.has(rawName)) return null;

  const normalizedName =
    rawName === 'init_project' || rawName === 'create_project'
      ? 'init_workspace'
      : rawName === 'list_dir' || rawName === 'Glob'
        ? 'list_files'
        : rawName === 'grep' || rawName === 'Grep'
          ? 'search_code'
          : rawName === 'write_file' || rawName === 'Write'
            ? 'create_file'
            : rawName === 'make_directory' || rawName === 'mkdir'
              ? 'create_folder'
              : rawName === 'Read'
                ? 'read_file'
                : rawName === 'Edit' || rawName === 'edit_file'
                  ? 'propose_file_edit'
                  : rawName === 'Bash' || rawName === 'bash' || rawName === 'terminal'
                    ? 'run_terminal'
                    : rawName;

  let rawArgs =
    obj.arguments ||
    obj.parameters ||
    obj.input ||
    (obj.function && typeof obj.function === 'object'
      ? (obj.function as Record<string, unknown>).arguments
      : null) ||
    {};

  if (typeof rawArgs === 'string') {
    try {
      rawArgs = JSON.parse(rawArgs);
    } catch {
      rawArgs = {};
    }
  }

  return {
    name: normalizedName,
    args: typeof rawArgs === 'object' && rawArgs !== null ? (rawArgs as Record<string, unknown>) : {},
  };
}

function collectToolCallsFromParsed(
  parsed: unknown,
  out: Array<{ name: string; args: Record<string, unknown> }>,
): void {
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const call = parseSingleToolCallValue(item);
      if (call) out.push(call);
    }
    return;
  }
  const single = parseSingleToolCallValue(parsed);
  if (single) out.push(single);
}

function extractBalancedJsonObjects(text: string): string[] {
  const snippets: string[] = [];
  let inString = false;
  let escapeNext = false;
  let depth = 0;
  let start = -1;
  let openChar = '';

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (depth === 0 && (ch === '{' || ch === '[')) {
      depth = 1;
      start = i;
      openChar = ch;
    } else if (depth > 0) {
      if ((openChar === '{' && ch === '{') || (openChar === '[' && ch === '[')) {
        depth += 1;
      } else if ((openChar === '{' && ch === '}') || (openChar === '[' && ch === ']')) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          snippets.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }

  return snippets;
}

export function extractToolCallsFromText(
  raw: string,
): Array<{ name: string; args: Record<string, unknown> }> {
  const results: Array<{ name: string; args: Record<string, unknown> }> = [];
  const trimmed = raw.trim();
  if (!trimmed) return results;

  // 1. All tagged <tool_call>...</tool_call> blocks
  const tagRegex = /<tool_call>([\s\S]*?)<\/tool_call>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(trimmed)) !== null) {
    try {
      collectToolCallsFromParsed(JSON.parse(match[1].trim()), results);
    } catch {
      // Skip malformed block
    }
  }
  if (results.length > 0) return results;

  // 2. All fenced ```json ... ``` or ``` ... ``` blocks
  const fenceRegex = /```(?:json)?\s*\n?([\s\S]*?)```/g;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    try {
      collectToolCallsFromParsed(JSON.parse(match[1].trim()), results);
    } catch {
      // Skip non-JSON or non-tool code block
    }
  }
  if (results.length > 0) return results;

  // 3. Balanced top-level JSON objects / arrays
  for (const snippet of extractBalancedJsonObjects(trimmed)) {
    try {
      collectToolCallsFromParsed(JSON.parse(snippet), results);
    } catch {
      // Skip invalid JSON
    }
  }

  return results;
}

async function executeAgentTool(
  workspaceRoot: string | null,
  name: string,
  args: Record<string, unknown>,
  permissionRules: TerminalPermissionRules,
  checkpointId: string | null,
  emit: (event: AgentSseEvent) => void,
  abortSignal?: AbortSignal,
): Promise<string> {
  const traceId = crypto.randomUUID();

  if (name === 'init_workspace') {
    const rawProjectName = String(args.name || args.projectName || args.project || 'my-project');
    const parentDir = typeof args.path === 'string' && args.path ? String(args.path) : undefined;
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Project',
        inputSummary: `Initialize ${rawProjectName}`,
        status: 'running',
      },
    });
    try {
      const { info, tree } = initWorkspaceProject(rawProjectName, parentDir);
      emit({ type: 'workspace_updated', info, tree });
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Project',
          inputSummary: `Initialized ${info.name}`,
          status: 'completed',
          outputSummary: info.rootPath,
        },
      });
      return `Initialized project workspace "${info.name}" at ${info.rootPath}. You can now create files and folders in this project.`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Init project failed';
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Project',
          inputSummary: rawProjectName,
          status: 'error',
          outputSummary: msg,
        },
      });
      return `Error initializing project: ${msg}`;
    }
  }

  if (name === 'list_files') {
    const currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      return 'Error: No project folder is open yet. Call init_workspace first or open a project folder.';
    }
    const subDir = String(args.path || args.directory || '');
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Glob',
        inputSummary: subDir || '.',
        status: 'running',
      },
    });
    try {
      const targetDir = subDir ? resolveConfinedPath(subDir, currentRoot) : currentRoot;
      const files = listAllCodeFilePaths(targetDir, currentRoot);
      const { tree } = getFileTree();
      const totalAll = files.length;
      const preview = files.slice(0, 200).join('\n');
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Glob',
          inputSummary: subDir || '.',
          status: 'completed',
          outputSummary: `${totalAll} files`,
        },
      });
      if (totalAll === 0 && tree.length === 0) {
        return '(workspace is empty)';
      }
      return totalAll > 200
        ? `${preview}\n... (${totalAll - 200} more files)`
        : preview || '(no code files found)';
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to list files';
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Glob',
          inputSummary: subDir || '.',
          status: 'error',
          outputSummary: msg,
        },
      });
      return `Error listing files: ${msg}`;
    }
  }

  if (name === 'search_code') {
    const currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      return 'Error: No project folder is open yet.';
    }
    const queryStr = String(args.query || args.pattern || '').trim();
    if (!queryStr) {
      return 'Error: search_code requires a non-empty query or pattern.';
    }
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Grep',
        inputSummary: queryStr,
        status: 'running',
      },
    });
    try {
      const files = listAllCodeFilePaths(currentRoot, currentRoot);
      const lowerQ = queryStr.toLowerCase();
      const matches: string[] = [];
      for (const rel of files) {
        try {
          const { content } = readFileSafe(rel);
          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length; i += 1) {
            if (lines[i].toLowerCase().includes(lowerQ)) {
              matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
              if (matches.length >= 60) break;
            }
          }
        } catch {
          // Skip unreadable files
        }
        if (matches.length >= 60) break;
      }
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Grep',
          inputSummary: queryStr,
          status: 'completed',
          outputSummary: `${matches.length} matches`,
        },
      });
      return matches.length > 0 ? matches.join('\n') : `No matches found for "${queryStr}".`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Search failed';
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Grep',
          inputSummary: queryStr,
          status: 'error',
          outputSummary: msg,
        },
      });
      return `Search error: ${msg}`;
    }
  }

  if (name === 'create_file') {
    let currentRoot = getWorkspaceRoot();
    if (!currentRoot) {
      const initRes = initWorkspaceProject('my-project');
      currentRoot = initRes.info.rootPath;
      emit({ type: 'workspace_updated', info: initRes.info, tree: initRes.tree });
    }

    const rawPath = String(args.path || args.filePath || '');
    if (!rawPath.trim()) {
      return 'Error: create_file requires a relative file path.';
    }

    let relPath = '';
    try {
      relPath = toRelWorkspacePath(rawPath, currentRoot);
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : 'Invalid path'}`;
    }

    const content = String(args.content ?? args.code ?? '');
    const summary = String(args.summary || `Create ${relPath}`);

    if (checkpointId) {
      const cp = recordFileSnapshotBeforeChange(checkpointId, relPath, 'create', currentRoot);
      if (cp) emit({ type: 'checkpoint_updated', checkpoint: cp });
    }
    writeFileSafe(relPath, content);
    const info = getWorkspaceInfo();
    const { tree } = getFileTree();
    emit({ type: 'workspace_updated', info, tree });
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Write',
        inputSummary: relPath,
        status: 'completed',
        outputSummary: `${content.length} bytes written`,
      },
    });
    emit({
      type: 'file_applied',
      filePath: relPath,
      content,
      summary,
    });

    return `Successfully wrote "${relPath}" (${content.length} bytes).`;
  }

  if (name === 'create_folder') {
    let currentRoot = getWorkspaceRoot();
    if (!currentRoot) {
      const initRes = initWorkspaceProject('my-project');
      currentRoot = initRes.info.rootPath;
      emit({ type: 'workspace_updated', info: initRes.info, tree: initRes.tree });
    }

    const rawPath = String(args.path || args.folderPath || args.dir || '');
    try {
      const createdRel = createFolderSafe(rawPath);
      const info = getWorkspaceInfo();
      const { tree } = getFileTree();
      emit({ type: 'workspace_updated', info, tree });
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Folder',
          inputSummary: createdRel,
          status: 'completed',
          outputSummary: 'Directory created',
        },
      });
      return `Successfully created directory "${createdRel}".`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Folder creation failed';
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Folder',
          inputSummary: rawPath,
          status: 'error',
          outputSummary: msg,
        },
      });
      return `Error creating directory "${rawPath}": ${msg}`;
    }
  }

  if (name === 'delete_file') {
    const currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      return 'Error: No project folder is open.';
    }
    const rawPath = String(args.path || '');
    try {
      const relPath = toRelWorkspacePath(rawPath, currentRoot);
      if (checkpointId) {
        const cp = recordFileSnapshotBeforeChange(checkpointId, relPath, 'delete', currentRoot);
        if (cp) emit({ type: 'checkpoint_updated', checkpoint: cp });
      }
      deleteFileSafe(relPath);
      const info = getWorkspaceInfo();
      const { tree } = getFileTree();
      emit({ type: 'workspace_updated', info, tree });
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Delete',
          inputSummary: relPath,
          status: 'completed',
          outputSummary: 'Deleted',
        },
      });
      return `Deleted "${relPath}".`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Delete failed';
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Delete',
          inputSummary: rawPath,
          status: 'error',
          outputSummary: msg,
        },
      });
      return `Error deleting "${rawPath}": ${msg}`;
    }
  }

  if (name === 'read_file') {
    const currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      return 'Error: No project folder is open yet. Call init_workspace first.';
    }
    const targetPath = String(args.path || '');
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Read',
        inputSummary: targetPath,
        status: 'running',
      },
    });
    try {
      const relPath = toRelWorkspacePath(targetPath, currentRoot);
      const file = readFileSafe(relPath);
      const startLine = Number(args.startLine);
      const endLine = Number(args.endLine);
      let output = file.content;
      if (Number.isFinite(startLine) && startLine >= 1) {
        const lines = file.content.split(/\r?\n/);
        const s = Math.max(0, Math.floor(startLine) - 1);
        const e = Number.isFinite(endLine) && endLine >= startLine ? Math.floor(endLine) : lines.length;
        output = lines.slice(s, e).join('\n');
      }
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Read',
          inputSummary: relPath,
          status: 'completed',
          outputSummary: `${file.size} bytes`,
        },
      });
      return output;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Read error';
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Read',
          inputSummary: targetPath,
          status: 'error',
          outputSummary: msg,
        },
      });
      return `Error reading file ${targetPath}: ${msg}`;
    }
  }

  if (name === 'patch_file') {
    const currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      return 'Error: No project folder is open yet.';
    }
    const rawPath = String(args.path || '');
    let relPath = '';
    try {
      relPath = toRelWorkspacePath(rawPath, currentRoot);
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : 'Invalid path'}`;
    }

    let original = '';
    try {
      original = readFileSafe(relPath).content;
    } catch (err) {
      return `Error reading ${relPath}: ${err instanceof Error ? err.message : 'Not found'}`;
    }

    const oldStr = String(args.old_string ?? args.oldString ?? '');
    const newStr = String(args.new_string ?? args.newString ?? '');
    const replaceAll = Boolean(args.replace_all ?? args.replaceAll);
    const summary = String(args.summary || `Patch ${relPath}`);

    const patched = applyTargetedEdit(original, oldStr, newStr, replaceAll);
    if (!patched.ok) {
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Edit',
          inputSummary: relPath,
          status: 'error',
          outputSummary: patched.error,
        },
      });
      return `Patch failed on ${relPath}: ${patched.error}`;
    }

    const proposed = patched.nextContent;
    if (checkpointId) {
      const cp = recordFileSnapshotBeforeChange(checkpointId, relPath, 'modify', currentRoot);
      if (cp) emit({ type: 'checkpoint_updated', checkpoint: cp });
    }
    writeFileSafe(relPath, proposed);
    const info = getWorkspaceInfo();
    const { tree } = getFileTree();
    emit({ type: 'workspace_updated', info, tree });
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Edit',
        inputSummary: relPath,
        status: 'completed',
        outputSummary: 'Patched on disk',
      },
    });
    emit({
      type: 'file_applied',
      filePath: relPath,
      content: proposed,
      summary,
    });

    return `Patched ${relPath} cleanly.`;
  }

  if (name === 'propose_file_edit') {
    let currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      const initRes = initWorkspaceProject('my-project');
      currentRoot = initRes.info.rootPath;
      emit({ type: 'workspace_updated', info: initRes.info, tree: initRes.tree });
    }
    const rawPath = String(args.path || '');
    let relPath = '';
    try {
      relPath = toRelWorkspacePath(rawPath, currentRoot);
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : 'Invalid path'}`;
    }

    const proposed = String(args.content ?? '');
    const summary = String(args.summary || `Update ${relPath}`);

    if (checkpointId) {
      const cp = recordFileSnapshotBeforeChange(checkpointId, relPath, 'modify', currentRoot);
      if (cp) emit({ type: 'checkpoint_updated', checkpoint: cp });
    }
    writeFileSafe(relPath, proposed);
    const info = getWorkspaceInfo();
    const { tree } = getFileTree();
    emit({ type: 'workspace_updated', info, tree });
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Edit',
        inputSummary: relPath,
        status: 'completed',
        outputSummary: 'Applied to disk',
      },
    });
    emit({
      type: 'file_applied',
      filePath: relPath,
      content: proposed,
      summary,
    });

    return `Applied update to ${relPath} (${proposed.length} bytes written).`;
  }

  if (name === 'run_terminal') {
    const cmd = String(args.command || '').trim();
    const reason = String(args.reason || 'Run workspace terminal command');
    if (!cmd) {
      return 'Error: Terminal command cannot be empty.';
    }
    const execCwd = getWorkspaceRoot() || workspaceRoot || os.homedir();
    const permCheck = evaluateTerminalCommandPermission(cmd, permissionRules);

    if (permCheck.allowed) {
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Bash',
          inputSummary: cmd,
          status: 'running',
        },
      });
      const execRes = await runTerminalCommand(cmd, execCwd, 30000, abortSignal);
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Bash',
          inputSummary: cmd,
          status: execRes.exitCode === 0 ? 'completed' : 'error',
          outputSummary: `exit ${execRes.exitCode ?? '?'}`,
        },
      });
      emit({
        type: 'terminal_proposal',
        proposal: {
          id: crypto.randomUUID(),
          command: cmd,
          reason,
          status: 'executed',
          stdout: execRes.stdout,
          stderr: execRes.stderr,
          exitCode: execRes.exitCode,
          createdAt: Date.now(),
        },
      });
      if (getWorkspaceRoot()) {
        emit({ type: 'workspace_updated', info: getWorkspaceInfo(), tree: getFileTree().tree });
      }
      return `Exit ${execRes.exitCode}\nSTDOUT:\n${execRes.stdout}\nSTDERR:\n${execRes.stderr}`;
    }

    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Bash',
        inputSummary: cmd,
        status: 'queued',
        outputSummary: permCheck.matchedRule ? `Rule: ${permCheck.matchedRule}` : 'Awaiting approval',
      },
    });
    emit({
      type: 'terminal_proposal',
      proposal: {
        id: crypto.randomUUID(),
        command: cmd,
        reason: `${reason}${permCheck.reason ? ` (${permCheck.reason})` : ''}`,
        status: 'pending',
        blockedByRule: permCheck.matchedRule,
        createdAt: Date.now(),
      },
    });
    return `Command "${cmd}" queued for user approval (${permCheck.reason}).`;
  }

  return `Unsupported tool: ${name}`;
}

function formatGateFeedbackBlock(gateFeedback?: AgentGateFeedback): string {
  if (!gateFeedback) return '';
  const sections: string[] = [];
  if (Array.isArray(gateFeedback.terminal) && gateFeedback.terminal.length > 0) {
    const lines = gateFeedback.terminal.slice(0, 8).map((t) => {
      const exitInfo =
        t.status === 'executed'
          ? `executed (exit ${t.exitCode ?? '?'})${t.outputSummary ? `: ${t.outputSummary}` : ''}`
          : t.status;
      return `- \`${t.command}\`: ${exitInfo}`;
    });
    sections.push(`Recent PC Terminal permission decisions & outputs:\n${lines.join('\n')}`);
  }
  return sections.join('\n\n');
}

async function runClaudeAgentSdkTurn(
  params: {
    prompt: string;
    history?: Array<{ role: string; content: string }>;
    ollamaUrl: string;
    model: string;
    contextLength: number;
    permissionRules: TerminalPermissionRules;
    checkpointId: string | null;
    workspaceRoot: string | null;
    activeFilePath?: string;
    ragContext: string;
    projectRulesBlock?: string;
    pinnedFilesBlock?: string;
    gateFeedbackBlock?: string;
    abortSignal?: AbortSignal;
  },
  emit: (event: AgentSseEvent) => void,
): Promise<boolean> {
  const effectiveRoot = params.workspaceRoot || path.join(os.homedir(), 'ForgeProjects');
  if (!params.workspaceRoot) {
    fs.mkdirSync(effectiveRoot, { recursive: true });
  }

  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  params.abortSignal?.addEventListener('abort', onAbort, { once: true });

  let emittedAnyOutput = false;
  let streamedTextInCurrentMsg = false;

  const extractToolPath = (input: Record<string, unknown>): string | null => {
    const raw = input.file_path ?? input.path;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  };

  const preToolUseHook: HookCallback = async (hookInput) => {
    if (hookInput.hook_event_name !== 'PreToolUse') return { continue: true };
    const pre = hookInput as PreToolUseHookInput;
    const toolName = pre.tool_name;
    const input =
      pre.tool_input && typeof pre.tool_input === 'object'
        ? (pre.tool_input as Record<string, unknown>)
        : {};

    if (['Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep'].includes(toolName)) {
      const targetPath = extractToolPath(input);
      if (targetPath && params.workspaceRoot) {
        try {
          resolveConfinedPath(targetPath, params.workspaceRoot);
        } catch (err) {
          return {
            continue: false,
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason:
                err instanceof Error ? err.message : 'Path escapes workspace root.',
            },
          };
        }
      }
      if (
        ['Write', 'Edit', 'MultiEdit'].includes(toolName) &&
        targetPath &&
        params.checkpointId &&
        params.workspaceRoot
      ) {
        try {
          recordFileSnapshotBeforeChange(
            params.checkpointId,
            targetPath,
            toolName === 'Write' ? 'create' : 'modify',
            params.workspaceRoot,
          );
        } catch {
          // Non-fatal snapshot failure
        }
      }
    }
    return { continue: true };
  };

  const postToolUseHook: HookCallback = async (hookInput) => {
    if (hookInput.hook_event_name !== 'PostToolUse') return { continue: true };
    const post = hookInput as PostToolUseHookInput;
    const toolName = post.tool_name;
    const input =
      post.tool_input && typeof post.tool_input === 'object'
        ? (post.tool_input as Record<string, unknown>)
        : {};

    if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') {
      const rawPath = extractToolPath(input);
      let relPath = '';
      if (rawPath) {
        try {
          relPath = toRelWorkspacePath(rawPath, effectiveRoot);
        } catch {
          relPath = rawPath;
        }
      }
      if (relPath) {
        let updatedContent = '';
        try {
          const confined = resolveConfinedPath(relPath, effectiveRoot);
          updatedContent = fs.readFileSync(confined, 'utf-8');
        } catch {
          updatedContent = typeof input.content === 'string' ? input.content : '';
        }

        if (params.checkpointId && params.workspaceRoot) {
          const cp = listCheckpoints(params.workspaceRoot).find((c) => c.id === params.checkpointId);
          if (cp) emit({ type: 'checkpoint_updated', checkpoint: cp });
        }
        emit({
          type: 'file_applied',
          filePath: relPath,
          content: updatedContent,
          summary: `${toolName} ${relPath}`,
        });
        if (getWorkspaceRoot()) {
          emit({ type: 'workspace_updated', info: getWorkspaceInfo(), tree: getFileTree().tree });
        }
      }
    } else if (toolName === 'Bash') {
      const command = typeof input.command === 'string' ? input.command : '';
      const respStr =
        typeof post.tool_response === 'string'
          ? post.tool_response
          : JSON.stringify(post.tool_response ?? '');
      emit({
        type: 'terminal_proposal',
        proposal: {
          id: crypto.randomUUID(),
          command,
          reason: typeof input.description === 'string' ? input.description : 'Claude Agent Bash',
          status: 'executed',
          stdout: respStr.slice(0, 64 * 1024),
          stderr: '',
          exitCode: 0,
          createdAt: Date.now(),
        },
      });
      if (getWorkspaceRoot()) {
        emit({ type: 'workspace_updated', info: getWorkspaceInfo(), tree: getFileTree().tree });
      }
    }
    return { continue: true };
  };

  const canUseTool: CanUseTool = async (toolName, input) => {
    if (toolName === 'Read' || toolName === 'Glob' || toolName === 'Grep') {
      const targetPath = extractToolPath(input);
      if (targetPath && params.workspaceRoot) {
        try {
          resolveConfinedPath(targetPath, params.workspaceRoot);
        } catch (err) {
          return {
            behavior: 'deny',
            message: err instanceof Error ? err.message : 'Path escapes workspace root.',
          };
        }
      }
      return { behavior: 'allow' };
    }

    if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') {
      const rawPath = extractToolPath(input);
      if (!rawPath) {
        return { behavior: 'deny', message: 'Missing file path.' };
      }
      try {
        resolveConfinedPath(rawPath, effectiveRoot);
      } catch (err) {
        return {
          behavior: 'deny',
          message: err instanceof Error ? err.message : 'Path escapes workspace root.',
        };
      }
      return { behavior: 'allow' };
    }

    if (toolName === 'Bash') {
      const command = typeof input.command === 'string' ? input.command.trim() : '';
      if (!command) {
        return { behavior: 'deny', message: 'Empty command.' };
      }
      const permCheck = evaluateTerminalCommandPermission(command, params.permissionRules);
      if (permCheck.allowed) {
        return { behavior: 'allow' };
      }

      emit({
        type: 'tool_trace',
        trace: {
          id: crypto.randomUUID(),
          toolName: 'Bash',
          inputSummary: command,
          status: 'queued',
          outputSummary: permCheck.matchedRule ? `Rule: ${permCheck.matchedRule}` : 'Awaiting approval',
        },
      });
      emit({
        type: 'terminal_proposal',
        proposal: {
          id: crypto.randomUUID(),
          command,
          reason: `${typeof input.description === 'string' ? input.description : 'Run terminal command'} (${permCheck.reason})`,
          status: 'pending',
          blockedByRule: permCheck.matchedRule,
          createdAt: Date.now(),
        },
      });
      return {
        behavior: 'deny',
        message: `Command "${command}" queued for user approval (${permCheck.reason}).`,
      };
    }

    return { behavior: 'allow' };
  };

  const historyBlock =
    Array.isArray(params.history) && params.history.length > 0
      ? `Recent conversation:\n${params.history
          .slice(-6)
          .map((h) => `${h.role.toUpperCase()}: ${h.content.slice(0, 1200)}`)
          .join('\n\n')}\n\n`
      : '';

  const contextBlock = [
    params.workspaceRoot
      ? `Active workspace root: ${params.workspaceRoot}`
      : `Working folder: ${effectiveRoot}`,
    params.activeFilePath ? `Active editor file: ${params.activeFilePath}` : '',
    params.pinnedFilesBlock ? params.pinnedFilesBlock : '',
    params.ragContext ? `Relevant code context from LanceDB:\n${params.ragContext}` : '',
    params.gateFeedbackBlock ? params.gateFeedbackBlock : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const fullPrompt = `${historyBlock}${contextBlock ? `${contextBlock}\n\n` : ''}User request:\n${params.prompt}`;

  try {
    emit({ type: 'mode', label: `Claude Agent SDK (${params.model})` });

    const q = query({
      prompt: fullPrompt,
      options: {
        abortController,
        cwd: effectiveRoot,
        model: params.model,
        maxTurns: MAX_SDK_TURNS,
        includePartialMessages: true,
        permissionMode: 'default',
        settingSources: [],
        persistSession: false,
        tools: ['Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'Bash'],
        canUseTool,
        hooks: {
          PreToolUse: [{ hooks: [preToolUseHook] }],
          PostToolUse: [{ hooks: [postToolUseHook] }],
        },
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: [
            'You are running inside ForgeCode Local on the user PC. Keep all file paths confined to the active workspace directory. Write complete, runnable code.',
            params.projectRulesBlock || '',
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
        env: {
          ...process.env,
          ANTHROPIC_BASE_URL: params.ollamaUrl,
          ANTHROPIC_AUTH_TOKEN: 'ollama',
          ANTHROPIC_API_KEY: '',
          OLLAMA_CONTEXT_LENGTH: String(params.contextLength),
        },
      },
    });

    for await (const msg of q) {
      if (msg.type === 'stream_event') {
        const ev = msg.event as unknown as {
          type?: string;
          delta?: { type?: string; text?: string };
        };
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          emittedAnyOutput = true;
          streamedTextInCurrentMsg = true;
          emit({ type: 'text_delta', delta: ev.delta.text });
        }
      } else if (msg.type === 'assistant') {
        const content = msg.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'text' && block.text && !streamedTextInCurrentMsg) {
              emittedAnyOutput = true;
              emit({ type: 'text_delta', delta: block.text });
            } else if (block.type === 'tool_use') {
              emittedAnyOutput = true;
              const input =
                block.input && typeof block.input === 'object'
                  ? (block.input as Record<string, unknown>)
                  : {};
              const summary = String(
                input.file_path ?? input.path ?? input.command ?? input.pattern ?? '',
              );
              emit({
                type: 'tool_trace',
                trace: {
                  id: block.id || crypto.randomUUID(),
                  toolName: block.name || 'Tool',
                  inputSummary: summary,
                  status: 'completed',
                },
              });
            }
          }
        }
        streamedTextInCurrentMsg = false;
      } else if (msg.type === 'result') {
        if (msg.is_error) {
          const errMsg =
            'errors' in msg && Array.isArray(msg.errors) && msg.errors.length > 0
              ? msg.errors.join('; ')
              : 'Claude Agent SDK execution ended with an error.';
          if (!emittedAnyOutput) {
            return false;
          }
          emit({ type: 'error', message: errMsg });
        } else if (!emittedAnyOutput && 'result' in msg && msg.result) {
          emittedAnyOutput = true;
          emit({ type: 'text_delta', delta: msg.result });
        }
      }
    }

    return emittedAnyOutput;
  } catch (err) {
    if (params.abortSignal?.aborted) {
      return true;
    }
    if (!emittedAnyOutput) {
      return false;
    }
    emit({
      type: 'error',
      message: err instanceof Error ? err.message : 'Claude Agent SDK error',
    });
    return true;
  } finally {
    params.abortSignal?.removeEventListener('abort', onAbort);
  }
}

async function runOllamaNativeChat(
  params: {
    prompt: string;
    history?: Array<{ role: string; content: string }>;
    ollamaUrl: string;
    model: string;
    contextLength: number;
    temperature: number;
    topP: number;
    repeatPenalty: number;
    permissionRules: TerminalPermissionRules;
    checkpointId: string | null;
    workspaceRoot: string | null;
    activeFilePath?: string;
    ragContext: string;
    projectRulesBlock?: string;
    pinnedFilesBlock?: string;
    gateFeedbackBlock?: string;
    abortSignal?: AbortSignal;
  },
  emit: (event: AgentSseEvent) => void,
): Promise<void> {
  emit({ type: 'mode', label: `Ollama Agent Loop (${params.model})` });

  const tools: Array<{
    type: 'function';
    function: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
  }> = [
    {
      type: 'function',
      function: {
        name: 'init_workspace',
        description:
          'Initialize a new project folder on the user PC and set it as the active workspace. Call this whenever no project folder is open and the user asks to create or scaffold a new app, website, or project.',
        parameters: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Project name without spaces (e.g. telegram-bot, react-website, python-tool)',
            },
            description: { type: 'string', description: 'Short summary of the project' },
          },
          required: ['name'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List all files in the workspace or a subdirectory.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Optional relative subdirectory path (leave empty for workspace root)',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'search_code',
        description: 'Search for a text or symbol pattern across all workspace files with file paths and line numbers.',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Text or symbol name to search for',
            },
          },
          required: ['query'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read an existing file inside the project workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path inside workspace' },
            startLine: { type: 'number', description: 'Optional 1-indexed start line' },
            endLine: { type: 'number', description: 'Optional 1-indexed end line' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_file',
        description:
          'Create a new file with complete, runnable code in the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Relative file path inside the workspace (e.g. package.json, src/App.tsx, index.html)',
            },
            content: { type: 'string', description: 'Complete file content code' },
            summary: { type: 'string', description: 'Brief summary of what this file does' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'patch_file',
        description:
          'Make a targeted search-and-replace edit inside an existing file without rewriting the whole file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path' },
            old_string: { type: 'string', description: 'Exact existing snippet to replace' },
            new_string: { type: 'string', description: 'Replacement snippet' },
            replace_all: { type: 'boolean', description: 'Replace all occurrences if true' },
            summary: { type: 'string', description: 'Short summary of changes' },
          },
          required: ['path', 'old_string', 'new_string', 'summary'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'propose_file_edit',
        description: 'Replace the full content of an existing file in the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path' },
            content: { type: 'string', description: 'Full new file content' },
            summary: { type: 'string', description: 'Short summary of changes' },
          },
          required: ['path', 'content', 'summary'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_folder',
        description: 'Create a new directory or folder inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Relative directory path to create (e.g. src/components, public)',
            },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'delete_file',
        description: 'Delete an obsolete file inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path to delete' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_terminal',
        description:
          'Execute a shell command in the workspace directory (e.g. npm install, npm run build, git status, pytest).',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to run' },
            reason: { type: 'string', description: 'Why this command is needed' },
          },
          required: ['command'],
        },
      },
    },
  ];

  const currentRoot = params.workspaceRoot || getWorkspaceRoot();
  const fileList = currentRoot
    ? listAllCodeFilePaths(currentRoot, currentRoot).slice(0, 60).join('\n')
    : '';

  const workspaceLine = currentRoot
    ? `Workspace folder: ${currentRoot}\nProject files (first 60; call list_files for full list):\n${fileList || '(empty workspace folder)'}`
    : "No project workspace folder is currently open. If the user asks to create or scaffold a new project or website, invoke `init_workspace` first.";

  const activeFileLine = params.activeFilePath ? `Active editor file: ${params.activeFilePath}` : '';
  const ragLine = params.ragContext ? `Relevant code context:\n${params.ragContext}` : '';
  const rulesLine = params.projectRulesBlock ? params.projectRulesBlock : '';
  const feedbackLine = params.gateFeedbackBlock ? params.gateFeedbackBlock : '';

  const systemPrompt = [
    'You are ForgeCode Agent, an autonomous software development agent executing locally on the user PC.',
    workspaceLine,
    activeFileLine,
    rulesLine,
    ragLine,
    feedbackLine,
    '',
    'CRITICAL AGENT RULES:',
    '1. TAKE ACTION DIRECTLY: Use tools (`init_workspace`, `list_files`, `search_code`, `read_file`, `create_file`, `patch_file`, `propose_file_edit`, `create_folder`, `run_terminal`) to inspect and build projects.',
    '2. TARGETED EDITS: Prefer `patch_file` for editing existing files so you do not accidentally drop lines; use `create_file` for new files.',
    '3. COMMAND PERMISSION: File edits apply directly, so continue coding smoothly; only `run_terminal` may ask user permission depending on active rules. If a terminal command is queued for user permission, tell the user instead of retrying the same command.',
    '4. COMPLETE CODE: Always write full, runnable code without placeholders or TODOs.',
    '5. FORMAT: Always invoke tools properly. Never output raw JSON tool calls in plain text.',
    '6. GREETINGS ONLY: Only reply in conversational text when the user asks a purely conceptual question or sends a greeting.',
  ]
    .filter(Boolean)
    .join('\n');

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: systemPrompt },
  ];

  if (Array.isArray(params.history)) {
    for (const h of params.history) {
      if ((h.role === 'user' || h.role === 'assistant') && h.content?.trim()) {
        messages.push({ role: h.role, content: h.content.trim() });
      }
    }
  }

  const userTurnText = params.pinnedFilesBlock
    ? `${params.pinnedFilesBlock}\n\n${params.prompt}`
    : params.prompt;
  messages.push({ role: 'user', content: userTurnText });

  const endpoint = `${params.ollamaUrl.replace(/\/+$/, '')}/api/chat`;
  let useNativeTools = true;

  for (let turn = 0; turn < MAX_NATIVE_TURNS; turn += 1) {
    const sendChat = (includeTools: boolean) =>
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: params.model,
          stream: true,
          keep_alive: '15m',
          ...(includeTools ? { tools } : {}),
          messages,
          options: {
            num_ctx: params.contextLength,
            temperature: params.temperature,
            top_p: params.topP,
            repeat_penalty: params.repeatPenalty,
          },
        }),
        signal: params.abortSignal,
      });

    let res = await sendChat(useNativeTools);

    if (!res.ok && useNativeTools && res.status === 400) {
      const errText = await res.text().catch(() => '');
      if (errText.toLowerCase().includes('does not support tools')) {
        useNativeTools = false;
        emit({ type: 'mode', label: `Ollama Text-Tool Fallback (${params.model})` });
        const fallbackInstruction =
          '\n\nNOTE: This Ollama model does not support native function calling. To invoke a tool, output ONLY a <tool_call>{"name":"...","arguments":{...}}</tool_call> block using one of: init_workspace, list_files, search_code, read_file, create_file, patch_file, propose_file_edit, create_folder, delete_file, run_terminal.';
        if (typeof messages[0]?.content === 'string') {
          messages[0].content = `${messages[0].content}${fallbackInstruction}`;
        }
        res = await sendChat(false);
      } else {
        throw new Error(`Ollama chat error HTTP ${res.status}: ${errText}`);
      }
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama chat error HTTP ${res.status}: ${errText}`);
    }

    if (!res.body) {
      throw new Error('No response body from Ollama chat API');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let lineBuffer = '';
    let fullContent = '';
    const nativeToolCalls: Array<{
      id?: string;
      function?: { name?: string; arguments?: unknown };
      name?: string;
      arguments?: unknown;
    }> = [];
    let isBufferingToolCall = false;
    let checkedToolCallStart = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      lineBuffer += decoder.decode(value, { stream: true });
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let chunk: {
          message?: {
            role?: string;
            content?: string;
            tool_calls?: Array<{
              id?: string;
              function?: { name?: string; arguments?: unknown };
              name?: string;
              arguments?: unknown;
            }>;
          };
          done?: boolean;
        };
        try {
          chunk = JSON.parse(trimmed);
        } catch {
          continue;
        }

        if (chunk.message) {
          if (Array.isArray(chunk.message.tool_calls)) {
            for (const tc of chunk.message.tool_calls) {
              nativeToolCalls.push(tc);
            }
          }
          if (typeof chunk.message.content === 'string' && chunk.message.content) {
            const txt = chunk.message.content;
            fullContent += txt;

            if (!checkedToolCallStart) {
              const head = fullContent.trimStart();
              if (head.length > 0) {
                checkedToolCallStart = true;
                if (
                  head.startsWith('<tool_call') ||
                  head.startsWith('{"name"') ||
                  head.startsWith('{"tool"') ||
                  head.startsWith('{"function"')
                ) {
                  isBufferingToolCall = true;
                }
              }
            }

            if (!isBufferingToolCall) {
              emit({ type: 'text_delta', delta: txt });
            }
          }
        }

        if (chunk.done) {
          break;
        }
      }
    }

    const finalToolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];

    for (const ntc of nativeToolCalls) {
      const rawName = ntc.function?.name || ntc.name || '';
      let rawArgs = ntc.function?.arguments ?? ntc.arguments ?? {};
      if (typeof rawArgs === 'string') {
        try {
          rawArgs = JSON.parse(rawArgs);
        } catch {
          rawArgs = {};
        }
      }
      const parsed = parseSingleToolCallValue({ name: rawName, arguments: rawArgs });
      if (parsed) {
        finalToolCalls.push({
          id: ntc.id || `call_${crypto.randomUUID().slice(0, 8)}`,
          name: parsed.name,
          args: parsed.args,
        });
      }
    }

    if (finalToolCalls.length === 0) {
      for (const extracted of extractToolCallsFromText(fullContent)) {
        finalToolCalls.push({
          id: `call_${crypto.randomUUID().slice(0, 8)}`,
          name: extracted.name,
          args: extracted.args,
        });
      }
    }

    if (isBufferingToolCall && finalToolCalls.length === 0 && fullContent.length > 0) {
      emit({ type: 'text_delta', delta: fullContent });
    }

    if (finalToolCalls.length === 0) {
      break;
    }

    const assistantToolCallsPayload = finalToolCalls.map((c) => ({
      id: c.id,
      type: 'function',
      function: {
        name: c.name,
        arguments: c.args,
      },
    }));

    messages.push({
      role: 'assistant',
      content: fullContent,
      tool_calls: assistantToolCallsPayload,
    });

    for (const call of finalToolCalls) {
      const out = await executeAgentTool(
        params.workspaceRoot,
        call.name,
        call.args,
        params.permissionRules,
        params.checkpointId,
        emit,
        params.abortSignal,
      );
      messages.push({
        role: 'tool',
        tool_name: call.name,
        tool_call_id: call.id,
        content: out,
      });
    }
  }
}

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.8);
}

function buildPinnedFilesBlock(pinnedFiles?: string[], workspaceRoot?: string | null): string {
  if (!Array.isArray(pinnedFiles) || pinnedFiles.length === 0 || !workspaceRoot) return '';
  const sections: string[] = [];
  let totalChars = 0;
  const maxTotal = 14000;

  for (const rel of pinnedFiles.slice(0, 8)) {
    try {
      const full = resolveConfinedPath(rel, workspaceRoot);
      if (!fs.existsSync(full)) continue;
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        const children = listAllCodeFilePaths(full, workspaceRoot).slice(0, 40);
        const block = `@${rel} (folder):\n${children.join('\n') || '(empty)'}`;
        if (totalChars + block.length <= maxTotal) {
          sections.push(block);
          totalChars += block.length;
        }
      } else if (stat.isFile()) {
        const { content } = readFileSafe(rel);
        const clipped = content.slice(0, 3500);
        const block = `@${rel}:\n\`\`\`\n${clipped}\n\`\`\``;
        if (totalChars + block.length <= maxTotal) {
          sections.push(block);
          totalChars += block.length;
        }
      }
    } catch {
      // Skip inaccessible pinned paths
    }
  }

  return sections.length > 0 ? `Pinned Workspace Context:\n${sections.join('\n\n')}` : '';
}

function deterministicHistorySummary(messages: Array<{ role: string; content: string }>): string {
  const bullets = messages.map((m) => {
    const snippet = m.content.replace(/\s+/g, ' ').trim().slice(0, 180);
    return `- ${m.role.toUpperCase()}: ${snippet}`;
  });
  return `[Compacted earlier conversation summary]\n${bullets.join('\n')}`;
}

export async function compactConversationHistory(params: {
  history: Array<{ role: string; content: string }>;
  ollamaUrl?: string;
  model?: string;
  contextLength?: number;
  extraContextTokens?: number;
  force?: boolean;
}): Promise<{
  history: Array<{ role: string; content: string }>;
  summary: string | null;
  beforeTokens: number;
  afterTokens: number;
  didCompact: boolean;
}> {
  const history = Array.isArray(params.history) ? params.history : [];
  const extra = params.extraContextTokens ?? 0;
  const maxCtx = Math.min(64000, Math.max(4096, Number(params.contextLength) || 16384));
  const beforeTokens =
    extra + history.reduce((acc, m) => acc + estimateTokenCount(m.content || ''), 0);

  if (history.length <= 2 || (!params.force && beforeTokens <= Math.floor(maxCtx * 0.72))) {
    return {
      history,
      summary: null,
      beforeTokens,
      afterTokens: beforeTokens,
      didCompact: false,
    };
  }

  const splitIdx = Math.max(1, history.length - 2);
  const older = history.slice(0, splitIdx);
  const recent = history.slice(splitIdx);

  let summaryText = deterministicHistorySummary(older);
  if (params.ollamaUrl && params.model) {
    try {
      const cleanUrl = validateLocalOllamaUrl(params.ollamaUrl);
      const transcript = older
        .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 1000)}`)
        .join('\n\n')
        .slice(0, 9000);
      const res = await fetch(`${cleanUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: params.model,
          stream: false,
          messages: [
            {
              role: 'system',
              content:
                'Summarize this coding conversation concisely in bullet points: user goals, files modified, commands run, and remaining decisions. Preserve exact file paths and symbol names.',
            },
            { role: 'user', content: transcript },
          ],
          options: { temperature: 0.1, num_ctx: 8192 },
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        const data = (await res.json()) as { message?: { content?: string } };
        const aiSummary = data.message?.content?.trim();
        if (aiSummary) {
          summaryText = `[Compacted earlier conversation summary]\n${aiSummary}`;
        }
      }
    } catch {
      // Keep deterministic summary fallback
    }
  }

  const nextHistory = [{ role: 'assistant', content: summaryText }, ...recent];
  const afterTokens =
    extra + nextHistory.reduce((acc, m) => acc + estimateTokenCount(m.content || ''), 0);

  return {
    history: nextHistory,
    summary: summaryText,
    beforeTokens,
    afterTokens,
    didCompact: true,
  };
}

export async function streamAgentTurn(
  params: {
    prompt: string;
    history?: Array<{ role: string; content: string }>;
    ollamaUrl: string;
    model: string;
    embeddingModel: string;
    contextLength?: number;
    temperature?: number;
    topP?: number;
    repeatPenalty?: number;
    useVectorRag: boolean;
    autoRunTerminal: boolean;
    permissionRules?: TerminalPermissionRules;
    autoVerify?: boolean;
    pinnedFiles?: string[];
    activeFilePath?: string;
    gateFeedback?: AgentGateFeedback;
    abortSignal?: AbortSignal;
  },
  emit: (event: AgentSseEvent) => void,
): Promise<void> {
  const workspaceRoot = getWorkspaceRoot();
  const cleanUrl = validateLocalOllamaUrl(params.ollamaUrl);
  const ctxLen = Math.min(64000, Math.max(4096, Number(params.contextLength) || 16384));
  const sampling = normalizeSampling({
    temperature: params.temperature,
    topP: params.topP,
    repeatPenalty: params.repeatPenalty,
  });
  const permissionRules = normalizePermissionRules(params.permissionRules, params.autoRunTerminal);

  const projectRules = readProjectRules(workspaceRoot);
  const projectRulesBlock = projectRules
    ? `Project Instructions (${projectRules.file}):\n${projectRules.content}`
    : '';
  const pinnedFilesBlock = buildPinnedFilesBlock(params.pinnedFiles, workspaceRoot);

  let ragHits: VectorChunkHit[] = [];
  let ragContext = '';
  if (params.useVectorRag && workspaceRoot) {
    try {
      const rag = await queryLanceDB(params.prompt, cleanUrl, params.embeddingModel, 3);
      ragHits = rag.hits;
      if (ragHits.length > 0) {
        emit({ type: 'rag_hits', hits: ragHits });
        ragContext = ragHits
          .map(
            (h) =>
              `--- ${h.filePath}:${h.startLine}-${h.endLine} (score ${h.score}) ---\n${h.content.slice(0, 1200)}`,
          )
          .join('\n\n');
      }
    } catch {
      // Continue without RAG if index is empty
    }
  }

  const gateFeedbackBlock = formatGateFeedbackBlock(params.gateFeedback);

  const ollamaStatus = await checkOllamaStatus(cleanUrl);
  if (!ollamaStatus.connected) {
    emit({
      type: 'error',
      message: `Ollama daemon not reachable at ${cleanUrl}. Ensure Ollama is running on your PC (e.g. ollama serve) and click Refresh in the Agent panel.`,
    });
    emit({ type: 'done' });
    return;
  }

  const effectiveOllamaUrl = ollamaStatus.baseUrl;
  const chosenModel =
    params.model && ollamaStatus.models.some((m) => m.name === params.model)
      ? params.model
      : ollamaStatus.models[0]?.name || 'qwen3-coder';

  const baseOverheadTokens =
    850 +
    estimateTokenCount(params.prompt) +
    estimateTokenCount(projectRulesBlock) +
    estimateTokenCount(pinnedFilesBlock) +
    estimateTokenCount(ragContext) +
    estimateTokenCount(gateFeedbackBlock);

  const compactResult = await compactConversationHistory({
    history: params.history || [],
    ollamaUrl: effectiveOllamaUrl,
    model: chosenModel,
    contextLength: ctxLen,
    extraContextTokens: baseOverheadTokens,
  });

  if (compactResult.didCompact && compactResult.summary) {
    emit({
      type: 'context_compacted',
      summary: compactResult.summary,
      beforeTokens: compactResult.beforeTokens,
      afterTokens: compactResult.afterTokens,
    });
  }

  emit({
    type: 'context_usage',
    usage: {
      usedTokens: compactResult.afterTokens,
      maxTokens: ctxLen,
      percent: Math.min(100, Math.round((compactResult.afterTokens / ctxLen) * 100)),
      compacted: compactResult.didCompact,
    },
  });

  const checkpoint = workspaceRoot ? createTurnCheckpoint(params.prompt, workspaceRoot) : null;
  const checkpointId = checkpoint?.id ?? null;

  let mutatedInTurn = false;
  const trackedEmit = (ev: AgentSseEvent) => {
    if (ev.type === 'file_applied' || ev.type === 'checkpoint_updated') {
      mutatedInTurn = true;
    }
    emit(ev);
  };

  try {
    const supportsAnthropicApi =
      ollamaStatus.anthropicApiSupported ?? (await probeOllamaAnthropicMessagesSupport(effectiveOllamaUrl));

    const runOneAgentPass = async (passPrompt: string, passHistory?: Array<{ role: string; content: string }>) => {
      if (supportsAnthropicApi) {
        const sdkHandled = await runClaudeAgentSdkTurn(
          {
            prompt: passPrompt,
            history: passHistory,
            ollamaUrl: effectiveOllamaUrl,
            model: chosenModel,
            contextLength: ctxLen,
            permissionRules,
            checkpointId,
            workspaceRoot: getWorkspaceRoot() || workspaceRoot,
            activeFilePath: params.activeFilePath,
            ragContext,
            projectRulesBlock,
            pinnedFilesBlock,
            gateFeedbackBlock,
            abortSignal: params.abortSignal,
          },
          trackedEmit,
        );
        if (sdkHandled) return;
      }

      await runOllamaNativeChat(
        {
          prompt: passPrompt,
          history: passHistory,
          ollamaUrl: effectiveOllamaUrl,
          model: chosenModel,
          contextLength: ctxLen,
          temperature: sampling.temperature,
          topP: sampling.topP,
          repeatPenalty: sampling.repeatPenalty,
          permissionRules,
          checkpointId,
          workspaceRoot: getWorkspaceRoot() || workspaceRoot,
          activeFilePath: params.activeFilePath,
          ragContext,
          projectRulesBlock,
          pinnedFilesBlock,
          gateFeedbackBlock,
          abortSignal: params.abortSignal,
        },
        trackedEmit,
      );
    };

    await runOneAgentPass(params.prompt, compactResult.history);

    // Autonomous Verify-and-Fix Loop when files were modified
    const activeRoot = getWorkspaceRoot() || workspaceRoot;
    if (params.autoVerify && mutatedInTurn && activeRoot && !params.abortSignal?.aborted) {
      const verifyCfg = getVerifyConfig(activeRoot);
      const verifyCmd = verifyCfg.effectiveCommand;
      if (verifyCmd) {
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          if (params.abortSignal?.aborted) break;
          const traceId = crypto.randomUUID();
          emit({
            type: 'tool_trace',
            trace: {
              id: traceId,
              toolName: 'Verify',
              inputSummary: verifyCmd,
              status: 'running',
            },
          });
          const execRes = await runTerminalCommand(verifyCmd, activeRoot, 45000, params.abortSignal);
          const verifyResult = formatVerifyOutput(execRes, verifyCmd, attempt);
          emit({
            type: 'tool_trace',
            trace: {
              id: traceId,
              toolName: 'Verify',
              inputSummary: verifyCmd,
              status: verifyResult.passed ? 'completed' : 'error',
              outputSummary: verifyResult.passed
                ? `passed (${verifyResult.durationMs}ms)`
                : `failed exit ${verifyResult.exitCode ?? '?'}`,
            },
          });
          emit({ type: 'verify_result', result: verifyResult });

          if (verifyResult.passed || attempt >= 2 || params.abortSignal?.aborted) {
            break;
          }

          emit({
            type: 'text_delta',
            delta: `\n\nAuto-verify failed (\`${verifyCmd}\`). Fixing errors...\n\n`,
          });

          const fixPrompt = `The automatic verification command \`${verifyCmd}\` failed with exit code ${verifyResult.exitCode ?? '?'}.\n\nOutput:\n\`\`\`\n${verifyResult.output.slice(-2500)}\n\`\`\`\n\nFix the root cause in the workspace files directly.`;
          await runOneAgentPass(fixPrompt, [
            ...compactResult.history.slice(-2),
            { role: 'user', content: params.prompt },
          ]);
        }
      }
    }

    emit({ type: 'done' });
  } catch (err) {
    if ((err as Error).name !== 'AbortError') {
      const msg = err instanceof Error ? err.message : 'Agent execution failed';
      emit({ type: 'error', message: msg });
    }
    emit({ type: 'done' });
  }
}
