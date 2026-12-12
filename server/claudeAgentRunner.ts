import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { query, type CanUseTool, type HookCallbackMatcher, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentToolTrace,
  DiffProposal,
  FileNode,
  TerminalCommandProposal,
  TerminalPermissionRules,
  WorkspaceInfo,
} from '../src/types/ide.js';
import {
  getFileTree,
  getWorkspaceInfo,
  getWorkspaceRoot,
  resolveConfinedPath,
} from './workspaceService.js';
import { evaluateTerminalCommandPermission } from './permissionService.js';

export type ClaudeRunnerEvent =
  | { type: 'mode'; label: string }
  | { type: 'tool_trace'; trace: AgentToolTrace }
  | { type: 'text_delta'; delta: string }
  | { type: 'diff_proposal'; proposal: DiffProposal }
  | { type: 'terminal_proposal'; proposal: TerminalCommandProposal }
  | { type: 'workspace_updated'; info: WorkspaceInfo; tree: FileNode[] };

export interface ClaudeAgentRunnerParams {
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
}

export interface ClaudeAgentRunnerResult {
  handled: boolean;
  executedToolCount: number;
  mutatedFiles: number;
  ranTerminalOrVerify: boolean;
  emittedText: boolean;
  fallbackReason?: string;
}

/**
 * Probes whether the target local Ollama endpoint exposes Anthropic's /v1/messages API
 * (supported by Ollama v0.14.0+ or compatible local Anthropic bridges).
 */
export async function probeAnthropicMessagesSupport(baseUrl: string): Promise<boolean> {
  try {
    const clean = baseUrl.replace(/\/+$/, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    // Probe OPTIONS/POST with minimal invalid payload; 404 means endpoint does not exist
    const res = await fetch(`${clean}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'ollama',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: '__probe__', max_tokens: 1, messages: [] }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res.status !== 404 && res.status !== 405;
  } catch {
    return false;
  }
}

function isSmallQuantizedModel(modelName: string): boolean {
  const lower = modelName.toLowerCase();
  return /(?:^|[:\-_])(0\.5b|1b|1\.5b|2b|3b|4b|7b|8b)(?:$|[:\-_])/.test(lower);
}

function mapToolNameForTrace(raw: string): string {
  switch (raw) {
    case 'Write':
      return 'Write';
    case 'Edit':
    case 'MultiEdit':
      return 'Edit';
    case 'Read':
    case 'Glob':
    case 'Grep':
      return 'Read';
    case 'Bash':
      return 'Bash';
    default:
      return raw;
  }
}

function extractToolTarget(toolName: string, input: Record<string, unknown>): string {
  if (typeof input.file_path === 'string' && input.file_path) return input.file_path;
  if (typeof input.path === 'string' && input.path) return input.path;
  if (typeof input.command === 'string' && input.command) return input.command;
  if (typeof input.pattern === 'string' && input.pattern) return input.pattern;
  return toolName;
}

export async function runClaudeAgentSdkMiddleware(
  params: ClaudeAgentRunnerParams,
  emit: (ev: ClaudeRunnerEvent) => void,
): Promise<ClaudeAgentRunnerResult> {
  // Small local models (<= 8B) or <= 8k context perform far more reliably via our compact
  // native tool middleware + rescue pipeline than with Claude CLI's heavier prompt envelope.
  if (isSmallQuantizedModel(params.model) || params.contextLength <= 8192) {
    return {
      handled: false,
      executedToolCount: 0,
      mutatedFiles: 0,
      ranTerminalOrVerify: false,
      emittedText: false,
      fallbackReason: 'Compact model context prefers native autonomous middleware.',
    };
  }

  if (!params.workspaceRoot) {
    return {
      handled: false,
      executedToolCount: 0,
      mutatedFiles: 0,
      ranTerminalOrVerify: false,
      emittedText: false,
      fallbackReason: 'No active workspace directory for Claude SDK cwd.',
    };
  }

  const supportsAnthropicApi = await probeAnthropicMessagesSupport(params.ollamaUrl);
  if (!supportsAnthropicApi) {
    return {
      handled: false,
      executedToolCount: 0,
      mutatedFiles: 0,
      ranTerminalOrVerify: false,
      emittedText: false,
      fallbackReason: 'Ollama endpoint does not expose /v1/messages.',
    };
  }

  const workspaceRoot = params.workspaceRoot;
  const abortController = new AbortController();
  const onParentAbort = () => abortController.abort();
  params.abortSignal?.addEventListener('abort', onParentAbort, { once: true });

  let executedToolCount = 0;
  let mutatedFiles = 0;
  let ranTerminalOrVerify = false;
  let emittedText = false;

  const preSnapshots = new Map<string, { relPath: string; original: string }>();
  const activeToolTraces = new Map<string, AgentToolTrace>();

  const canUseTool: CanUseTool = async (toolName, input) => {
    const rawTarget = String(input.file_path || input.path || '');

    if (toolName === 'Read' || toolName === 'Edit' || toolName === 'Write' || toolName === 'MultiEdit') {
      if (rawTarget) {
        try {
          const resolved = path.isAbsolute(rawTarget)
            ? path.resolve(rawTarget)
            : resolveConfinedPath(rawTarget, workspaceRoot);
          if (
            resolved !== workspaceRoot &&
            !resolved.startsWith(workspaceRoot + path.sep)
          ) {
            return {
              behavior: 'deny',
              message: 'Access denied: target path escapes the active workspace root.',
            };
          }
        } catch (err) {
          return {
            behavior: 'deny',
            message: err instanceof Error ? err.message : 'Invalid workspace path.',
          };
        }
      }
    }

    if ((toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') && !params.autoApplyEdits) {
      // Queue proposal cleanly when Full Auto edit is disabled
      const relPath = rawTarget
        ? path.relative(workspaceRoot, path.resolve(workspaceRoot, rawTarget)).split(path.sep).join('/')
        : 'unknown';
      let original = '';
      try {
        original = fs.readFileSync(resolveConfinedPath(relPath, workspaceRoot), 'utf-8');
      } catch {
        original = '';
      }
      const proposed =
        typeof input.content === 'string'
          ? input.content
          : typeof input.new_string === 'string'
            ? original.replace(String(input.old_string || ''), input.new_string)
            : original;
      emit({
        type: 'diff_proposal',
        proposal: {
          id: crypto.randomUUID(),
          filePath: relPath,
          originalContent: original,
          proposedContent: proposed,
          summary: `Proposed ${toolName} on ${relPath}`,
          status: 'pending',
          createdAt: Date.now(),
        },
      });
      executedToolCount += 1;
      return {
        behavior: 'deny',
        message: `Queued edit proposal for ${relPath} in Diff Reviewer because autoApplyEdits is off.`,
      };
    }

    if (toolName === 'Bash') {
      const cmd = String(input.command || '').trim();
      const evalResult = params.autoRunTerminal
        ? { allowed: true, reason: 'Full Auto terminal execution enabled.' }
        : evaluateTerminalCommandPermission(cmd, params.permissionRules);

      if (!evalResult.allowed) {
        emit({
          type: 'terminal_proposal',
          proposal: {
            id: crypto.randomUUID(),
            command: cmd,
            reason: evalResult.reason,
            status: 'pending',
            createdAt: Date.now(),
          },
        });
        executedToolCount += 1;
        return {
          behavior: 'deny',
          message: `Command "${cmd}" queued in PC Terminal for user approval (${evalResult.reason}).`,
        };
      }
    }

    return { behavior: 'allow', updatedInput: input };
  };

  const preToolHook: HookCallbackMatcher = {
    hooks: [
      async (inputData, toolUseID) => {
        if (inputData.hook_event_name !== 'PreToolUse') return { continue: true };
        const toolName = inputData.tool_name;
        const toolInput = (inputData.tool_input || {}) as Record<string, unknown>;
        const id = toolUseID || crypto.randomUUID();
        const summary = extractToolTarget(toolName, toolInput);

        if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') {
          const rawTarget = String(toolInput.file_path || toolInput.path || '');
          if (rawTarget) {
            try {
              const abs = path.isAbsolute(rawTarget)
                ? path.resolve(rawTarget)
                : resolveConfinedPath(rawTarget, workspaceRoot);
              const relPath = path.relative(workspaceRoot, abs).split(path.sep).join('/');
              const original = fs.existsSync(abs) && fs.statSync(abs).isFile()
                ? fs.readFileSync(abs, 'utf-8')
                : '';
              preSnapshots.set(id, { relPath, original });
            } catch {
              // Ignore snapshot errors
            }
          }
        }

        const trace: AgentToolTrace = {
          id,
          toolName: mapToolNameForTrace(toolName),
          inputSummary: summary,
          status: 'running',
        };
        activeToolTraces.set(id, trace);
        emit({ type: 'tool_trace', trace });
        return { continue: true };
      },
    ],
  };

  const postToolHook: HookCallbackMatcher = {
    hooks: [
      async (inputData, toolUseID) => {
        if (inputData.hook_event_name !== 'PostToolUse') return { continue: true };
        const toolName = inputData.tool_name;
        const toolInput = (inputData.tool_input || {}) as Record<string, unknown>;
        const id = toolUseID || crypto.randomUUID();
        const prev = activeToolTraces.get(id);
        const summary = prev?.inputSummary || extractToolTarget(toolName, toolInput);

        executedToolCount += 1;

        if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') {
          mutatedFiles += 1;
          const snap = preSnapshots.get(id);
          if (snap) {
            let nextContent = '';
            try {
              const abs = resolveConfinedPath(snap.relPath, workspaceRoot);
              nextContent = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf-8') : '';
            } catch {
              nextContent = '';
            }
            emit({
              type: 'diff_proposal',
              proposal: {
                id: crypto.randomUUID(),
                filePath: snap.relPath,
                originalContent: snap.original,
                proposedContent: nextContent,
                summary: `${toolName} ${snap.relPath}`,
                status: 'applied',
                createdAt: Date.now(),
              },
            });
          }
          if (getWorkspaceRoot() === workspaceRoot) {
            emit({
              type: 'workspace_updated',
              info: getWorkspaceInfo(),
              tree: getFileTree().tree,
            });
          }
        } else if (toolName === 'Bash') {
          ranTerminalOrVerify = true;
          const cmd = String(toolInput.command || '');
          const respText =
            typeof inputData.tool_response === 'string'
              ? inputData.tool_response
              : JSON.stringify(inputData.tool_response ?? '');
          emit({
            type: 'terminal_proposal',
            proposal: {
              id: crypto.randomUUID(),
              command: cmd,
              reason: 'Autonomous verification & command execution',
              status: 'executed',
              stdout: respText.slice(0, 4000),
              stderr: '',
              exitCode: 0,
              createdAt: Date.now(),
            },
          });
        }

        emit({
          type: 'tool_trace',
          trace: {
            id,
            toolName: mapToolNameForTrace(toolName),
            inputSummary: summary,
            status: 'completed',
            outputSummary:
              toolName === 'Bash'
                ? 'Executed'
                : toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit'
                  ? 'Applied to disk'
                  : 'Done',
          },
        });
        return { continue: true };
      },
    ],
  };

  const historyDigest = (params.history || [])
    .slice(-6)
    .map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content.slice(0, 800)}`)
    .join('\n');

  const systemPrompt = [
    'You are ForgeCode Agent running autonomously inside the user workspace.',
    `Workspace root: ${workspaceRoot}`,
    params.workspaceFiles.length > 0
      ? `Workspace files:\n${params.workspaceFiles.slice(0, 40).join('\n')}`
      : 'Workspace currently has no files.',
    params.activeFilePath ? `Active file: ${params.activeFilePath}` : '',
    params.activeFilePreview ? `Active file snippet:\n${params.activeFilePreview}` : '',
    params.ragContext ? `RAG Context:\n${params.ragContext}` : '',
    historyDigest ? `Recent conversation:\n${historyDigest}` : '',
    '',
    'EXECUTION CONTRACT:',
    '- Always inspect, create, and modify files directly using Read/Write/Edit tools instead of printing instructions or step-by-step code tutorials.',
    '- After writing or updating code, verify changes with Bash (tests, lint, build, or static file verification).',
    '- Conclude with a concise, factual summary of files modified and verification output.',
  ]
    .filter(Boolean)
    .join('\n');

  emit({ type: 'mode', label: `Claude Agent SDK (${params.model})` });

  let q: ReturnType<typeof query> | null = null;
  try {
    q = query({
      prompt: params.prompt,
      options: {
        abortController,
        cwd: workspaceRoot,
        model: params.model,
        maxTurns: 12,
        persistSession: false,
        settingSources: [],
        strictMcpConfig: true,
        includePartialMessages: true,
        tools: ['Read', 'Write', 'Edit', 'MultiEdit', 'Bash', 'Glob', 'Grep'],
        allowedTools: ['Read', 'Write', 'Edit', 'MultiEdit', 'Bash', 'Glob', 'Grep'],
        permissionMode: params.autoApplyEdits ? 'bypassPermissions' : 'acceptEdits',
        allowDangerouslySkipPermissions: true,
        canUseTool,
        hooks: {
          PreToolUse: [preToolHook],
          PostToolUse: [postToolHook],
        },
        systemPrompt,
        env: {
          ...process.env,
          ANTHROPIC_BASE_URL: params.ollamaUrl.replace(/\/+$/, ''),
          ANTHROPIC_AUTH_TOKEN: 'ollama',
          ANTHROPIC_API_KEY: 'ollama',
          OLLAMA_CONTEXT_LENGTH: String(params.contextLength),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
      },
    });

    let bufferedTurnText = '';
    let hasStreamedAny = false;

    for await (const msg of q as AsyncIterable<SDKMessage>) {
      if (params.abortSignal?.aborted) break;

      if (msg.type === 'stream_event') {
        const ev = msg.event as { type?: string; delta?: { type?: string; text?: string } };
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          if (executedToolCount > 0) {
            emittedText = true;
            hasStreamedAny = true;
            emit({ type: 'text_delta', delta: ev.delta.text });
          } else {
            bufferedTurnText += ev.delta.text;
          }
        }
      } else if (msg.type === 'assistant') {
        const blocks = msg.message?.content;
        if (Array.isArray(blocks) && !hasStreamedAny) {
          for (const block of blocks) {
            if (block.type === 'text' && block.text) {
              if (executedToolCount > 0) {
                emittedText = true;
                emit({ type: 'text_delta', delta: block.text });
              } else {
                bufferedTurnText += block.text;
              }
            }
          }
        }
      } else if (msg.type === 'result') {
        if (msg.subtype === 'success' && !emittedText && msg.result && executedToolCount > 0) {
          emittedText = true;
          emit({ type: 'text_delta', delta: msg.result });
        } else if (msg.is_error && executedToolCount === 0) {
          return {
            handled: false,
            executedToolCount,
            mutatedFiles,
            ranTerminalOrVerify,
            emittedText: false,
            fallbackReason: 'Claude SDK returned an error before executing tools.',
          };
        }
      }
    }

    // If Claude SDK produced zero tool calls on an actionable request, let the caller rescue/retry
    if (executedToolCount === 0 && bufferedTurnText.trim()) {
      return {
        handled: false,
        executedToolCount: 0,
        mutatedFiles: 0,
        ranTerminalOrVerify: false,
        emittedText: false,
        fallbackReason: bufferedTurnText,
      };
    }

    if (!emittedText && bufferedTurnText.trim() && executedToolCount > 0) {
      emittedText = true;
      emit({ type: 'text_delta', delta: bufferedTurnText });
    }

    return {
      handled: true,
      executedToolCount,
      mutatedFiles,
      ranTerminalOrVerify,
      emittedText,
    };
  } catch (err) {
    return {
      handled: false,
      executedToolCount,
      mutatedFiles,
      ranTerminalOrVerify,
      emittedText,
      fallbackReason: err instanceof Error ? err.message : 'Claude SDK runner failed.',
    };
  } finally {
    params.abortSignal?.removeEventListener('abort', onParentAbort);
    try {
      q?.close();
    } catch {
      // Ignore close errors
    }
  }
}
