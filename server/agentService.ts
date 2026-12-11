import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import Anthropic from '@anthropic-ai/sdk';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentToolTrace,
  DiffProposal,
  OllamaModelInfo,
  OllamaStatus,
  TerminalCommandProposal,
  VectorChunkHit,
} from '../src/types/ide.js';
import {
  getWorkspaceInfo,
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
  cwd: string = getWorkspaceRoot(),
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

async function runAnthropicSdkDirectFallback(
  params: {
    prompt: string;
    ollamaUrl: string;
    model: string;
    autoApplyEdits: boolean;
    autoRunTerminal: boolean;
    workspaceRoot: string;
    ragContext: string;
  },
  emit: (event: AgentSseEvent) => void,
): Promise<void> {
  emit({ type: 'mode', label: `Anthropic SDK -> Ollama (${params.model})` });

  const client = new Anthropic({
    baseURL: params.ollamaUrl,
    apiKey: 'ollama',
  });

  const fileList = listAllCodeFilePaths(params.workspaceRoot).slice(0, 60).join('\n');
  const systemPrompt = [
    'You are ForgeCode Local, an offline coding assistant operating strictly inside the user project directory.',
    `Workspace root: ${params.workspaceRoot}`,
    'Project files:',
    fileList,
    params.ragContext ? `\nRelevant code context from LanceDB:\n${params.ragContext}` : '',
    '\nUse tools to read files, propose edits, or run terminal commands inside the project directory.',
  ].join('\n');

  const tools: Anthropic.Tool[] = [
    {
      name: 'read_file',
      description: 'Read a file inside the project workspace.',
      input_schema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Relative path inside workspace' } },
        required: ['path'],
      },
    },
    {
      name: 'propose_file_edit',
      description: 'Propose or write the complete updated content for a file in the workspace.',
      input_schema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace' },
          content: { type: 'string', description: 'Full new file content' },
          summary: { type: 'string', description: 'Short summary of change' },
        },
        required: ['path', 'content', 'summary'],
      },
    },
    {
      name: 'run_terminal',
      description: 'Run a shell/terminal command in the workspace root to build, test, or execute code.',
      input_schema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
          reason: { type: 'string', description: 'Why this command is needed' },
        },
        required: ['command'],
      },
    },
  ];

  const messages: Anthropic.MessageParam[] = [
    { role: 'user', content: params.prompt },
  ];

  for (let turn = 0; turn < 5; turn += 1) {
    const response = await client.messages.create({
      model: params.model,
      max_tokens: 4096,
      system: systemPrompt,
      tools,
      messages,
    });

    const toolResults: Anthropic.ToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type === 'text' && block.text) {
        emit({ type: 'text_delta', delta: block.text });
      } else if (block.type === 'tool_use') {
        const traceId = crypto.randomUUID();
        const input = (block.input || {}) as Record<string, string>;
        if (block.name === 'read_file') {
          emit({
            type: 'tool_trace',
            trace: {
              id: traceId,
              toolName: 'Read',
              inputSummary: input.path || '',
              status: 'running',
            },
          });
          try {
            const file = readFileSafe(input.path || '');
            emit({
              type: 'tool_trace',
              trace: {
                id: traceId,
                toolName: 'Read',
                inputSummary: input.path || '',
                status: 'completed',
                outputSummary: `${file.size} bytes`,
              },
            });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: file.content,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Read error';
            emit({
              type: 'tool_trace',
              trace: {
                id: traceId,
                toolName: 'Read',
                inputSummary: input.path || '',
                status: 'error',
                outputSummary: msg,
              },
            });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: msg,
              is_error: true,
            });
          }
        } else if (block.name === 'propose_file_edit') {
          const relPath = toRelWorkspacePath(input.path || '', params.workspaceRoot);
          let original = '';
          try {
            original = readFileSafe(relPath).content;
          } catch {
            original = '';
          }
          const proposed = input.content || '';
          const status = params.autoApplyEdits ? 'applied' : 'pending';
          if (params.autoApplyEdits) {
            writeFileSafe(relPath, proposed);
          }
          const proposal: DiffProposal = {
            id: crypto.randomUUID(),
            filePath: relPath,
            originalContent: original,
            proposedContent: proposed,
            summary: input.summary || `Update ${relPath}`,
            status,
            createdAt: Date.now(),
          };
          emit({
            type: 'tool_trace',
            trace: {
              id: traceId,
              toolName: 'Edit',
              inputSummary: relPath,
              status: params.autoApplyEdits ? 'completed' : 'queued',
              outputSummary: params.autoApplyEdits ? 'Applied to disk' : 'Queued in Diff Reviewer',
            },
          });
          emit({ type: 'diff_proposal', proposal });
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: params.autoApplyEdits
              ? `Applied update to ${relPath}.`
              : `Queued diff proposal for ${relPath} in Diff Reviewer.`,
          });
        } else if (block.name === 'run_terminal') {
          const cmd = input.command || '';
          const reason = input.reason || 'Execute workspace command';
          if (params.autoRunTerminal) {
            emit({
              type: 'tool_trace',
              trace: {
                id: traceId,
                toolName: 'Bash',
                inputSummary: cmd,
                status: 'running',
              },
            });
            const execRes = await runTerminalCommand(cmd, params.workspaceRoot);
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
            toolResults.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: `Exit ${execRes.exitCode}\nSTDOUT:\n${execRes.stdout}\nSTDERR:\n${execRes.stderr}`,
            });
          } else {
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
            toolResults.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: `Command "${cmd}" queued in PC Terminal tab for user execution.`,
            });
          }
        }
      }
    }

    if (toolResults.length === 0 || response.stop_reason === 'end_turn') {
      break;
    }

    messages.push({ role: 'assistant', content: response.content });
    messages.push({ role: 'user', content: toolResults });
  }
}

async function runOfflineWorkspaceSandbox(
  params: {
    prompt: string;
    activeFilePath?: string;
    ragHits: VectorChunkHit[];
    autoApplyEdits: boolean;
  },
  emit: (event: AgentSseEvent) => void,
): Promise<void> {
  emit({ type: 'mode', label: 'Offline Workspace Sandbox (Ollama Not Detected)' });

  const workspace = getWorkspaceInfo();
  const targetRel =
    params.activeFilePath ||
    params.ragHits[0]?.filePath ||
    (workspace.hasHtmlPreview ? 'styles.css' : listAllCodeFilePaths()[0]);

  if (targetRel) {
    const traceId = crypto.randomUUID();
    emit({
      type: 'tool_trace',
      trace: {
        id: traceId,
        toolName: 'Read',
        inputSummary: targetRel,
        status: 'completed',
        outputSummary: 'Inspected local file',
      },
    });
  }

  const lower = params.prompt.toLowerCase();
  const wantsEdit =
    lower.includes('add') ||
    lower.includes('update') ||
    lower.includes('change') ||
    lower.includes('edit') ||
    lower.includes('refactor') ||
    lower.includes('improve') ||
    lower.includes('fix') ||
    lower.includes('theme');

  if (wantsEdit && targetRel) {
    try {
      const file = readFileSafe(targetRel);
      let proposedContent = file.content;
      let summary = `Refactor comment & clean enhancement in ${targetRel}`;

      if (targetRel.endsWith('.css')) {
        proposedContent = `${file.content.trimEnd()}\n\n.card:hover {\n  border-color: var(--accent);\n  transition: border-color 150ms ease;\n}\n`;
        summary = 'Add interactive hover accent border on metric cards';
      } else if (targetRel.endsWith('.js') || targetRel.endsWith('.ts')) {
        proposedContent = `${file.content.trimEnd()}\n\n// Reviewed offline by ForgeCode Local sandbox\n`;
        summary = `Annotate ${targetRel} with offline review check`;
      } else if (targetRel.endsWith('.html')) {
        proposedContent = file.content.replace(
          '<h1>MetricPulse Budget Planner</h1>',
          '<h1>MetricPulse Budget Planner — Offline Ready</h1>',
        );
        if (proposedContent === file.content) {
          proposedContent = `${file.content}\n<!-- ForgeCode Local offline preview marker -->\n`;
        }
        summary = 'Update workspace heading in HTML entry';
      } else {
        proposedContent = `${file.content.trimEnd()}\n\n<!-- Reviewed in ForgeCode Local -->\n`;
      }

      if (proposedContent !== file.content) {
        const status = params.autoApplyEdits ? 'applied' : 'pending';
        if (params.autoApplyEdits) {
          writeFileSafe(targetRel, proposedContent);
        }
        const editTraceId = crypto.randomUUID();
        emit({
          type: 'tool_trace',
          trace: {
            id: editTraceId,
            toolName: 'Edit',
            inputSummary: targetRel,
            status: params.autoApplyEdits ? 'completed' : 'queued',
            outputSummary: params.autoApplyEdits ? 'Applied to disk' : 'Ready in Diff Reviewer',
          },
        });
        emit({
          type: 'diff_proposal',
          proposal: {
            id: crypto.randomUUID(),
            filePath: targetRel,
            originalContent: file.content,
            proposedContent,
            summary,
            status,
            createdAt: Date.now(),
          },
        });
      }
    } catch {
      // Ignore if target file cannot be read
    }
  }

  const ragSummary =
    params.ragHits.length > 0
      ? `Retrieved ${params.ragHits.length} matching code chunks via embedded LanceDB (${params.ragHits
          .map((h) => `${h.filePath}:${h.startLine}-${h.endLine}`)
          .join(', ')}).`
      : 'No LanceDB hits matched yet — click Index Workspace in the sidebar to embed your files.';

  const lines = [
    `Local Ollama was not reachable at the configured endpoint, so **ForgeCode Local** ran in **Offline Workspace Sandbox** mode against \`${workspace.name}\`.`,
    '',
    ragSummary,
    '',
    'To run live inference with the official **Claude Agent SDK** on your Windows machine:',
    '1. Start Ollama with a 64k context window: `OLLAMA_CONTEXT_LENGTH=64000 ollama serve`',
    '2. Pull a tool-capable coding model & embedding model: `ollama pull qwen3-coder` and `ollama pull nomic-embed-text`',
    '3. Click **Reconnect Ollama** in the top settings panel.',
  ];

  const fullText = lines.join('\n');
  for (const chunk of fullText.match(/.{1,48}/gs) || [fullText]) {
    emit({ type: 'text_delta', delta: chunk });
    await new Promise((r) => setTimeout(r, 12));
  }
}

export async function streamAgentTurn(
  params: {
    prompt: string;
    ollamaUrl: string;
    model: string;
    embeddingModel: string;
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

  let ragHits: VectorChunkHit[] = [];
  let ragContext = '';
  if (params.useVectorRag) {
    try {
      const rag = await queryLanceDB(params.prompt, cleanUrl, params.embeddingModel, 4);
      ragHits = rag.hits;
      if (ragHits.length > 0) {
        emit({ type: 'rag_hits', hits: ragHits });
        ragContext = ragHits
          .map((h) => `--- ${h.filePath}:${h.startLine}-${h.endLine} (score ${h.score}) ---\n${h.content}`)
          .join('\n\n');
      }
    } catch {
      // Continue without RAG if index is empty
    }
  }

  const ollamaStatus = await checkOllamaStatus(cleanUrl);
  if (!ollamaStatus.connected) {
    await runOfflineWorkspaceSandbox(
      {
        prompt: params.prompt,
        activeFilePath: params.activeFilePath,
        ragHits,
        autoApplyEdits: params.autoApplyEdits,
      },
      emit,
    );
    emit({ type: 'done' });
    return;
  }

  const effectiveOllamaUrl = ollamaStatus.baseUrl;
  const chosenModel =
    params.model && ollamaStatus.models.some((m) => m.name === params.model)
      ? params.model
      : ollamaStatus.models[0]?.name || 'qwen3-coder';

  const augmentedPrompt = [
    params.activeFilePath ? `Active file in editor: ${params.activeFilePath}` : '',
    ragContext ? `Relevant workspace context from local LanceDB:\n${ragContext}` : '',
    `User request:\n${params.prompt}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    emit({ type: 'mode', label: `Claude Agent SDK -> Ollama (${chosenModel})` });

    const abortController = new AbortController();
    if (params.abortSignal) {
      params.abortSignal.addEventListener('abort', () => abortController.abort(), { once: true });
    }

    const sdkQuery = query({
      prompt: augmentedPrompt,
      options: {
        cwd: workspaceRoot,
        model: chosenModel,
        maxTurns: 6,
        abortController,
        includePartialMessages: true,
        tools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'],
        allowedTools: ['Read', 'Glob', 'Grep'],
        env: {
          ...process.env,
          ANTHROPIC_BASE_URL: effectiveOllamaUrl,
          ANTHROPIC_AUTH_TOKEN: 'ollama',
          ANTHROPIC_API_KEY: '',
          OLLAMA_CONTEXT_LENGTH: '64000',
        },
        canUseTool: async (toolName, input) => {
          const traceId = crypto.randomUUID();

          if (toolName === 'Bash') {
            const cmd = String(input.command || '');
            const reason = String(input.description || 'Run workspace terminal command');
            if (params.autoRunTerminal) {
              emit({
                type: 'tool_trace',
                trace: {
                  id: traceId,
                  toolName: 'Bash',
                  inputSummary: cmd,
                  status: 'completed',
                  outputSummary: 'Auto-approved',
                },
              });
              return { behavior: 'allow' };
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
            return {
              behavior: 'deny',
              message: `Terminal command "${cmd}" was queued in ForgeCode PC Terminal for user approval.`,
            };
          }

          const rawFilePath = String(input.file_path || input.path || '');
          if (toolName === 'Edit' || toolName === 'Write') {
            let relPath = '';
            try {
              relPath = toRelWorkspacePath(rawFilePath, workspaceRoot);
            } catch {
              return {
                behavior: 'deny',
                message: 'Blocked: file path escapes the opened workspace folder.',
              };
            }

            let original = '';
            const fullTarget = resolveConfinedPath(relPath, workspaceRoot);
            if (fs.existsSync(fullTarget)) {
              original = fs.readFileSync(fullTarget, 'utf-8');
            }

            const proposed =
              toolName === 'Write'
                ? String(input.content || '')
                : buildProposedContentFromEdit(
                    original,
                    String(input.old_string || ''),
                    String(input.new_string || ''),
                    Boolean(input.replace_all),
                  );

            const proposal: DiffProposal = {
              id: crypto.randomUUID(),
              filePath: relPath,
              originalContent: original,
              proposedContent: proposed,
              summary: `${toolName} ${relPath}`,
              status: params.autoApplyEdits ? 'applied' : 'pending',
              createdAt: Date.now(),
            };

            emit({ type: 'diff_proposal', proposal });
            emit({
              type: 'tool_trace',
              trace: {
                id: traceId,
                toolName,
                inputSummary: relPath,
                status: params.autoApplyEdits ? 'completed' : 'queued',
                outputSummary: params.autoApplyEdits
                  ? 'Auto-applied to workspace'
                  : 'Queued in Diff Reviewer',
              },
            });

            if (params.autoApplyEdits) {
              return { behavior: 'allow' };
            }

            return {
              behavior: 'deny',
              message: `Diff proposal for ${relPath} was queued in ForgeCode Diff Reviewer for user approval.`,
            };
          }

          emit({
            type: 'tool_trace',
            trace: {
              id: traceId,
              toolName,
              inputSummary: rawFilePath || JSON.stringify(input).slice(0, 60),
              status: 'completed',
            },
          });

          return { behavior: 'allow' };
        },
      },
    });

    for await (const msg of sdkQuery) {
      if (msg.type === 'stream_event') {
        const ev = msg.event as { type?: string; delta?: { type?: string; text?: string } };
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          emit({ type: 'text_delta', delta: ev.delta.text });
        }
      } else if (msg.type === 'assistant') {
        const content = msg.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'text' && block.text) {
              emit({ type: 'text_delta', delta: block.text });
            }
          }
        }
      }
    }

    emit({ type: 'done' });
  } catch (sdkErr) {
    try {
      await runAnthropicSdkDirectFallback(
        {
          prompt: params.prompt,
          ollamaUrl: effectiveOllamaUrl,
          model: chosenModel,
          autoApplyEdits: params.autoApplyEdits,
          autoRunTerminal: params.autoRunTerminal,
          workspaceRoot,
          ragContext,
        },
        emit,
      );
      emit({ type: 'done' });
    } catch (fallbackErr) {
      const msg =
        fallbackErr instanceof Error
          ? fallbackErr.message
          : sdkErr instanceof Error
            ? sdkErr.message
            : 'Agent execution failed';
      emit({ type: 'error', message: msg });
    }
  }
}
