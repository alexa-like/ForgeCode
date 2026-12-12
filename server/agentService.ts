import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import type {
  AgentToolTrace,
  DiffProposal,
  FileNode,
  OllamaModelInfo,
  OllamaStatus,
  TerminalCommandProposal,
  VectorChunkHit,
  WorkspaceInfo,
} from '../src/types/ide.js';
import {
  createFolderSafe,
  getFileTree,
  getWorkspaceInfo,
  getWorkspaceRoot,
  initWorkspaceProject,
  listAllCodeFilePaths,
  readFileSafe,
  resolveConfinedPath,
  writeFileSafe,
} from './workspaceService.js';
import { queryLanceDB } from './vectorService.js';

export type AgentSseEvent =
  | { type: 'mode'; label: string }
  | { type: 'rag_hits'; hits: VectorChunkHit[] }
  | { type: 'tool_trace'; trace: AgentToolTrace }
  | { type: 'text_delta'; delta: string }
  | { type: 'diff_proposal'; proposal: DiffProposal }
  | { type: 'terminal_proposal'; proposal: TerminalCommandProposal }
  | { type: 'workspace_updated'; info: WorkspaceInfo; tree: FileNode[] }
  | { type: 'done' }
  | { type: 'error'; message: string };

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

export async function runTerminalCommand(
  command: string,
  cwd: string = getWorkspaceRoot() || os.homedir(),
  timeoutMs = 30000,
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

    let stdout = '';
    let stderr = '';
    const maxBytes = 64 * 1024;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve({
          stdout,
          stderr: `${stderr}\nCommand timed out after ${Math.round(timeoutMs / 1000)}s.`.trim(),
          exitCode: 124,
          durationMs: Date.now() - started,
        });
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < maxBytes) {
        stdout += chunk.toString('utf-8');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < maxBytes) {
        stderr += chunk.toString('utf-8');
      }
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          stdout,
          stderr: err.message,
          exitCode: 1,
          durationMs: Date.now() - started,
        });
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          stdout: stdout.slice(0, maxBytes),
          stderr: stderr.slice(0, maxBytes),
          exitCode: code,
          durationMs: Date.now() - started,
        });
      }
    });
  });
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

  return {
    connected: true,
    baseUrl: effectiveUrl,
    models: allModels,
    embeddingModels: embeddingModels.length > 0 ? embeddingModels : ['nomic-embed-text'],
    recommendedContextLength: 64000,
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

function buildProposedContentFromEdit(
  original: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): string {
  if (!oldString) {
    return newString;
  }
  if (replaceAll) {
    return original.split(oldString).join(newString);
  }
  const idx = original.indexOf(oldString);
  if (idx === -1) {
    return original;
  }
  return original.slice(0, idx) + newString + original.slice(idx + oldString.length);
}

function toRelWorkspacePath(rawPath: string, workspaceRoot: string): string {
  const resolved = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : resolveConfinedPath(rawPath, workspaceRoot);

  if (
    resolved !== workspaceRoot &&
    !resolved.startsWith(workspaceRoot + path.sep)
  ) {
    throw new Error('Tool path escapes workspace boundary.');
  }
  return path.relative(workspaceRoot, resolved).split(path.sep).join('/');
}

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

  const validTools = [
    'init_workspace',
    'init_project',
    'create_project',
    'create_file',
    'write_file',
    'create_folder',
    'make_directory',
    'mkdir',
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
  ];
  if (!validTools.includes(rawName)) return null;

  const normalizedName =
    rawName === 'init_project' || rawName === 'create_project'
      ? 'init_workspace'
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

export function extractToolCallsFromText(
  raw: string,
): Array<{ name: string; args: Record<string, unknown> }> {
  const results: Array<{ name: string; args: Record<string, unknown> }> = [];
  const trimmed = raw.trim();
  if (!trimmed) return results;

  // 1. Tagged <tool_call>...</tool_call>
  const startTag = trimmed.indexOf('<tool_call>');
  if (startTag !== -1) {
    const afterStart = trimmed.slice(startTag + 11);
    const endIdx = afterStart.indexOf('</tool_call>');
    const inner = (endIdx !== -1 ? afterStart.slice(0, endIdx) : afterStart).trim();
    try {
      const parsed = JSON.parse(inner);
      const call = parseSingleToolCallValue(parsed);
      if (call) {
        results.push(call);
        return results;
      }
    } catch {
      // Not valid json
    }
  }

  // 2. Codeblocks ```json ... ```
  const startBlock = trimmed.indexOf('```');
  if (startBlock !== -1) {
    let afterTick = trimmed.slice(startBlock + 3);
    if (afterTick.startsWith('json')) {
      afterTick = afterTick.slice(4);
    }
    const endTick = afterTick.indexOf('```');
    const inner = (endTick !== -1 ? afterTick.slice(0, endTick) : afterTick).trim();
    try {
      const parsed = JSON.parse(inner);
      const call = parseSingleToolCallValue(parsed);
      if (call) {
        results.push(call);
        return results;
      }
    } catch {
      // Not valid json
    }
  }

  // 3. Direct JSON object: e.g. {"name": "read_file", ...}
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(candidate);
      const call = parseSingleToolCallValue(parsed);
      if (call) {
        results.push(call);
        return results;
      }
    } catch {
      // Not valid json
    }
  }

  // 4. Direct JSON array: [{"name": ...}]
  const firstBracket = trimmed.indexOf('[');
  const lastBracket = trimmed.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    const candidate = trimmed.slice(firstBracket, lastBracket + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const call = parseSingleToolCallValue(item);
          if (call) results.push(call);
        }
      }
    } catch {
      // Not valid json
    }
  }

  return results;
}

async function executeAgentTool(
  workspaceRoot: string | null,
  name: string,
  args: Record<string, unknown>,
  autoApplyEdits: boolean,
  autoRunTerminal: boolean,
  emit: (event: AgentSseEvent) => void,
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

  if (name === 'create_file') {
    let currentRoot = getWorkspaceRoot();
    if (!currentRoot) {
      const initRes = initWorkspaceProject('my-project');
      currentRoot = initRes.info.rootPath;
      emit({ type: 'workspace_updated', info: initRes.info, tree: initRes.tree });
    }

    const rawPath = String(args.path || args.filePath || '');
    let relPath = '';
    try {
      relPath = toRelWorkspacePath(rawPath, currentRoot);
    } catch {
      relPath = rawPath.replace(/^[/\\]+/, '');
    }

    const content = String(args.content || args.code || '');
    const summary = String(args.summary || `Create ${relPath}`);

    writeFileSafe(relPath, content);

    const proposal: DiffProposal = {
      id: crypto.randomUUID(),
      filePath: relPath,
      originalContent: '',
      proposedContent: content,
      summary,
      status: autoApplyEdits ? 'applied' : 'pending',
      createdAt: Date.now(),
    };

    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Write',
        inputSummary: relPath,
        status: 'completed',
        outputSummary: `${content.length} bytes written to PC`,
      },
    });
    emit({ type: 'diff_proposal', proposal });

    return `Successfully created file "${relPath}" on PC (${content.length} bytes).`;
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
      return `Successfully created directory "${createdRel}" on PC.`;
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
      const file = readFileSafe(targetPath);
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Read',
          inputSummary: targetPath,
          status: 'completed',
          outputSummary: `${file.size} bytes`,
        },
      });
      return file.content;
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
    } catch {
      relPath = rawPath.replace(/^[/\\]+/, '');
    }

    let original = '';
    try {
      original = readFileSafe(relPath).content;
    } catch {
      original = '';
    }

    const proposed = String(args.content || '');
    const summary = String(args.summary || `Update ${relPath}`);
    const status = autoApplyEdits ? 'applied' : 'pending';

    if (autoApplyEdits) {
      writeFileSafe(relPath, proposed);
    }

    const proposal: DiffProposal = {
      id: crypto.randomUUID(),
      filePath: relPath,
      originalContent: original,
      proposedContent: proposed,
      summary,
      status,
      createdAt: Date.now(),
    };

    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Edit',
        inputSummary: relPath,
        status: autoApplyEdits ? 'completed' : 'queued',
        outputSummary: autoApplyEdits ? 'Applied to disk' : 'Queued in Diff Reviewer',
      },
    });
    emit({ type: 'diff_proposal', proposal });

    return autoApplyEdits
      ? `Applied update to ${relPath} (${proposed.length} bytes written).`
      : `Queued diff proposal for ${relPath} in ForgeCode Diff Reviewer for user approval.`;
  }

  if (name === 'run_terminal') {
    const cmd = String(args.command || '');
    const reason = String(args.reason || 'Run workspace terminal command');
    const execCwd = getWorkspaceRoot() || workspaceRoot || os.homedir();

    if (autoRunTerminal) {
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Bash',
          inputSummary: cmd,
          status: 'running',
        },
      });
      const execRes = await runTerminalCommand(cmd, execCwd);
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
      return `Exit ${execRes.exitCode}\nSTDOUT:\n${execRes.stdout}\nSTDERR:\n${execRes.stderr}`;
    }

    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Bash',
        inputSummary: cmd,
        status: 'queued',
        outputSummary: 'Queued in PC Terminal',
      },
    });
    emit({
      type: 'terminal_proposal',
      proposal: {
        id: crypto.randomUUID(),
        command: cmd,
        reason,
        status: 'pending',
        createdAt: Date.now(),
      },
    });
    return `Command "${cmd}" queued in ForgeCode PC Terminal tab for user review.`;
  }

  return `Unsupported tool: ${name}`;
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
    autoApplyEdits: boolean;
    autoRunTerminal: boolean;
    workspaceRoot: string | null;
    activeFilePath?: string;
    ragContext: string;
    abortSignal?: AbortSignal;
  },
  emit: (event: AgentSseEvent) => void,
): Promise<void> {
  emit({ type: 'mode', label: `Ollama Agent (${params.model})` });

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
        name: 'create_file',
        description:
          'Create a new file with complete, runnable code on the user computer. Always write full, production-ready code with all imports and logic.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Relative file path inside the workspace (e.g. package.json, src/App.tsx, index.html, bot.js)',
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
        name: 'create_folder',
        description: 'Create a new directory or folder inside the workspace on the user computer.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Relative directory path to create (e.g. src/components, public, assets)',
            },
          },
          required: ['path'],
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
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'propose_file_edit',
        description: 'Update or modify an existing file in the workspace with new content.',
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
        name: 'run_terminal',
        description:
          'Execute a shell or PowerShell command on the user PC (e.g. npm install, npm run build, npx create-react-app, git status, python script.py).',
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
    ? listAllCodeFilePaths(currentRoot).slice(0, 40).join('\n')
    : '';

  const workspaceLine = currentRoot
    ? `Workspace folder: ${currentRoot}\nProject files in workspace:\n${fileList || '(empty workspace folder)'}`
    : "No project workspace folder is currently open. If the user asks to create or scaffold a new project or website, invoke `init_workspace` with the project name to create and open the folder on their PC.";

  const activeFileLine = params.activeFilePath ? `Active editor file: ${params.activeFilePath}` : '';
  const ragLine = params.ragContext ? `Relevant code context:\n${params.ragContext}` : '';

  const systemPrompt = [
    'You are ForgeCode Agent, an autonomous software development agent executing locally on the user\'s PC.',
    'You are NOT a passive conversational chatbot. You have direct access to tools to create files, create folders, edit code, and execute terminal commands on the user\'s PC.',
    workspaceLine,
    activeFileLine,
    ragLine,
    '',
    'CRITICAL AGENT RULES:',
    '1. TAKE ACTION DIRECTLY: When the user asks you to create a project, website, bot, script, feature, or run code, DO NOT just write a guide or tell them to open their terminal. YOU MUST CALL TOOLS (`init_workspace`, `create_file`, `create_folder`, `propose_file_edit`, `run_terminal`) to actually build the project and create the files on their PC.',
    '2. PROJECT CREATION: If no project folder is open and the user asks to create an app or website, call `init_workspace` first to create the directory, then call `create_file` and `create_folder` to generate all required files (package.json, HTML, CSS, source files), then call `run_terminal` to run npm install or setup commands.',
    '3. COMPLETE CODE: Always write full, production-ready code in `create_file`. Never leave "TODO" or placeholders.',
    '4. FORMAT: Always invoke tools properly. Never output raw JSON tool calls in plain text.',
    '5. GREETINGS ONLY: Only reply in simple conversational text if the user purely says "hello", "hi", or asks a purely conceptual non-code question.',
  ]
    .filter(Boolean)
    .join('\n');

  const messages: Array<{ role: string; content?: string; tool_calls?: unknown[] }> = [
    { role: 'system', content: systemPrompt },
  ];

  if (Array.isArray(params.history)) {
    for (const h of params.history) {
      if ((h.role === 'user' || h.role === 'assistant') && h.content?.trim()) {
        messages.push({ role: h.role, content: h.content.trim() });
      }
    }
  }

  messages.push({ role: 'user', content: params.prompt });

  const endpoint = `${params.ollamaUrl.replace(/\/+$/, '')}/api/chat`;

  for (let turn = 0; turn < 4; turn += 1) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: params.model,
        stream: true,
        keep_alive: '15m',
        tools,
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
                  head.startsWith('{') ||
                  head.startsWith('<tool_call') ||
                  head.startsWith('```json') ||
                  head.startsWith('[')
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

    let finalToolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    for (const ntc of nativeToolCalls) {
      const name = ntc.function?.name || ntc.name || '';
      let args = ntc.function?.arguments || ntc.arguments || {};
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          args = {};
        }
      }
      if (name) {
        finalToolCalls.push({
          name,
          args: typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {},
        });
      }
    }

    if (finalToolCalls.length === 0) {
      finalToolCalls = extractToolCallsFromText(fullContent);
    }

    if (isBufferingToolCall && finalToolCalls.length === 0 && fullContent.length > 0) {
      emit({ type: 'text_delta', delta: fullContent });
    }

    if (finalToolCalls.length === 0) {
      break;
    }

    const toolResultsForModel: Array<{ role: string; content: string }> = [];
    for (const call of finalToolCalls) {
      const out = await executeAgentTool(
        params.workspaceRoot,
        call.name,
        call.args,
        params.autoApplyEdits,
        params.autoRunTerminal,
        emit,
      );
      toolResultsForModel.push({ role: 'tool', content: out });
    }

    messages.push({
      role: 'assistant',
      content: fullContent,
    });
    for (const tr of toolResultsForModel) {
      messages.push(tr);
    }
  }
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
    autoApplyEdits: boolean;
    autoRunTerminal: boolean;
    activeFilePath?: string;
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

  try {
    await runOllamaNativeChat(
      {
        prompt: params.prompt,
        history: params.history,
        ollamaUrl: effectiveOllamaUrl,
        model: chosenModel,
        contextLength: ctxLen,
        temperature: sampling.temperature,
        topP: sampling.topP,
        repeatPenalty: sampling.repeatPenalty,
        autoApplyEdits: params.autoApplyEdits,
        autoRunTerminal: params.autoRunTerminal,
        workspaceRoot,
        activeFilePath: params.activeFilePath,
        ragContext,
        abortSignal: params.abortSignal,
      },
      emit,
    );
    emit({ type: 'done' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Agent execution failed';
    emit({ type: 'error', message: msg });
  }
}

