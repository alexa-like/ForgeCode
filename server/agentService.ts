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
  TerminalPermissionRules,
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
import {
  createDefaultPermissionRules,
  evaluateTerminalCommandPermission,
  normalizePermissionRules,
} from './permissionService.js';
import { formatVerifyOutput, getVerifyConfig } from './verifyService.js';
import { runClaudeAgentSdkMiddleware } from './claudeAgentRunner.js';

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

function loadWorkspacePermissionRules(
  workspaceRoot: string | null,
  autoRunTerminal: boolean,
): TerminalPermissionRules {
  if (workspaceRoot) {
    const cfgPath = path.join(workspaceRoot, '.forgecode', 'permissions.json');
    if (fs.existsSync(cfgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
        return normalizePermissionRules(parsed, autoRunTerminal);
      } catch {
        // Fallback to default rules
      }
    }
  }
  return createDefaultPermissionRules(autoRunTerminal);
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
    'list_files',
    'list_dir',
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
    'verify_project',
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
      : rawName === 'list_dir'
        ? 'list_files'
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

function collectToolCallsFromJsonValue(
  val: unknown,
  out: Array<{ name: string; args: Record<string, unknown> }>,
): void {
  if (Array.isArray(val)) {
    for (const item of val) {
      const call = parseSingleToolCallValue(item);
      if (call) out.push(call);
    }
    return;
  }
  const single = parseSingleToolCallValue(val);
  if (single) out.push(single);
}

function extractBalancedJsonObjects(text: string): unknown[] {
  const parsedList: unknown[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '{' && text[i] !== '[') {
      i += 1;
      continue;
    }
    const openChar = text[i];
    const closeChar = openChar === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    let endIdx = -1;

    for (let j = i; j < text.length; j += 1) {
      const ch = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') {
          inString = true;
        } else if (ch === openChar) {
          depth += 1;
        } else if (ch === closeChar) {
          depth -= 1;
          if (depth === 0) {
            endIdx = j;
            break;
          }
        }
      }
    }

    if (endIdx !== -1) {
      const candidate = text.slice(i, endIdx + 1);
      try {
        parsedList.push(JSON.parse(candidate));
        i = endIdx + 1;
        continue;
      } catch {
        // Keep scanning forward
      }
    }
    i += 1;
  }
  return parsedList;
}

export function extractToolCallsFromText(
  raw: string,
): Array<{ name: string; args: Record<string, unknown> }> {
  const results: Array<{ name: string; args: Record<string, unknown> }> = [];
  const trimmed = raw.trim();
  if (!trimmed) return results;

  // 1. All <tool_call>...</tool_call> tags (including trailing unclosed tag)
  const tagRegex = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(trimmed)) !== null) {
    const inner = tagMatch[1].trim();
    if (!inner) continue;
    try {
      collectToolCallsFromJsonValue(JSON.parse(inner), results);
    } catch {
      for (const obj of extractBalancedJsonObjects(inner)) {
        collectToolCallsFromJsonValue(obj, results);
      }
    }
  }
  if (results.length > 0) return results;

  // 2. All ```json ... ``` or ``` ... ``` blocks
  const blockRegex = /```(?:json|tool_call)?\s*\n?([\s\S]*?)```/gi;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = blockRegex.exec(trimmed)) !== null) {
    const inner = blockMatch[1].trim();
    if (!inner || (!inner.startsWith('{') && !inner.startsWith('['))) continue;
    try {
      collectToolCallsFromJsonValue(JSON.parse(inner), results);
    } catch {
      for (const obj of extractBalancedJsonObjects(inner)) {
        collectToolCallsFromJsonValue(obj, results);
      }
    }
  }
  if (results.length > 0) return results;

  // 3. Direct or multi-object JSON anywhere in raw text
  for (const obj of extractBalancedJsonObjects(trimmed)) {
    collectToolCallsFromJsonValue(obj, results);
  }

  return results;
}

export function isActionableBuildOrEditPrompt(prompt: string): boolean {
  const lower = prompt.toLowerCase().trim();
  if (!lower) return false;
  if (/^(hi|hello|hey|thanks|thank you|good morning|good evening)[!.?\s]*$/.test(lower)) {
    return false;
  }
  return /\b(create|build|make|add|update|edit|modify|change|fix|refactor|style|css|html|component|landing page|page|app|website|script|write|implement|scaffold|delete|remove|rename|run|test|verify|check|lint|install|setup|debug|audit)\b/.test(
    lower,
  );
}

export function requiresVerificationPrompt(prompt: string): boolean {
  const lower = prompt.toLowerCase();
  return /\b(verify|verification|check|test|tests|build|lint|typecheck|validate)\b/.test(lower);
}

interface ExtractedFence {
  lang: string;
  content: string;
  contextBefore: string;
}

function parseMarkdownCodeFences(markdown: string): ExtractedFence[] {
  const fences: ExtractedFence[] = [];
  const regex = /```([a-zA-Z0-9_.-]*)\s*\r?\n([\s\S]*?)```/g;
  let lastEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(markdown)) !== null) {
    const before = markdown.slice(Math.max(lastEnd, match.index - 260), match.index);
    fences.push({
      lang: (match[1] || '').toLowerCase(),
      content: match[2].trimEnd(),
      contextBefore: before,
    });
    lastEnd = regex.lastIndex;
  }
  return fences;
}

function inferPathFromContext(contextBefore: string, lang: string): string | null {
  const allowedExts =
    'html|htm|css|scss|js|jsx|ts|tsx|mjs|cjs|json|py|rs|toml|md|txt|sh|yml|yaml|sql';
  const explicitRegex = new RegExp(
    `(?:[\`"'\\s(\\/]|^)([a-zA-Z0-9_./-]+\\.(?:${allowedExts}))(?:[\`"'\\s):]|$)`,
    'gi',
  );
  const matches: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = explicitRegex.exec(contextBefore)) !== null) {
    const candidate = m[1].replace(/^\.\//, '');
    if (!candidate.startsWith('http') && !candidate.includes('..')) {
      matches.push(candidate);
    }
  }
  if (matches.length > 0) {
    const last = matches[matches.length - 1];
    // Prefer extension matching the fence language if available
    const ext = path.extname(last).slice(1).toLowerCase();
    if (!lang || ext === lang || (lang === 'javascript' && ext === 'js') || (lang === 'typescript' && ext === 'ts')) {
      return last;
    }
    return last;
  }
  return null;
}

function extractReferencedAssetsFromHtml(html: string): { cssPaths: string[]; jsPaths: string[] } {
  const cssPaths: string[] = [];
  const jsPaths: string[] = [];
  const linkRegex = /<link[^>]+href=["']([^"']+\.css)["'][^>]*>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkRegex.exec(html)) !== null) {
    const href = lm[1].trim().replace(/^\.\//, '');
    if (href && !href.startsWith('http') && !href.startsWith('//')) {
      cssPaths.push(href);
    }
  }
  const scriptRegex = /<script[^>]+src=["']([^"']+\.(?:js|mjs|ts|tsx|jsx))["'][^>]*>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = scriptRegex.exec(html)) !== null) {
    const src = sm[1].trim().replace(/^\.\//, '');
    if (src && !src.startsWith('http') && !src.startsWith('//')) {
      jsPaths.push(src);
    }
  }
  return { cssPaths, jsPaths };
}

function isSafeVerificationShellCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.length > 220) return false;
  if (/^(open|start|xdg-open|google-chrome|firefox|msedge|cd\s)/i.test(trimmed)) return false;
  if (/rm\s+-rf|del\s+|rmdir|sudo\s+|curl\s+.*\|\s*sh/i.test(trimmed)) return false;
  return /^(npm|npx|pnpm|yarn|node|python|python3|pytest|cargo|tsc|ls|dir|git\s+status|htmlhint|stylelint|eslint)\b/i.test(
    trimmed,
  );
}

export function extractActionableToolsFromMarkdown(
  markdown: string,
  activeFilePath: string | undefined,
  existingFiles: string[],
  prompt: string,
): Array<{ name: string; args: Record<string, unknown> }> {
  const fences = parseMarkdownCodeFences(markdown);
  if (fences.length === 0) return [];

  const fileActions = new Map<string, { name: 'create_file' | 'propose_file_edit'; content: string; summary: string }>();
  const terminalCommands: string[] = [];
  let discoveredCssTargets: string[] = [];
  let discoveredJsTargets: string[] = [];

  for (const fence of fences) {
    const lang = fence.lang;
    const content = fence.content;
    if (!content.trim()) continue;

    if (lang === 'bash' || lang === 'sh' || lang === 'zsh' || lang === 'shell' || lang === 'powershell' || lang === 'cmd') {
      for (const line of content.split(/\r?\n/)) {
        const cleaned = line.replace(/^\$\s+/, '').trim();
        if (cleaned && !cleaned.startsWith('#') && isSafeVerificationShellCommand(cleaned)) {
          terminalCommands.push(cleaned);
        }
      }
      continue;
    }

    if (lang === 'json' && extractToolCallsFromText(fence.content).length > 0) {
      continue;
    }

    let targetPath = inferPathFromContext(fence.contextBefore, lang);

    if (lang === 'html' || lang === 'htm') {
      if (!targetPath) {
        if (activeFilePath && /\.html?$/i.test(activeFilePath)) {
          targetPath = activeFilePath;
        } else if (existingFiles.includes('index.html')) {
          targetPath = 'index.html';
        } else {
          targetPath = 'index.html';
        }
      }
      const assets = extractReferencedAssetsFromHtml(content);
      discoveredCssTargets = [...discoveredCssTargets, ...assets.cssPaths];
      discoveredJsTargets = [...discoveredJsTargets, ...assets.jsPaths];
    } else if (lang === 'css' || lang === 'scss') {
      if (!targetPath) {
        targetPath =
          discoveredCssTargets[0] ||
          existingFiles.find((f) => /\.css$/i.test(f)) ||
          'styles.css';
      }
    } else if (lang === 'js' || lang === 'javascript' || lang === 'mjs') {
      if (!targetPath) {
        targetPath =
          discoveredJsTargets[0] ||
          (activeFilePath && /\.js$/i.test(activeFilePath) ? activeFilePath : null) ||
          'app.js';
      }
    } else if (!targetPath && activeFilePath) {
      const activeExt = path.extname(activeFilePath).slice(1).toLowerCase();
      if (activeExt === lang) {
        targetPath = activeFilePath;
      }
    }

    if (!targetPath) continue;

    const cleanTarget = targetPath.replace(/^[/\\]+/, '');
    const exists = existingFiles.includes(cleanTarget);
    fileActions.set(cleanTarget, {
      name: exists ? 'propose_file_edit' : 'create_file',
      content,
      summary: `${exists ? 'Update' : 'Create'} ${cleanTarget}`,
    });
  }

  const tools: Array<{ name: string; args: Record<string, unknown> }> = [];
  for (const [filePath, action] of fileActions.entries()) {
    tools.push({
      name: action.name,
      args: {
        path: filePath,
        content: action.content,
        summary: action.summary,
      },
    });
  }

  for (const cmd of terminalCommands.slice(0, 2)) {
    tools.push({
      name: 'run_terminal',
      args: {
        command: cmd,
        reason: 'Run command extracted from implementation plan',
      },
    });
  }

  if (tools.length > 0 && requiresVerificationPrompt(prompt) && terminalCommands.length === 0) {
    tools.push({
      name: 'verify_project',
      args: {
        reason: 'Verify modified workspace files and assets',
      },
    });
  }

  return tools;
}

async function runStaticProjectVerification(workspaceRoot: string): Promise<{
  passed: boolean;
  command: string;
  exitCode: number;
  output: string;
  durationMs: number;
}> {
  const started = Date.now();
  const files = listAllCodeFilePaths(workspaceRoot);
  const issues: string[] = [];
  const checked: string[] = [];

  for (const rel of files) {
    if (!/\.(html?|css)$/i.test(rel)) continue;
    checked.push(rel);
    let content = '';
    try {
      content = readFileSafe(rel).content;
    } catch {
      issues.push(`Unable to read ${rel}`);
      continue;
    }

    if (!content.trim()) {
      issues.push(`${rel} is empty`);
      continue;
    }

    if (/\.html?$/i.test(rel)) {
      const assets = extractReferencedAssetsFromHtml(content);
      const htmlDir = path.posix.dirname(rel);
      for (const asset of [...assets.cssPaths, ...assets.jsPaths]) {
        const joined = htmlDir === '.' ? asset : path.posix.join(htmlDir, asset);
        try {
          const abs = resolveConfinedPath(joined, workspaceRoot);
          if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
            issues.push(`${rel}: referenced asset "${asset}" does not exist on disk`);
          }
        } catch {
          issues.push(`${rel}: invalid asset path "${asset}"`);
        }
      }
    }

    if (/\.css$/i.test(rel)) {
      let depth = 0;
      for (const ch of content) {
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        if (depth < 0) {
          issues.push(`${rel}: unexpected closing brace "}"`);
          break;
        }
      }
      if (depth > 0) {
        issues.push(`${rel}: ${depth} unclosed CSS brace(s)`);
      }
    }
  }

  const passed = issues.length === 0 && checked.length > 0;
  const output = passed
    ? `Verified ${checked.length} workspace file(s) (${checked.join(', ')}): all HTML asset links and CSS blocks passed.`
    : issues.length > 0
      ? `Verification failed:\n- ${issues.join('\n- ')}`
      : 'No verifiable HTML/CSS/build target files found in workspace.';

  return {
    passed,
    command: 'forgecode-verify (workspace static & build check)',
    exitCode: passed ? 0 : 1,
    output,
    durationMs: Date.now() - started,
  };
}

async function executeAgentTool(
  workspaceRoot: string | null,
  name: string,
  args: Record<string, unknown>,
  autoApplyEdits: boolean,
  autoRunTerminal: boolean,
  permissionRules: TerminalPermissionRules,
  emit: (event: AgentSseEvent) => void,
): Promise<{ output: string; mutatedFile: boolean; ranCommand: boolean }> {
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
      return {
        output: `Initialized project workspace "${info.name}" at ${info.rootPath}.`,
        mutatedFile: false,
        ranCommand: false,
      };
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
      return { output: `Error initializing project: ${msg}`, mutatedFile: false, ranCommand: false };
    }
  }

  if (name === 'list_files') {
    const currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      return {
        output: 'No project folder is open yet. Call init_workspace first.',
        mutatedFile: false,
        ranCommand: false,
      };
    }
    const files = listAllCodeFilePaths(currentRoot);
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Read',
        inputSummary: 'Workspace files',
        status: 'completed',
        outputSummary: `${files.length} files`,
      },
    });
    return {
      output: files.length > 0 ? files.join('\n') : '(empty workspace folder)',
      mutatedFile: false,
      ranCommand: false,
    };
  }

  if (name === 'create_file') {
    let currentRoot = getWorkspaceRoot() || workspaceRoot;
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

    let original = '';
    try {
      original = readFileSafe(relPath).content;
    } catch {
      original = '';
    }

    if (autoApplyEdits) {
      writeFileSafe(relPath, content);
      emit({
        type: 'workspace_updated',
        info: getWorkspaceInfo(),
        tree: getFileTree().tree,
      });
    }

    const proposal: DiffProposal = {
      id: crypto.randomUUID(),
      filePath: relPath,
      originalContent: original,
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
        status: autoApplyEdits ? 'completed' : 'queued',
        outputSummary: autoApplyEdits
          ? `${content.length} bytes written to disk`
          : 'Queued in Diff Reviewer',
      },
    });
    emit({ type: 'diff_proposal', proposal });

    return {
      output: autoApplyEdits
        ? `Successfully created file "${relPath}" on disk (${content.length} bytes).`
        : `Queued file creation "${relPath}" in Diff Reviewer for approval.`,
      mutatedFile: autoApplyEdits,
      ranCommand: false,
    };
  }

  if (name === 'create_folder') {
    let currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      const initRes = initWorkspaceProject('my-project');
      currentRoot = initRes.info.rootPath;
      emit({ type: 'workspace_updated', info: initRes.info, tree: initRes.tree });
    }

    const rawPath = String(args.path || args.folderPath || args.dir || '');
    try {
      const createdRel = createFolderSafe(rawPath);
      emit({
        type: 'workspace_updated',
        info: getWorkspaceInfo(),
        tree: getFileTree().tree,
      });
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
      return {
        output: `Successfully created directory "${createdRel}" on disk.`,
        mutatedFile: false,
        ranCommand: false,
      };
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
      return {
        output: `Error creating directory "${rawPath}": ${msg}`,
        mutatedFile: false,
        ranCommand: false,
      };
    }
  }

  if (name === 'read_file') {
    const currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      return {
        output: 'Error: No project folder is open yet. Call init_workspace first.',
        mutatedFile: false,
        ranCommand: false,
      };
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
      return { output: file.content, mutatedFile: false, ranCommand: false };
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
      return {
        output: `Error reading file ${targetPath}: ${msg}`,
        mutatedFile: false,
        ranCommand: false,
      };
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
      emit({
        type: 'workspace_updated',
        info: getWorkspaceInfo(),
        tree: getFileTree().tree,
      });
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

    return {
      output: autoApplyEdits
        ? `Applied update to ${relPath} (${proposed.length} bytes written).`
        : `Queued diff proposal for ${relPath} in ForgeCode Diff Reviewer for user approval.`,
      mutatedFile: autoApplyEdits,
      ranCommand: false,
    };
  }

  if (name === 'verify_project') {
    const currentRoot = getWorkspaceRoot() || workspaceRoot;
    if (!currentRoot) {
      return {
        output: 'No project folder open to verify.',
        mutatedFile: false,
        ranCommand: true,
      };
    }
    const cfg = getVerifyConfig(currentRoot);
    if (cfg.effectiveCommand) {
      const cmd = cfg.effectiveCommand;
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Verify',
          inputSummary: cmd,
          status: 'running',
        },
      });
      const res = await runTerminalCommand(cmd, currentRoot, 45000);
      const formatted = formatVerifyOutput(res, cmd);
      emit({
        type: 'tool_trace',
        trace: {
          id: traceId,
          toolName: 'Verify',
          inputSummary: cmd,
          status: formatted.passed ? 'completed' : 'error',
          outputSummary: `exit ${formatted.exitCode ?? '?'}`,
        },
      });
      emit({
        type: 'terminal_proposal',
        proposal: {
          id: crypto.randomUUID(),
          command: cmd,
          reason: 'Autonomous project verification',
          status: 'executed',
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
          createdAt: Date.now(),
        },
      });
      return {
        output: `Verification (${cmd}) ${formatted.passed ? 'PASSED' : 'FAILED'} (exit ${formatted.exitCode}):\n${formatted.output}`,
        mutatedFile: false,
        ranCommand: true,
      };
    }

    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Verify',
        inputSummary: 'Static HTML/CSS & asset check',
        status: 'running',
      },
    });
    const staticRes = await runStaticProjectVerification(currentRoot);
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Verify',
        inputSummary: staticRes.command,
        status: staticRes.passed ? 'completed' : 'error',
        outputSummary: staticRes.passed ? 'Passed' : 'Issues found',
      },
    });
    emit({
      type: 'terminal_proposal',
      proposal: {
        id: crypto.randomUUID(),
        command: staticRes.command,
        reason: 'Autonomous static asset & syntax verification',
        status: 'executed',
        stdout: staticRes.output,
        stderr: '',
        exitCode: staticRes.exitCode,
        createdAt: Date.now(),
      },
    });
    return {
      output: staticRes.output,
      mutatedFile: false,
      ranCommand: true,
    };
  }

  if (name === 'run_terminal') {
    const cmd = String(args.command || '').trim();
    const reason = String(args.reason || 'Run workspace terminal command');
    const execCwd = getWorkspaceRoot() || workspaceRoot || os.homedir();

    if (!cmd) {
      return { output: 'Error: command cannot be empty.', mutatedFile: false, ranCommand: false };
    }

    const perm = autoRunTerminal
      ? { allowed: true, reason: 'Full Auto enabled' }
      : evaluateTerminalCommandPermission(cmd, permissionRules);

    if (perm.allowed) {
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
      return {
        output: `Exit ${execRes.exitCode}\nSTDOUT:\n${execRes.stdout}\nSTDERR:\n${execRes.stderr}`,
        mutatedFile: false,
        ranCommand: true,
      };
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
        reason: `${reason} (${perm.reason})`,
        status: 'pending',
        createdAt: Date.now(),
      },
    });
    return {
      output: `Command "${cmd}" queued in ForgeCode PC Terminal tab for user review (${perm.reason}).`,
      mutatedFile: false,
      ranCommand: true,
    };
  }

  return { output: `Unsupported tool: ${name}`, mutatedFile: false, ranCommand: false };
}

interface StreamTurnParams {
  endpoint: string;
  model: string;
  contextLength: number;
  temperature: number;
  topP: number;
  repeatPenalty: number;
  tools: unknown[];
  messages: Array<{ role: string; content?: string; tool_calls?: unknown[] }>;
  streamTextToUi: boolean;
  abortSignal?: AbortSignal;
  emit: (event: AgentSseEvent) => void;
}

async function runSingleOllamaChatTurn(params: StreamTurnParams): Promise<{
  fullContent: string;
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  streamedToUi: boolean;
}> {
  const res = await fetch(params.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: params.model,
      stream: true,
      keep_alive: '15m',
      tools: params.tools,
      messages: params.messages,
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
  let isBufferingToolCall = !params.streamTextToUi;
  let checkedToolCallStart = false;
  let streamedToUi = false;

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
          isBufferingToolCall = true;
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

          if (params.streamTextToUi && !isBufferingToolCall) {
            streamedToUi = true;
            params.emit({ type: 'text_delta', delta: txt });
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
    const rawName = ntc.function?.name || ntc.name || '';
    let args = ntc.function?.arguments || ntc.arguments || {};
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    const normalized = parseSingleToolCallValue({ name: rawName, arguments: args });
    if (normalized) {
      finalToolCalls.push(normalized);
    } else if (rawName) {
      finalToolCalls.push({
        name: rawName,
        args: typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {},
      });
    }
  }

  if (finalToolCalls.length === 0) {
    finalToolCalls = extractToolCallsFromText(fullContent);
  }

  return { fullContent, toolCalls: finalToolCalls, streamedToUi };
}

async function runOllamaAutonomousMiddleware(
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
    permissionRules: TerminalPermissionRules;
    workspaceRoot: string | null;
    activeFilePath?: string;
    activeFilePreview?: string;
    workspaceFiles: string[];
    ragContext: string;
    abortSignal?: AbortSignal;
  },
  emit: (event: AgentSseEvent) => void,
): Promise<void> {
  emit({ type: 'mode', label: `Ollama Agent (${params.model})` });

  const tools = [
    {
      type: 'function',
      function: {
        name: 'init_workspace',
        description:
          'Initialize a new project folder on the user PC and set it as the active workspace when no folder is open.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Project name without spaces' },
            description: { type: 'string', description: 'Short summary' },
          },
          required: ['name'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List all files currently in the active project workspace.',
        parameters: {
          type: 'object',
          properties: {},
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
        name: 'create_file',
        description:
          'Create a new file on disk with complete runnable code. Write full code with no placeholders.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path (e.g. styles.css, src/App.tsx)' },
            content: { type: 'string', description: 'Complete file content' },
            summary: { type: 'string', description: 'Brief summary' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_folder',
        description: 'Create a directory inside the workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative directory path' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'propose_file_edit',
        description: 'Update an existing file in the workspace with complete updated content.',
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
        name: 'verify_project',
        description:
          'Automatically run the project test/build verification or static HTML/CSS asset & syntax check.',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: 'Verification purpose' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_terminal',
        description:
          'Execute a shell command in the workspace (npm test, npm run build, node, python, git status).',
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
  const fileListText = params.workspaceFiles.slice(0, 40).join('\n');
  const workspaceLine = currentRoot
    ? `Workspace folder: ${currentRoot}\nProject files:\n${fileListText || '(empty workspace folder)'}`
    : 'No project folder is currently open. Call `init_workspace` if asked to create a new project.';

  const activeFileLine = params.activeFilePath ? `Active editor file: ${params.activeFilePath}` : '';
  const activePreviewLine = params.activeFilePreview
    ? `Current content of ${params.activeFilePath}:\n\`\`\`\n${params.activeFilePreview}\n\`\`\``
    : '';
  const ragLine = params.ragContext ? `Relevant code context:\n${params.ragContext}` : '';

  const systemPrompt = [
    'You are ForgeCode Agent, an autonomous coding agent running locally on the user PC.',
    'You execute work directly on disk using tools (`read_file`, `create_file`, `propose_file_edit`, `create_folder`, `verify_project`, `run_terminal`).',
    workspaceLine,
    activeFileLine,
    activePreviewLine,
    ragLine,
    '',
    'CRITICAL AUTONOMOUS EXECUTION RULES:',
    '1. NEVER output "you can follow these steps", "Step 1:", or code tutorials for the user to copy-paste. ALWAYS invoke tools directly to create/edit files on disk.',
    '2. To edit an existing file like index.html, call `propose_file_edit` with the full updated file content.',
    '3. To add a new file like styles.css or app.js, call `create_file` with complete production-ready code.',
    '4. When asked to verify/test/check, call `verify_project` or `run_terminal` AFTER editing files.',
    '5. If native function calling is unavailable, emit `<tool_call>{"name": "create_file", "arguments": {"path": "styles.css", "content": "..."}}</tool_call>`.',
    '6. Only write a plain conversational reply for pure greetings or purely conceptual non-code questions.',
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
  const actionable = isActionableBuildOrEditPrompt(params.prompt);
  const needsVerify = requiresVerificationPrompt(params.prompt);

  let executedToolsCount = 0;
  let mutatedFilesCount = 0;
  let ranCommandCount = 0;
  let forcedCorrectionUsed = false;
  let verifyNudgeUsed = false;
  let bestCandidateMarkdown = '';
  const executionSummaries: string[] = [];

  for (let turn = 0; turn < 12; turn += 1) {
    if (params.abortSignal?.aborted) break;

    // Stream directly once tools have executed OR when prompt is pure Q&A/chat.
    // On initial turn of an actionable coding prompt, buffer first so tutorial prose can be intercepted & converted into real tool calls.
    const streamDirectly = !actionable || executedToolsCount > 0;

    const result = await runSingleOllamaChatTurn({
      endpoint,
      model: params.model,
      contextLength: params.contextLength,
      temperature: params.temperature,
      topP: params.topP,
      repeatPenalty: params.repeatPenalty,
      tools,
      messages,
      streamTextToUi: streamDirectly,
      abortSignal: params.abortSignal,
      emit,
    });

    if (result.fullContent.length > bestCandidateMarkdown.length) {
      bestCandidateMarkdown = result.fullContent;
    }

    if (result.toolCalls.length > 0) {
      const toolResultsForModel: Array<{ role: string; content: string }> = [];
      for (const call of result.toolCalls) {
        const resTool = await executeAgentTool(
          params.workspaceRoot,
          call.name,
          call.args,
          params.autoApplyEdits,
          params.autoRunTerminal,
          params.permissionRules,
          emit,
        );
        executedToolsCount += 1;
        if (resTool.mutatedFile) mutatedFilesCount += 1;
        if (resTool.ranCommand) ranCommandCount += 1;
        executionSummaries.push(`${call.name}: ${resTool.output.slice(0, 240)}`);
        toolResultsForModel.push({ role: 'tool', content: resTool.output });
      }

      messages.push({
        role: 'assistant',
        content: result.fullContent,
      });
      for (const tr of toolResultsForModel) {
        messages.push(tr);
      }
      continue;
    }

    // No tool calls returned on this turn
    if (actionable && executedToolsCount === 0 && !forcedCorrectionUsed) {
      forcedCorrectionUsed = true;
      messages.push({ role: 'assistant', content: result.fullContent });
      messages.push({
        role: 'user',
        content:
          'STOP explaining steps to the user. You are an autonomous agent with file and terminal tools. Execute the file creations/edits directly right now using tool calls (`create_file`, `propose_file_edit`, `verify_project`, `run_terminal`). Do not output tutorial prose.',
      });
      continue;
    }

    // Still 0 tool calls after correction nudge: rescue code blocks deterministically into real tool executions!
    if (actionable && executedToolsCount === 0) {
      const currentFiles = getWorkspaceRoot() ? listAllCodeFilePaths(getWorkspaceRoot()!) : params.workspaceFiles;
      const rescuedTools =
        extractActionableToolsFromMarkdown(
          bestCandidateMarkdown,
          params.activeFilePath,
          currentFiles,
          params.prompt,
        );

      if (rescuedTools.length > 0) {
        const rescueResults: string[] = [];
        for (const call of rescuedTools) {
          const resTool = await executeAgentTool(
            params.workspaceRoot,
            call.name,
            call.args,
            params.autoApplyEdits,
            params.autoRunTerminal,
            params.permissionRules,
            emit,
          );
          executedToolsCount += 1;
          if (resTool.mutatedFile) mutatedFilesCount += 1;
          if (resTool.ranCommand) ranCommandCount += 1;
          rescueResults.push(`- ${call.name}(${String(call.args.path || call.args.command || '')}): ${resTool.output}`);
          executionSummaries.push(`${call.name}: ${resTool.output.slice(0, 240)}`);
        }

        messages.push({
          role: 'assistant',
          content: bestCandidateMarkdown,
        });
        messages.push({
          role: 'user',
          content:
            `The following workspace actions have now been executed on disk:\n${rescueResults.join('\n')}\n\nProvide a concise, factual summary of the files updated/created and the verification result. Do not output full file code blocks or "Step 1" tutorials.`,
        });
        continue;
      }

      // Pure text answer with no code blocks to extract: flush buffered content
      if (!result.streamedToUi && result.fullContent.trim()) {
        emit({ type: 'text_delta', delta: result.fullContent });
      }
      break;
    }

    // Check if files were modified and user requested verification, yet no verification/terminal command ran
    if (needsVerify && mutatedFilesCount > 0 && ranCommandCount === 0) {
      if (!verifyNudgeUsed) {
        verifyNudgeUsed = true;
        messages.push({ role: 'assistant', content: result.fullContent });
        messages.push({
          role: 'user',
          content:
            'Files have been modified, but no verification check has been run yet. Call `verify_project` or `run_terminal` now to verify the changes.',
        });
        continue;
      }

      const verifyOutcome = await executeAgentTool(
        params.workspaceRoot,
        'verify_project',
        { reason: 'Autonomous post-edit verification' },
        params.autoApplyEdits,
        params.autoRunTerminal,
        params.permissionRules,
        emit,
      );
      ranCommandCount += 1;
      emit({
        type: 'text_delta',
        delta: `\n\n**Verification Result**\n${verifyOutcome.output}`,
      });
      break;
    }

    if (!result.streamedToUi && result.fullContent.trim()) {
      emit({ type: 'text_delta', delta: result.fullContent });
    }
    break;
  }

  if (actionable && executedToolsCount > 0 && executionSummaries.length > 0 && ranCommandCount === 0 && needsVerify) {
    const verifyOutcome = await executeAgentTool(
      params.workspaceRoot,
      'verify_project',
      { reason: 'Final autonomous verification' },
      params.autoApplyEdits,
      params.autoRunTerminal,
      params.permissionRules,
      emit,
    );
    emit({
      type: 'text_delta',
      delta: `\n\n**Verification Result**\n${verifyOutcome.output}`,
    });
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

  const workspaceFiles = workspaceRoot ? listAllCodeFilePaths(workspaceRoot) : [];
  let activeFilePreview: string | undefined;
  if (workspaceRoot && params.activeFilePath) {
    try {
      activeFilePreview = readFileSafe(params.activeFilePath).content.slice(0, 4000);
    } catch {
      activeFilePreview = undefined;
    }
  }

  const permissionRules = loadWorkspacePermissionRules(workspaceRoot, params.autoRunTerminal);

  try {
    // 1. Try dedicated autonomous Claude Agent SDK middleware runner when compatible
    const sdkResult = await runClaudeAgentSdkMiddleware(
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
        permissionRules,
        workspaceRoot,
        activeFilePath: params.activeFilePath,
        activeFilePreview,
        workspaceFiles,
        ragContext,
        abortSignal: params.abortSignal,
      },
      emit,
    );

    if (sdkResult.handled) {
      if (
        requiresVerificationPrompt(params.prompt) &&
        sdkResult.mutatedFiles > 0 &&
        !sdkResult.ranTerminalOrVerify
      ) {
        const verifyOutcome = await executeAgentTool(
          workspaceRoot,
          'verify_project',
          { reason: 'Autonomous post-edit verification' },
          params.autoApplyEdits,
          params.autoRunTerminal,
          permissionRules,
          emit,
        );
        emit({
          type: 'text_delta',
          delta: `\n\n**Verification Result**\n${verifyOutcome.output}`,
        });
      }
      emit({ type: 'done' });
      return;
    }

    // 2. Fallback / compact-model autonomous Ollama middleware with tool-enforcement & rescue
    await runOllamaAutonomousMiddleware(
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
        permissionRules,
        workspaceRoot,
        activeFilePath: params.activeFilePath,
        activeFilePreview,
        workspaceFiles,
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
