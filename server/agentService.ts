import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import type {
  AgentToolTrace,
  DiffProposal,
  OllamaModelInfo,
  OllamaStatus,
  TerminalCommandProposal,
  VectorChunkHit,
} from '../src/types/ide.js';
import {
  getWorkspaceRoot,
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

  const validTools = ['read_file', 'propose_file_edit', 'run_terminal', 'Read', 'Edit', 'Bash'];
  if (!validTools.includes(rawName)) return null;

  const normalizedName =
    rawName === 'Read'
      ? 'read_file'
      : rawName === 'Edit'
        ? 'propose_file_edit'
        : rawName === 'Bash'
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

  if (name === 'read_file') {
    if (!workspaceRoot) {
      return 'Error: No project folder is open. Ask the user to click "Open Project Folder" in the sidebar first.';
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
    if (!workspaceRoot) {
      return 'Error: No project folder is open.';
    }
    const rawPath = String(args.path || '');
    let relPath = '';
    try {
      relPath = toRelWorkspacePath(rawPath, workspaceRoot);
    } catch {
      return `Error: path escapes workspace boundary: ${rawPath}`;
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
    const execCwd = workspaceRoot || os.homedir();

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
  emit({ type: 'mode', label: `Ollama Native Chat (${params.model})` });

  const tools: Array<{
    type: 'function';
    function: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
  }> = [];

  // ONLY provide file tools if a workspace root is actually opened!
  if (params.workspaceRoot) {
    tools.push({
      type: 'function',
      function: {
        name: 'read_file',
        description:
          'Read a file inside the open project workspace. Only call this when you need to read a specific file for the user request. Never call for greetings or conversational chit-chat.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path inside workspace' },
          },
          required: ['path'],
        },
      },
    });
    tools.push({
      type: 'function',
      function: {
        name: 'propose_file_edit',
        description: 'Propose or write complete updated content for a file in the workspace.',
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
    });
  }

  tools.push({
    type: 'function',
    function: {
      name: 'run_terminal',
      description:
        'Run a shell/terminal command in the workspace directory (e.g. npm test, git status, ollama list).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run' },
          reason: { type: 'string', description: 'Why this command is needed' },
        },
        required: ['command'],
      },
    },
  });

  const fileList = params.workspaceRoot
    ? listAllCodeFilePaths(params.workspaceRoot).slice(0, 40).join('\n')
    : '';

  const workspaceLine = params.workspaceRoot
    ? `Workspace folder: ${params.workspaceRoot}\nProject files in workspace:\n${fileList || '(empty workspace folder)'}`
    : "No project workspace folder is open. If the user wants to read or edit code, advise them to click 'Open Project Folder' in the sidebar.";

  const activeFileLine = params.activeFilePath ? `Active editor file: ${params.activeFilePath}` : '';
  const ragLine = params.ragContext ? `Relevant code context:\n${params.ragContext}` : '';

  const systemPrompt = [
    'You are ForgeCode Local, an offline software development assistant.',
    workspaceLine,
    activeFileLine,
    ragLine,
    '',
    'RULES:',
    "1. GREETINGS & CASUAL CHAT: If the user says 'hello', 'hi', 'how are you', or asks a general question, reply directly with friendly, helpful plain text. DO NOT invoke any tools for greetings or general conversation.",
    "2. TOOL USAGE: Only invoke a tool when the user's task specifically requires reading, modifying, or executing files in the workspace.",
    "3. NO GUESSING: Do not assume or guess filenames like 'README.md' unless they appear in the Project files list above or the user explicitly asks for them.",
    '4. FORMAT: Never output raw JSON tool calls (like \'{"name": ...}\') in your message text. Always invoke tools properly.',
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

