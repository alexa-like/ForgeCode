import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  AtSign,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Database,
  FileCode2,
  Folder,
  History,
  MessageSquarePlus,
  Minimize2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  AgentMessage,
  ChatSessionSummary,
  ContextUsageInfo,
  FileNode,
  OllamaSamplingConfig,
  OllamaStatus,
  TerminalCommandProposal,
  TerminalPermissionMode,
  TerminalPermissionRules,
  VerifyConfig,
} from '../types/ide';

interface MentionCandidate {
  path: string;
  type: 'file' | 'directory';
}

function flattenWorkspaceMentions(nodes: FileNode[], out: MentionCandidate[] = []): MentionCandidate[] {
  for (const node of nodes) {
    out.push({ path: node.path, type: node.type });
    if (node.children && node.children.length > 0) {
      flattenWorkspaceMentions(node.children, out);
    }
  }
  return out;
}

function clientSuggestAllowPrefix(command: string): string {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (
    parts.length >= 2 &&
    ['npm', 'npx', 'git', 'cargo', 'pnpm', 'yarn'].includes(parts[0])
  ) {
    if (parts[0] === 'npm' && parts[1] === 'run' && parts[2]) {
      return `npm run ${parts[2]}`;
    }
    return `${parts[0]} ${parts[1]}`;
  }
  return parts[0];
}

interface AgentPanelProps {
  ollamaUrl: string;
  onChangeOllamaUrl: (url: string) => void;
  ollamaStatus: OllamaStatus;
  selectedModel: string;
  onChangeModel: (model: string) => void;
  embeddingModel: string;
  onChangeEmbeddingModel: (model: string) => void;
  contextLength: number;
  onChangeContextLength: (ctx: number) => void;
  sampling: OllamaSamplingConfig;
  onChangeSampling: (next: OllamaSamplingConfig) => void;
  onResetSampling: () => void;
  isWarmingModel: boolean;
  warmedModel: string | null;
  onWarmupModel: () => void;
  useVectorRag: boolean;
  onToggleVectorRag: () => void;
  permissionRules: TerminalPermissionRules;
  onChangePermissionRules: (next: TerminalPermissionRules) => void;
  autoVerify: boolean;
  onToggleAutoVerify: () => void;
  verifyConfig: VerifyConfig;
  onSaveCustomVerifyCommand: (cmd: string) => void;
  onRunManualVerify: () => void;
  isRunningVerify: boolean;
  projectRulesFile: string | null;
  fileTree: FileNode[];
  activeFilePath: string | null;
  messages: AgentMessage[];
  isStreaming: boolean;
  sessions: ChatSessionSummary[];
  activeSessionId: string;
  onSelectSession: (sessionId: string) => void;
  onCreateNewSession: () => void;
  onDeleteSession: (sessionId: string) => void;
  contextUsage: ContextUsageInfo;
  isCompacting: boolean;
  onCompactContext: () => void;
  onRestoreCheckpoint: (checkpointId: string, messageId: string) => void;
  terminalProposals: TerminalCommandProposal[];
  pendingTerminalCount: number;
  onApproveTerminalProposal: (id: string) => void;
  onRejectTerminalProposal: (id: string) => void;
  onAllowPrefixForProposal: (prefix: string, proposalId: string) => void;
  onAlwaysAllowTerminal: (proposalId?: string) => void;
  onRefreshOllama: () => void;
  onSendPrompt: (prompt: string, pinnedFiles: string[]) => void;
  onStopStream: () => void;
  onClearChat?: () => void;
  onOpenTerminalView: () => void;
  onRunTerminalCommand?: (command: string) => void;
}

const STARTER_PROMPTS = [
  'Summarize the structure and entry points of the opened workspace',
  'Inspect active code files and suggest reliability or performance fixes',
  'Run project checks or git status in the local PC terminal',
];

function renderInlineMarkdown(text: string) {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((token, idx) => {
    if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 mx-0.5 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] font-mono text-[11px] text-[var(--fc-accent)]"
        >
          {token.slice(1, -1)}
        </code>
      );
    }
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-[var(--fc-text)]">
          {token.slice(2, -2)}
        </strong>
      );
    }
    return token;
  });
}

function FormattedMessageContent({
  content,
  isActiveStream,
  onRunTerminalCommand,
  onOpenTerminalView,
}: {
  content: string;
  isActiveStream: boolean;
  onRunTerminalCommand?: (cmd: string) => void;
  onOpenTerminalView?: () => void;
}) {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

  const handleCopy = (code: string, idx: number) => {
    navigator.clipboard.writeText(code).catch(() => {});
    setCopiedIndex(idx);
    setTimeout(() => {
      setCopiedIndex((curr) => (curr === idx ? null : curr));
    }, 2000);
  };

  const handleRun = (code: string) => {
    if (onRunTerminalCommand) {
      onRunTerminalCommand(code.trim());
    }
    if (onOpenTerminalView) {
      onOpenTerminalView();
    }
  };

  const parts: Array<{ type: 'text' | 'code'; text: string; lang?: string }> = [];
  const regex = /```([a-zA-Z0-9_-]*)\n?([\s\S]*?)(?:```|$)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ type: 'text', text: content.slice(lastIndex, match.index) });
    }
    parts.push({
      type: 'code',
      lang: match[1] || '',
      text: match[2].trimEnd(),
    });
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < content.length) {
    parts.push({ type: 'text', text: content.slice(lastIndex) });
  }

  return (
    <div className="space-y-2 break-words font-sans text-xs">
      {parts.map((part, i) => {
        if (part.type === 'code') {
          const isShell =
            ['sh', 'bash', 'zsh', 'shell', 'cmd', 'powershell', 'terminal'].includes(
              part.lang?.toLowerCase() || '',
            ) ||
            /^(npm|npx|pnpm|yarn|cargo|git|ollama|python|pip|curl|node|cd)\s/m.test(part.text);

          const isCopied = copiedIndex === i;

          return (
            <div
              key={i}
              className="rounded-md border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden my-2"
            >
              <div className="flex items-center justify-between px-2.5 py-1.5 bg-[var(--fc-canvas)] border-b border-[var(--fc-border)] text-[10px] font-mono text-[var(--fc-muted)]">
                <span className="uppercase tracking-wider font-semibold text-[var(--fc-text)]">
                  {part.lang || 'code'}
                </span>
                <div className="flex items-center gap-1.5">
                  {isShell && onRunTerminalCommand && (
                    <button
                      type="button"
                      onClick={() => handleRun(part.text)}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 font-sans font-medium transition-opacity"
                      title="Run command in PC Terminal"
                    >
                      <Play className="w-2.5 h-2.5 fill-current" />
                      <span>Run in Terminal</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleCopy(part.text, i)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--fc-border)] hover:bg-[var(--fc-elevated)] hover:text-[var(--fc-text)] font-sans transition-colors"
                  >
                    {isCopied ? (
                      <>
                        <Check className="w-2.5 h-2.5 text-[var(--fc-accent)]" />
                        <span className="text-[var(--fc-accent)]">Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-2.5 h-2.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
              <pre className="p-2.5 font-mono text-[11px] leading-relaxed overflow-x-auto text-[var(--fc-text)] selection:bg-[var(--fc-accent)] selection:text-[var(--fc-accent-fg)]">
                <code>{part.text}</code>
              </pre>
            </div>
          );
        }

        return (
          <div key={i} className="whitespace-pre-wrap leading-relaxed">
            {renderInlineMarkdown(part.text)}
            {i === parts.length - 1 && isActiveStream && (
              <span
                aria-hidden="true"
                className="inline-block w-1.5 h-3.5 align-middle ml-0.5 bg-[var(--fc-accent)]"
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

interface AgentMessageCardProps {
  msg: AgentMessage;
  isActiveStream: boolean;
  elapsedMs: number;
  terminalProposals: TerminalCommandProposal[];
  onApproveTerminalProposal: (id: string) => void;
  onRejectTerminalProposal: (id: string) => void;
  onAllowPrefixForProposal: (prefix: string, proposalId: string) => void;
  onAlwaysAllowTerminal: (proposalId?: string) => void;
  onRestoreCheckpoint: (checkpointId: string, messageId: string) => void;
  onOpenTerminalView: () => void;
  onRunTerminalCommand?: (command: string) => void;
}

const AgentMessageCard = memo(function AgentMessageCard({
  msg,
  isActiveStream,
  elapsedMs,
  terminalProposals,
  onApproveTerminalProposal,
  onRejectTerminalProposal,
  onAllowPrefixForProposal,
  onAlwaysAllowTerminal,
  onRestoreCheckpoint,
  onOpenTerminalView,
  onRunTerminalCommand,
}: AgentMessageCardProps) {
  const estTokensPerSec =
    msg.role === 'assistant' &&
    typeof msg.streamChars === 'number' &&
    msg.streamChars > 0 &&
    typeof msg.streamDurationMs === 'number' &&
    msg.streamDurationMs > 50
      ? Math.max(1, Math.round((msg.streamChars / 4) / (msg.streamDurationMs / 1000)))
      : null;

  return (
    <div className={`space-y-2 ${msg.role === 'user' ? 'pl-6' : ''}`}>
      <div
        className={`rounded-lg p-3 text-xs leading-relaxed border ${
          msg.role === 'user'
            ? 'bg-[var(--fc-elevated)] border-[var(--fc-border)] text-[var(--fc-text)]'
            : 'bg-[var(--fc-canvas)] border-[var(--fc-border)] text-[var(--fc-text)]'
        }`}
      >
        <div className="flex items-center justify-between gap-2 mb-1.5 text-[11px] text-[var(--fc-muted)]">
          <span className="font-medium text-[var(--fc-text)] shrink-0">
            {msg.role === 'user' ? 'You' : 'ForgeCode Agent'}
          </span>
          <span className="truncate font-mono tabular-nums">
            {[
              msg.modeLabel,
              typeof msg.ttftMs === 'number'
                ? `${(msg.ttftMs / 1000).toFixed(2)}s first token`
                : null,
              estTokensPerSec !== null ? `${estTokensPerSec} tok/s` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </div>

        {msg.pinnedFiles && msg.pinnedFiles.length > 0 && (
          <div className="mb-1.5 text-[11px] font-mono text-[var(--fc-accent)] truncate">
            Context: {msg.pinnedFiles.map((f) => `@${f}`).join(' · ')}
          </div>
        )}

        {msg.ragHits && msg.ragHits.length > 0 && (
          <div className="mb-2 p-2 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] text-[11px] space-y-1">
            <div className="flex items-center gap-1.5 text-[var(--fc-accent)] font-medium">
              <Database className="w-3 h-3" />
              <span>LanceDB Context ({msg.ragHits.length} chunks)</span>
            </div>
            <div className="font-mono text-[var(--fc-muted)] truncate">
              {msg.ragHits.map((h) => `${h.filePath}:${h.startLine}`).join(' · ')}
            </div>
          </div>
        )}

        {msg.toolTraces && msg.toolTraces.length > 0 && (
          <div className="mb-2 space-y-1">
            {msg.toolTraces.map((trace) => (
              <div
                key={trace.id}
                className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] font-mono text-[11px]"
              >
                <span className="flex items-center gap-1.5 text-[var(--fc-text)] truncate">
                  <Wrench className="w-3 h-3 text-[var(--fc-accent)] shrink-0" />
                  {trace.toolName} {trace.inputSummary}
                </span>
                <span className="text-[var(--fc-muted)] shrink-0">
                  {trace.outputSummary || trace.status}
                </span>
              </div>
            ))}
          </div>
        )}

        <div>
          {msg.content ? (
            <FormattedMessageContent
              content={msg.content}
              isActiveStream={isActiveStream}
              onRunTerminalCommand={onRunTerminalCommand}
              onOpenTerminalView={onOpenTerminalView}
            />
          ) : isActiveStream ? (
            <span className="text-[var(--fc-muted)] font-mono tabular-nums">
              Waiting for first token... {(elapsedMs / 1000).toFixed(1)}s
            </span>
          ) : (
            ''
          )}
        </div>

        {/* Auto-Verify Result Card */}
        {msg.verifyResult && (
          <details className="mt-2.5 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden">
            <summary className="px-2.5 py-2 flex items-center justify-between gap-2 cursor-pointer select-none text-[11px]">
              <span className="flex items-center gap-1.5 font-medium truncate">
                {msg.verifyResult.passed ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                ) : (
                  <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                )}
                <span className={msg.verifyResult.passed ? 'text-emerald-400' : 'text-red-400'}>
                  Verify {msg.verifyResult.passed ? 'Passed' : 'Failed'}
                </span>
                <span className="font-mono text-[var(--fc-muted)] truncate">
                  {msg.verifyResult.command}
                </span>
              </span>
              <span className="font-mono tabular-nums text-[var(--fc-muted)] shrink-0">
                {msg.verifyResult.durationMs} ms
              </span>
            </summary>
            {msg.verifyResult.output && (
              <pre className="px-2.5 pb-2.5 pt-1 border-t border-[var(--fc-border)] font-mono text-[10px] text-[var(--fc-muted)] max-h-40 overflow-auto whitespace-pre-wrap break-words">
                {msg.verifyResult.output}
              </pre>
            )}
          </details>
        )}

        {/* Turn Checkpoint Rewind Action */}
        {msg.role === 'assistant' &&
          !isActiveStream &&
          msg.checkpointId &&
          msg.checkpointFiles &&
          msg.checkpointFiles.length > 0 && (
            <div className="mt-2.5 pt-2 border-t border-[var(--fc-border)] flex items-center justify-between gap-2">
              <span className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)] truncate">
                {msg.checkpointFiles.length} file{msg.checkpointFiles.length === 1 ? '' : 's'} changed
              </span>
              <button
                type="button"
                disabled={Boolean(msg.checkpointRestored)}
                onClick={() => onRestoreCheckpoint(msg.checkpointId!, msg.id)}
                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:border-[var(--fc-accent)] disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
              >
                <RotateCcw className="w-3 h-3" />
                {msg.checkpointRestored ? 'Rewound' : 'Rewind Turn'}
              </button>
            </div>
          )}

        {msg.proposedTerminalIds && msg.proposedTerminalIds.length > 0 && (
          <div className="mt-2.5 space-y-2">
            {msg.proposedTerminalIds.map((tid) => {
              const proposal = terminalProposals.find((p) => p.id === tid);
              if (!proposal) return null;
              if (proposal.status === 'pending') {
                const suggestedPrefix = clientSuggestAllowPrefix(proposal.command);
                return (
                  <div
                    key={tid}
                    className="p-2.5 rounded-lg border border-amber-500/40 bg-[var(--fc-surface)] space-y-2"
                  >
                    <div className="space-y-0.5">
                      <p className="text-[11px] font-medium text-amber-400">
                        {proposal.blockedByRule
                          ? `Blocked by Rule (${proposal.blockedByRule})`
                          : 'Command Permission Required'}
                      </p>
                      <p className="text-[11px] font-mono text-[var(--fc-text)] break-all">
                        $ {proposal.command}
                      </p>
                      {proposal.reason && (
                        <p className="text-[10px] text-[var(--fc-muted)]">{proposal.reason}</p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onApproveTerminalProposal(proposal.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 whitespace-nowrap"
                      >
                        <Play className="w-3 h-3" />
                        Run Once
                      </button>
                      {suggestedPrefix && (
                        <button
                          type="button"
                          onClick={() => onAllowPrefixForProposal(suggestedPrefix, proposal.id)}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-mono rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:border-[var(--fc-accent)] whitespace-nowrap"
                        >
                          Allow "{suggestedPrefix}"
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onAlwaysAllowTerminal(proposal.id)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20 whitespace-nowrap"
                      >
                        <ShieldCheck className="w-3 h-3" />
                        Always Allow
                      </button>
                      <button
                        type="button"
                        onClick={() => onRejectTerminalProposal(proposal.id)}
                        className="px-2 py-1 text-[11px] rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] whitespace-nowrap"
                      >
                        Reject
                      </button>
                    </div>
                  </div>
                );
              }
              return (
                <button
                  key={tid}
                  type="button"
                  onClick={onOpenTerminalView}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono rounded border border-[var(--fc-border)] bg-[var(--fc-surface)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:border-[var(--fc-accent)] transition-colors whitespace-nowrap"
                >
                  <Terminal className="w-3 h-3 text-[var(--fc-accent)]" />
                  <span>
                    {proposal.command.slice(0, 32)}
                    {proposal.command.length > 32 ? '...' : ''} ·{' '}
                    {proposal.status === 'executed'
                      ? `exit ${proposal.exitCode ?? '?'}`
                      : 'rejected'}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});

export function AgentPanel({
  ollamaUrl,
  onChangeOllamaUrl,
  ollamaStatus,
  selectedModel,
  onChangeModel,
  embeddingModel,
  onChangeEmbeddingModel,
  contextLength,
  onChangeContextLength,
  sampling,
  onChangeSampling,
  onResetSampling,
  isWarmingModel,
  warmedModel,
  onWarmupModel,
  useVectorRag,
  onToggleVectorRag,
  permissionRules,
  onChangePermissionRules,
  autoVerify,
  onToggleAutoVerify,
  verifyConfig,
  onSaveCustomVerifyCommand,
  onRunManualVerify,
  isRunningVerify,
  projectRulesFile,
  fileTree,
  activeFilePath,
  messages,
  isStreaming,
  sessions,
  activeSessionId,
  onSelectSession,
  onCreateNewSession,
  onDeleteSession,
  contextUsage,
  isCompacting,
  onCompactContext,
  onRestoreCheckpoint,
  terminalProposals,
  pendingTerminalCount,
  onApproveTerminalProposal,
  onRejectTerminalProposal,
  onAllowPrefixForProposal,
  onAlwaysAllowTerminal,
  onRefreshOllama,
  onSendPrompt,
  onStopStream,
  onClearChat,
  onOpenTerminalView,
  onRunTerminalCommand,
}: AgentPanelProps) {
  const [promptInput, setPromptInput] = useState('');
  const [pinnedFiles, setPinnedFiles] = useState<string[]>([]);
  const [mentionIndex, setMentionIndex] = useState(0);

  const [showConfig, setShowConfig] = useState(false);
  const [showSessions, setShowSessions] = useState(false);
  const [showRulesDrawer, setShowRulesDrawer] = useState(false);
  const [showVerifyDrawer, setShowVerifyDrawer] = useState(false);
  const [verifyDraft, setVerifyDraft] = useState(verifyConfig.customCommand);
  const [newAllowPrefix, setNewAllowPrefix] = useState('');
  const [newDenyPrefix, setNewDenyPrefix] = useState('');

  const [elapsedMs, setElapsedMs] = useState(0);
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const userScrolledUpRef = useRef(false);

  useEffect(() => {
    setVerifyDraft(verifyConfig.customCommand);
  }, [verifyConfig.customCommand]);

  useEffect(() => {
    if (!isStreaming) {
      setElapsedMs(0);
      return;
    }
    const start = Date.now();
    const timer = setInterval(() => {
      setElapsedMs(Date.now() - start);
    }, 100);
    return () => clearInterval(timer);
  }, [isStreaming]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || userScrolledUpRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, isStreaming]);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const awayFromBottom = distanceFromBottom > 80;
    userScrolledUpRef.current = awayFromBottom;
    setIsScrolledUp((prev) => (prev === awayFromBottom ? prev : awayFromBottom));
  };

  const jumpToBottom = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    userScrolledUpRef.current = false;
    setIsScrolledUp(false);
    el.scrollTop = el.scrollHeight;
  };

  const allMentionCandidates = useMemo(
    () => flattenWorkspaceMentions(fileTree),
    [fileTree],
  );

  const activeMentionMatch = useMemo(() => {
    const m = promptInput.match(/(?:^|\s)@([^\s@]*)$/);
    return m ? m[1] : null;
  }, [promptInput]);

  const filteredMentions = useMemo(() => {
    if (activeMentionMatch === null) return [];
    const q = activeMentionMatch.toLowerCase();
    return allMentionCandidates
      .filter((item) => !q || item.path.toLowerCase().includes(q))
      .slice(0, 8);
  }, [activeMentionMatch, allMentionCandidates]);

  useEffect(() => {
    setMentionIndex(0);
  }, [activeMentionMatch]);

  const applyMentionSelection = (candidate: MentionCandidate) => {
    setPinnedFiles((prev) =>
      prev.includes(candidate.path) ? prev : [...prev, candidate.path],
    );
    setPromptInput((prev) => prev.replace(/(^|\s)@[^\s@]*$/, '$1'));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!promptInput.trim() || isStreaming) return;
    userScrolledUpRef.current = false;
    setIsScrolledUp(false);
    onSendPrompt(promptInput.trim(), pinnedFiles);
    setPromptInput('');
    setPinnedFiles([]);
  };

  const setPermissionMode = (mode: TerminalPermissionMode) => {
    onChangePermissionRules({ ...permissionRules, mode });
  };

  const addAllowPrefix = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newAllowPrefix.trim();
    if (!cleaned) return;
    if (!permissionRules.allowPrefixes.includes(cleaned)) {
      onChangePermissionRules({
        ...permissionRules,
        allowPrefixes: [...permissionRules.allowPrefixes, cleaned],
      });
    }
    setNewAllowPrefix('');
  };

  const addDenyPrefix = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newDenyPrefix.trim();
    if (!cleaned) return;
    if (!permissionRules.denyPrefixes.includes(cleaned)) {
      onChangePermissionRules({
        ...permissionRules,
        denyPrefixes: [...permissionRules.denyPrefixes, cleaned],
      });
    }
    setNewDenyPrefix('');
  };

  const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : null;
  const meterColor =
    contextUsage.percent >= 90
      ? 'bg-red-500'
      : contextUsage.percent >= 72
        ? 'bg-amber-500'
        : 'bg-[var(--fc-accent)]';

  return (
    <aside className="w-[410px] shrink-0 border-l border-[var(--fc-border)] bg-[var(--fc-surface)] flex flex-col min-h-0">
      {/* Agent Header */}
      <div className="p-3 border-b border-[var(--fc-border)] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Bot className="w-4 h-4 text-[var(--fc-accent)] shrink-0" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-[var(--fc-text)] truncate">
                Claude Agent SDK
              </p>
              <p className="text-[11px] text-[var(--fc-muted)] truncate">
                {ollamaStatus.connected
                  ? `Ollama Connected · ${selectedModel}${
                      isWarmingModel
                        ? ' · Loading VRAM'
                        : warmedModel === selectedModel
                          ? ' · Warm'
                          : ''
                    }`
                  : 'Ollama Disconnected · Local Server Offline'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={onCreateNewSession}
              disabled={isStreaming}
              title="Start new chat session"
              className="p-1.5 rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] disabled:opacity-40 transition-colors"
            >
              <MessageSquarePlus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowSessions((v) => !v)}
              title="Saved workspace chat sessions"
              className={`p-1.5 rounded border transition-colors ${
                showSessions
                  ? 'border-[var(--fc-accent)] text-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                  : 'border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]'
              }`}
            >
              <History className="w-3.5 h-3.5" />
            </button>
            {onClearChat && messages.length > 0 && !isStreaming && (
              <button
                type="button"
                onClick={onClearChat}
                title="Clear active chat"
                className="p-1.5 rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-red-400 hover:bg-[var(--fc-elevated)] transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={onRefreshOllama}
              title="Check local Ollama server"
              className="p-1.5 rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowConfig((v) => !v)}
              title="Model & sampling settings"
              className={`p-1.5 rounded border transition-colors ${
                showConfig
                  ? 'border-[var(--fc-accent)] text-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                  : 'border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]'
              }`}
            >
              <Settings2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Saved Sessions Switcher */}
        {showSessions && (
          <div className="p-2.5 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--fc-text)]">
                Saved Project Sessions ({sessions.length})
              </span>
              <button
                type="button"
                onClick={() => {
                  onCreateNewSession();
                  setShowSessions(false);
                }}
                disabled={isStreaming}
                className="text-[11px] text-[var(--fc-accent)] hover:underline"
              >
                + New Chat
              </button>
            </div>
            {sessions.length === 0 ? (
              <p className="text-[11px] text-[var(--fc-muted)]">
                No saved sessions for this workspace yet.
              </p>
            ) : (
              <div className="max-h-40 overflow-y-auto space-y-1">
                {sessions.map((sess) => {
                  const active = sess.id === activeSessionId;
                  return (
                    <div
                      key={sess.id}
                      className={`flex items-center justify-between gap-1.5 px-2 py-1.5 rounded border transition-colors ${
                        active
                          ? 'border-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                          : 'border-[var(--fc-border)] bg-[var(--fc-surface)]'
                      }`}
                    >
                      <button
                        type="button"
                        disabled={isStreaming}
                        onClick={() => {
                          onSelectSession(sess.id);
                          setShowSessions(false);
                        }}
                        className="flex-1 min-w-0 text-left"
                      >
                        <p className="text-[11px] font-medium text-[var(--fc-text)] truncate">
                          {sess.title}
                        </p>
                        <p className="text-[10px] font-mono tabular-nums text-[var(--fc-muted)]">
                          {sess.messageCount} msgs · {new Date(sess.updatedAt).toLocaleDateString()}
                        </p>
                      </button>
                      <button
                        type="button"
                        disabled={isStreaming}
                        onClick={() => onDeleteSession(sess.id)}
                        title="Delete session"
                        className="p-1 text-[var(--fc-muted)] hover:text-red-400 shrink-0"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Collapsible Ollama + SDK Config */}
        {showConfig && (
          <div className="p-3 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] space-y-2.5 text-xs">
            <div className="space-y-1">
              <label className="block text-[11px] text-[var(--fc-muted)]">
                Local Ollama Endpoint (ANTHROPIC_BASE_URL)
              </label>
              <input
                type="text"
                value={ollamaUrl}
                onChange={(e) => onChangeOllamaUrl(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
              />
              {ollamaStatus.connected && (
                <p className="text-[11px] font-mono text-[var(--fc-muted)] pt-0.5">
                  {ollamaStatus.anthropicApiSupported
                    ? 'Protocol: Claude Agent SDK (/v1/messages)'
                    : 'Protocol: Ollama /api/chat tool loop'}
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="block text-[11px] text-[var(--fc-muted)]">Coder Model</label>
                {ollamaStatus.models.length > 0 ? (
                  <select
                    value={selectedModel}
                    onChange={(e) => onChangeModel(e.target.value)}
                    className="w-full px-2 py-1.5 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)]"
                  >
                    {ollamaStatus.models.map((m) => (
                      <option key={m.name} value={m.name}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={selectedModel}
                    onChange={(e) => onChangeModel(e.target.value)}
                    className="w-full px-2 py-1.5 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)]"
                  />
                )}
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] text-[var(--fc-muted)]">Embedding Model</label>
                <input
                  type="text"
                  value={embeddingModel}
                  onChange={(e) => onChangeEmbeddingModel(e.target.value)}
                  className="w-full px-2 py-1.5 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)]"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 items-end">
              <div className="space-y-1">
                <label className="block text-[11px] text-[var(--fc-muted)]">
                  Speed / Context Window
                </label>
                <select
                  value={contextLength}
                  onChange={(e) => onChangeContextLength(Number(e.target.value))}
                  className="w-full px-2 py-1.5 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)]"
                >
                  <option value={8192}>8k · Fastest</option>
                  <option value={16384}>16k · Balanced</option>
                  <option value={32768}>32k · Deep</option>
                  <option value={64000}>64k · Max</option>
                </select>
              </div>

              <button
                type="button"
                onClick={onWarmupModel}
                disabled={!ollamaStatus.connected || isWarmingModel}
                className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded border border-[var(--fc-border)] bg-[var(--fc-surface)] hover:border-[var(--fc-accent)] text-xs font-medium text-[var(--fc-text)] disabled:opacity-45 transition-colors whitespace-nowrap"
              >
                <Zap className="w-3.5 h-3.5 text-[var(--fc-accent)]" />
                {isWarmingModel ? 'Loading VRAM...' : 'Preload Model'}
              </button>
            </div>

            {/* Ollama Sampling Controls */}
            <div className="pt-2 border-t border-[var(--fc-border)] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[var(--fc-text)]">
                  Sampling Parameters
                </span>
                <button
                  type="button"
                  onClick={onResetSampling}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--fc-muted)] hover:text-[var(--fc-text)] transition-colors whitespace-nowrap"
                >
                  <RotateCcw className="w-3 h-3" />
                  Reset
                </button>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <label htmlFor="fc-temp-slider" className="text-[var(--fc-muted)]">
                    Temperature
                  </label>
                  <span className="font-mono tabular-nums text-[var(--fc-text)]">
                    {sampling.temperature.toFixed(2)}
                  </span>
                </div>
                <input
                  id="fc-temp-slider"
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.05}
                  value={sampling.temperature}
                  onChange={(e) =>
                    onChangeSampling({
                      ...sampling,
                      temperature: Number(e.target.value),
                    })
                  }
                  className="w-full h-1.5 accent-[var(--fc-accent)] cursor-pointer"
                />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <label htmlFor="fc-topp-slider" className="text-[var(--fc-muted)]">
                    Top P
                  </label>
                  <span className="font-mono tabular-nums text-[var(--fc-text)]">
                    {sampling.topP.toFixed(2)}
                  </span>
                </div>
                <input
                  id="fc-topp-slider"
                  type="range"
                  min={0.1}
                  max={1.0}
                  step={0.05}
                  value={sampling.topP}
                  onChange={(e) =>
                    onChangeSampling({
                      ...sampling,
                      topP: Number(e.target.value),
                    })
                  }
                  className="w-full h-1.5 accent-[var(--fc-accent)] cursor-pointer"
                />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <label htmlFor="fc-repeat-slider" className="text-[var(--fc-muted)]">
                    Repeat Penalty
                  </label>
                  <span className="font-mono tabular-nums text-[var(--fc-text)]">
                    {sampling.repeatPenalty.toFixed(2)}
                  </span>
                </div>
                <input
                  id="fc-repeat-slider"
                  type="range"
                  min={0.8}
                  max={1.5}
                  step={0.05}
                  value={sampling.repeatPenalty}
                  onChange={(e) =>
                    onChangeSampling({
                      ...sampling,
                      repeatPenalty: Number(e.target.value),
                    })
                  }
                  className="w-full h-1.5 accent-[var(--fc-accent)] cursor-pointer"
                />
              </div>
            </div>
          </div>
        )}

        {/* Quick Mode Controls */}
        <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={onToggleVectorRag}
              className={`px-2 py-1 rounded border text-[11px] font-medium transition-colors whitespace-nowrap ${
                useVectorRag
                  ? 'border-[var(--fc-accent)] text-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                  : 'border-[var(--fc-border)] text-[var(--fc-muted)]'
              }`}
            >
              RAG {useVectorRag ? 'On' : 'Off'}
            </button>
            <button
              type="button"
              onClick={onToggleAutoVerify}
              className={`px-2 py-1 rounded border text-[11px] font-medium transition-colors whitespace-nowrap ${
                autoVerify
                  ? 'border-emerald-500/70 text-emerald-400 bg-[var(--fc-elevated)]'
                  : 'border-[var(--fc-border)] text-[var(--fc-muted)]'
              }`}
              title="Automatically verify builds/tests after edits and self-fix errors"
            >
              Verify {autoVerify ? 'On' : 'Off'}
            </button>
            <button
              type="button"
              onClick={() => setShowVerifyDrawer((v) => !v)}
              title="Configure verify command"
              className={`p-1 rounded border transition-colors ${
                showVerifyDrawer
                  ? 'border-[var(--fc-accent)] text-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                  : 'border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
              }`}
            >
              {showVerifyDrawer ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
          </div>

          <div className="flex items-center gap-2">
            {pendingTerminalCount > 0 && (
              <button
                type="button"
                onClick={onOpenTerminalView}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fc-accent)] hover:underline whitespace-nowrap"
              >
                <Terminal className="w-3 h-3" />
                {pendingTerminalCount} Cmd
              </button>
            )}
          </div>
        </div>

        {/* Collapsible Verify Command Config */}
        {showVerifyDrawer && (
          <div className="p-2.5 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] space-y-2 text-xs">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-[var(--fc-text)]">Verification Command</span>
              <span className="font-mono text-[var(--fc-muted)] truncate">
                {verifyConfig.effectiveCommand || 'None detected'}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={verifyDraft}
                onChange={(e) => setVerifyDraft(e.target.value)}
                placeholder={verifyConfig.detectedCommand || 'e.g. npm run build'}
                className="flex-1 min-w-0 px-2 py-1 text-[11px] font-mono rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
              />
              <button
                type="button"
                onClick={() => onSaveCustomVerifyCommand(verifyDraft)}
                className="px-2 py-1 text-[11px] font-medium rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:border-[var(--fc-accent)] whitespace-nowrap"
              >
                Save
              </button>
              <button
                type="button"
                disabled={isRunningVerify || !verifyConfig.effectiveCommand}
                onClick={onRunManualVerify}
                className="px-2 py-1 text-[11px] font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-40 whitespace-nowrap"
              >
                {isRunningVerify ? '...' : 'Run'}
              </button>
            </div>
          </div>
        )}

        {projectRulesFile && (
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--fc-muted)]">
            <BookOpen className="w-3 h-3 text-[var(--fc-accent)] shrink-0" />
            <span className="truncate font-mono">
              Project rules active: {projectRulesFile}
            </span>
          </div>
        )}
      </div>

      {/* Conversation Thread */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto p-3.5 space-y-4"
        >
          {messages.length === 0 ? (
            <div className="space-y-4 py-4">
              <div className="p-3.5 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-canvas)] space-y-1.5">
                <p className="text-xs font-semibold text-[var(--fc-text)]">
                  Private Offline Coding Agent
                </p>
                <p className="text-xs text-[var(--fc-muted)] leading-relaxed">
                  Routes the official Claude Agent SDK directly to your local Ollama server with LanceDB code retrieval, per-turn checkpoints, auto-verification, and terminal permission rules.
                </p>
              </div>

              <div className="space-y-1.5">
                <p className="text-[11px] font-medium text-[var(--fc-muted)]">Try a workspace task</p>
                {STARTER_PROMPTS.map((starter) => (
                  <button
                    key={starter}
                    type="button"
                    onClick={() => onSendPrompt(starter, pinnedFiles)}
                    className="w-full text-left px-3 py-2 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-canvas)] hover:border-[var(--fc-accent)] text-xs text-[var(--fc-text)] transition-colors"
                  >
                    {starter}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => {
              const isActive = isStreaming && msg.id === lastMessageId;
              return (
                <AgentMessageCard
                  key={msg.id}
                  msg={msg}
                  isActiveStream={isActive}
                  elapsedMs={isActive ? elapsedMs : 0}
                  terminalProposals={terminalProposals}
                  onApproveTerminalProposal={onApproveTerminalProposal}
                  onRejectTerminalProposal={onRejectTerminalProposal}
                  onAllowPrefixForProposal={onAllowPrefixForProposal}
                  onAlwaysAllowTerminal={onAlwaysAllowTerminal}
                  onRestoreCheckpoint={onRestoreCheckpoint}
                  onOpenTerminalView={onOpenTerminalView}
                  onRunTerminalCommand={onRunTerminalCommand}
                />
              );
            })
          )}
        </div>

        {isStreaming && isScrolledUp && (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute bottom-3 right-4 inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded border border-[var(--fc-border)] bg-[var(--fc-elevated)] text-[var(--fc-text)] shadow-md hover:border-[var(--fc-accent)] transition-colors whitespace-nowrap"
          >
            <ArrowDown className="w-3 h-3 text-[var(--fc-accent)]" />
            Jump to latest
          </button>
        )}
      </div>

      {/* Granular Command Permission Control & Rules Editor */}
      <div className="px-3 py-2 border-t border-[var(--fc-border)] bg-[var(--fc-surface)] space-y-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowRulesDrawer((v) => !v)}
            className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--fc-text)] hover:text-[var(--fc-accent)] transition-colors"
          >
            <ShieldAlert className="w-3.5 h-3.5 text-[var(--fc-accent)]" />
            <span>Command Rules</span>
            {showRulesDrawer ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          </button>

          <div className="inline-flex rounded border border-[var(--fc-border)] bg-[var(--fc-canvas)] p-0.5 text-[10px]">
            {(
              [
                { id: 'rules', label: 'Rules' },
                { id: 'ask', label: 'Ask' },
                { id: 'always', label: 'Always' },
              ] as Array<{ id: TerminalPermissionMode; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setPermissionMode(opt.id)}
                className={`px-2 py-0.5 rounded font-medium transition-colors ${
                  permissionRules.mode === opt.id
                    ? opt.id === 'always'
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                    : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {showRulesDrawer && (
          <div className="p-2.5 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] space-y-2.5 max-h-52 overflow-y-auto text-[11px]">
            <div className="space-y-1.5">
              <p className="font-medium text-emerald-400">
                Allow Prefixes ({permissionRules.allowPrefixes.length})
              </p>
              <form onSubmit={addAllowPrefix} className="flex items-center gap-1">
                <input
                  type="text"
                  value={newAllowPrefix}
                  onChange={(e) => setNewAllowPrefix(e.target.value)}
                  placeholder="e.g. npm run dev"
                  className="flex-1 min-w-0 px-2 py-1 font-mono rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] text-[var(--fc-text)]"
                />
                <button
                  type="submit"
                  className="p-1 rounded bg-[var(--fc-elevated)] border border-[var(--fc-border)] text-[var(--fc-text)]"
                >
                  <Plus className="w-3 h-3" />
                </button>
              </form>
              <div className="flex flex-wrap gap-1">
                {permissionRules.allowPrefixes.map((prefix) => (
                  <span
                    key={prefix}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] font-mono text-[10px] text-[var(--fc-text)]"
                  >
                    {prefix}
                    <button
                      type="button"
                      onClick={() =>
                        onChangePermissionRules({
                          ...permissionRules,
                          allowPrefixes: permissionRules.allowPrefixes.filter((p) => p !== prefix),
                        })
                      }
                      className="text-[var(--fc-muted)] hover:text-red-400"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </span>
                ))}
              </div>
            </div>

            <div className="space-y-1.5 pt-2 border-t border-[var(--fc-border)]">
              <p className="font-medium text-red-400">
                Deny Prefixes ({permissionRules.denyPrefixes.length})
              </p>
              <form onSubmit={addDenyPrefix} className="flex items-center gap-1">
                <input
                  type="text"
                  value={newDenyPrefix}
                  onChange={(e) => setNewDenyPrefix(e.target.value)}
                  placeholder="e.g. rm -rf"
                  className="flex-1 min-w-0 px-2 py-1 font-mono rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] text-[var(--fc-text)]"
                />
                <button
                  type="submit"
                  className="p-1 rounded bg-[var(--fc-elevated)] border border-[var(--fc-border)] text-[var(--fc-text)]"
                >
                  <Plus className="w-3 h-3" />
                </button>
              </form>
              <div className="flex flex-wrap gap-1">
                {permissionRules.denyPrefixes.map((prefix) => (
                  <span
                    key={prefix}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--fc-surface)] border border-red-500/30 font-mono text-[10px] text-red-300"
                  >
                    {prefix}
                    <button
                      type="button"
                      onClick={() =>
                        onChangePermissionRules({
                          ...permissionRules,
                          denyPrefixes: permissionRules.denyPrefixes.filter((p) => p !== prefix),
                        })
                      }
                      className="text-[var(--fc-muted)] hover:text-red-400"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Context Budget Meter & Ollama Telemetry Footer */}
      <div className="px-3 py-2 border-t border-[var(--fc-border)] bg-[var(--fc-surface)] space-y-1.5 text-[11px] font-mono text-[var(--fc-muted)]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="tabular-nums text-[var(--fc-text)]">
              Context {(contextUsage.usedTokens / 1000).toFixed(1)}k / {Math.round(contextUsage.maxTokens / 1000)}k
            </span>
            <span className="tabular-nums">({contextUsage.percent}%)</span>
          </div>
          <button
            type="button"
            disabled={isStreaming || isCompacting || messages.length <= 2}
            onClick={onCompactContext}
            title="Summarize older turns to free context window budget"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--fc-border)] text-[10px] text-[var(--fc-text)] hover:border-[var(--fc-accent)] disabled:opacity-40 whitespace-nowrap"
          >
            <Minimize2 className="w-2.5 h-2.5" />
            {isCompacting ? 'Compacting...' : 'Compact'}
          </button>
        </div>
        <div className="h-1 w-full rounded-full bg-[var(--fc-canvas)] overflow-hidden">
          <div
            className={`h-full transition-all duration-300 ${meterColor}`}
            style={{ width: `${Math.min(100, Math.max(2, contextUsage.percent))}%` }}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 truncate">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                ollamaStatus.connected ? 'bg-emerald-500' : 'bg-red-500'
              }`}
            />
            <span className="truncate text-[var(--fc-text)] font-medium">{selectedModel}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0 tabular-nums">
            {(() => {
              const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
              const chars = lastAssistant?.streamChars || 0;
              const durationMs = lastAssistant?.streamDurationMs || 0;
              const ttft = lastAssistant?.ttftMs;
              const tps =
                chars > 0 && durationMs > 50
                  ? Math.max(1, Math.round((chars / 4) / (durationMs / 1000)))
                  : null;
              return (
                <>
                  {typeof ttft === 'number' && <span>TTFT {(ttft / 1000).toFixed(2)}s</span>}
                  {tps !== null && <span className="text-[var(--fc-accent)] font-semibold">{tps} t/s</span>}
                </>
              );
            })()}
          </div>
        </div>
      </div>

      {/* Composer with @file / @folder Mentions */}
      <form onSubmit={handleSubmit} className="relative p-3 border-t border-[var(--fc-border)] space-y-2">
        {/* @ Mention Autocomplete Popup */}
        {filteredMentions.length > 0 && (
          <div className="absolute bottom-full left-3 right-3 mb-1.5 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-elevated)] shadow-xl overflow-hidden z-30">
            <div className="px-2.5 py-1 border-b border-[var(--fc-border)] text-[10px] font-mono text-[var(--fc-muted)] flex items-center gap-1">
              <AtSign className="w-3 h-3 text-[var(--fc-accent)]" />
              Pin file or folder context (Enter/Tab to select)
            </div>
            <div className="max-h-44 overflow-y-auto">
              {filteredMentions.map((item, idx) => (
                <button
                  key={`${item.type}:${item.path}`}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMentionSelection(item);
                  }}
                  className={`w-full px-2.5 py-1.5 flex items-center gap-2 text-left text-xs font-mono transition-colors ${
                    idx === mentionIndex
                      ? 'bg-[var(--fc-accent)] text-[var(--fc-accent-fg)]'
                      : 'text-[var(--fc-text)] hover:bg-[var(--fc-surface)]'
                  }`}
                >
                  {item.type === 'directory' ? (
                    <Folder className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <FileCode2 className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span className="truncate">{item.path}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {(activeFilePath || pinnedFiles.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {activeFilePath && (
              <span className="text-[11px] font-mono text-[var(--fc-muted)] truncate">
                Active: {activeFilePath}
              </span>
            )}
            {pinnedFiles.map((filePath) => (
              <button
                key={filePath}
                type="button"
                onClick={() =>
                  setPinnedFiles((prev) => prev.filter((p) => p !== filePath))
                }
                title="Remove pinned context"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--fc-accent)]/50 bg-[var(--fc-canvas)] font-mono text-[10px] text-[var(--fc-accent)]"
              >
                @{filePath}
                <X className="w-2.5 h-2.5" />
              </button>
            ))}
          </div>
        )}

        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={promptInput}
            onChange={(e) => setPromptInput(e.target.value)}
            onKeyDown={(e) => {
              if (filteredMentions.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setMentionIndex((i) => (i + 1) % filteredMentions.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setMentionIndex((i) => (i - 1 + filteredMentions.length) % filteredMentions.length);
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  applyMentionSelection(filteredMentions[mentionIndex]);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setPromptInput((prev) => prev.replace(/(^|\s)@[^\s@]*$/, '$1'));
                  return;
                }
              }

              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSubmit(e);
              }
            }}
            placeholder="Describe a local code edit, refactor, or bug fix... (type @ to pin files)"
            className="flex-1 px-3 py-2 text-xs rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] resize-none focus:outline-none focus:border-[var(--fc-accent)]"
          />
          {isStreaming ? (
            <button
              type="button"
              onClick={onStopStream}
              title="Stop generation"
              className="p-2.5 rounded-lg border border-red-500/40 bg-red-500/10 text-red-400 hover:bg-red-500/20 shrink-0"
            >
              <Square className="w-4 h-4" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!promptInput.trim()}
              title="Send to agent"
              className="p-2.5 rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-40 shrink-0"
            >
              <Send className="w-4 h-4" />
            </button>
          )}
        </div>
      </form>
    </aside>
  );
}
