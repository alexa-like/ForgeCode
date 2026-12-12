import { memo, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Copy,
  Cpu,
  Database,
  FileCode2,
  FileDiff,
  Folder,
  Layers,
  Loader2,
  Play,
  Settings2,
  ShieldCheck,
  Square,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { AgentMessage, AgentToolTrace, OllamaStatus } from '../types/ide';
import type { SettingsTab } from './SettingsModal';

interface AgentPanelProps {
  ollamaStatus: OllamaStatus;
  selectedModel: string;
  onChangeModel: (model: string) => void;
  contextLength: number;
  autoApplyEdits: boolean;
  autoRunTerminal: boolean;
  useVectorRag: boolean;
  activeFilePath: string | null;
  workspaceName: string;
  hasWorkspace: boolean;
  messages: AgentMessage[];
  isStreaming: boolean;
  pendingDiffCount: number;
  pendingTerminalCount: number;
  onSendPrompt: (prompt: string) => void;
  onStopStream: () => void;
  onOpenDiffView: () => void;
  onOpenTerminalView: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onRunTerminalCommand?: (command: string) => void;
}

const STARTER_PROMPTS = [
  {
    title: 'Inspect & explain architecture',
    prompt: 'Summarize the structure, modules, and entry points of this workspace',
  },
  {
    title: 'Build or style a feature end-to-end',
    prompt: 'Create a responsive landing page with clean modular CSS and run a verification check',
  },
  {
    title: 'Audit & run verification suite',
    prompt: 'Inspect active files for bugs, run tests or build checks in terminal, and report results',
  },
];

function renderInlineMarkdown(text: string) {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((token, idx) => {
    if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 mx-0.5 rounded bg-[var(--fc-elevated)] border border-[var(--fc-border)] font-mono text-[12px] text-[var(--fc-text)]"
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
    <div className="space-y-3 break-words text-[14px] leading-relaxed text-[var(--fc-text)]">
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
              className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden my-2"
            >
              <div className="flex items-center justify-between px-3 py-1.5 bg-[var(--fc-canvas)] border-b border-[var(--fc-border)] text-[11px] font-mono text-[var(--fc-muted)]">
                <span className="font-medium text-[var(--fc-text)]">
                  {part.lang || 'code'}
                </span>
                <div className="flex items-center gap-2">
                  {isShell && onRunTerminalCommand && (
                    <button
                      type="button"
                      onClick={() => handleRun(part.text)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 font-sans text-[11px] font-medium transition-opacity"
                      title="Run command in PC Terminal"
                    >
                      <Play className="w-2.5 h-2.5 fill-current" />
                      <span>Run</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleCopy(part.text, i)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--fc-border)] hover:bg-[var(--fc-elevated)] hover:text-[var(--fc-text)] font-sans text-[11px] transition-colors"
                  >
                    {isCopied ? (
                      <>
                        <Check className="w-2.5 h-2.5 text-emerald-400" />
                        <span className="text-emerald-400">Copied</span>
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
              <pre className="p-3 font-mono text-[12px] leading-relaxed overflow-x-auto text-[var(--fc-text)]">
                <code>{part.text}</code>
              </pre>
            </div>
          );
        }

        return (
          <div key={i} className="whitespace-pre-wrap">
            {renderInlineMarkdown(part.text)}
            {i === parts.length - 1 && isActiveStream && (
              <span
                aria-hidden="true"
                className="inline-block w-1.5 h-4 align-middle ml-1 bg-[var(--fc-accent)] animate-pulse"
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
  onOpenDiffView: () => void;
  onOpenTerminalView: () => void;
  onRunTerminalCommand?: (command: string) => void;
}

const AgentMessageCard = memo(function AgentMessageCard({
  msg,
  isActiveStream,
  elapsedMs,
  onOpenDiffView,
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

  if (msg.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] rounded-xl px-4 py-3 bg-[var(--fc-elevated)] border border-[var(--fc-border)] text-[14px] leading-relaxed text-[var(--fc-text)] whitespace-pre-wrap break-words">
          {msg.content}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3 py-1">
      {/* Unboxed Header Metadata */}
      <div className="flex items-center justify-between gap-4 text-xs text-[var(--fc-muted)]">
        <span className="font-medium text-[var(--fc-text)]">ForgeCode Agent</span>
        <span className="font-mono tabular-nums truncate text-[11px]">
          {[
            msg.modeLabel,
            typeof msg.ttftMs === 'number'
              ? `${(msg.ttftMs / 1000).toFixed(2)}s TTFT`
              : null,
            estTokensPerSec !== null ? `${estTokensPerSec} t/s` : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>

      {/* Inline RAG & Tool Execution Trace */}
      {msg.ragHits && msg.ragHits.length > 0 && (
        <div className="flex items-center gap-2 text-[11px] font-mono text-[var(--fc-muted)]">
          <Database className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">
            Context: {msg.ragHits.map((h) => `${h.filePath}:${h.startLine}`).join(' · ')}
          </span>
        </div>
      )}

      {msg.toolTraces && msg.toolTraces.length > 0 && (
        <details className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden group">
          <summary className="flex items-center justify-between px-3 py-2 cursor-pointer select-none text-xs text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors">
            <span className="flex items-center gap-2 font-mono text-[11px]">
              <Wrench className="w-3.5 h-3.5 text-[var(--fc-muted)]" />
              <span>
                {msg.toolTraces.length} autonomous tool{' '}
                {msg.toolTraces.length === 1 ? 'action' : 'actions'}
              </span>
            </span>
            <ChevronRight className="w-3.5 h-3.5 text-[var(--fc-muted)] group-open:rotate-90 transition-transform" />
          </summary>
          <div className="divide-y divide-[var(--fc-border)] border-t border-[var(--fc-border)]">
            {msg.toolTraces.map((trace) => (
              <div
                key={trace.id}
                className="flex items-center justify-between gap-3 px-3 py-1.5 font-mono text-[11px]"
              >
                <span className="text-[var(--fc-text)] truncate">
                  {trace.toolName} · {trace.inputSummary}
                </span>
                <span className="text-[var(--fc-muted)] tabular-nums shrink-0">
                  {trace.outputSummary || trace.status}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}

      {/* Assistant Output */}
      <div>
        {msg.content ? (
          <FormattedMessageContent
            content={msg.content}
            isActiveStream={isActiveStream}
            onRunTerminalCommand={onRunTerminalCommand}
            onOpenTerminalView={onOpenTerminalView}
          />
        ) : isActiveStream ? (
          <p className="text-xs font-mono tabular-nums text-[var(--fc-muted)]">
            Reasoning locally... {(elapsedMs / 1000).toFixed(1)}s
          </p>
        ) : null}
      </div>

      {/* Inspection Links */}
      {(msg.proposedDiffIds?.length || msg.proposedTerminalIds?.length) ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {msg.proposedDiffIds && msg.proposedDiffIds.length > 0 && (
            <button
              type="button"
              onClick={onOpenDiffView}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors whitespace-nowrap"
            >
              <FileDiff className="w-3.5 h-3.5" />
              <span>Inspect File Changes ({msg.proposedDiffIds.length})</span>
            </button>
          )}
          {msg.proposedTerminalIds && msg.proposedTerminalIds.length > 0 && (
            <button
              type="button"
              onClick={onOpenTerminalView}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors whitespace-nowrap"
            >
              <Terminal className="w-3.5 h-3.5" />
              <span>Inspect Terminal Output ({msg.proposedTerminalIds.length})</span>
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
});

export function AgentPanel({
  ollamaStatus,
  selectedModel,
  onChangeModel,
  contextLength,
  autoApplyEdits,
  autoRunTerminal,
  useVectorRag,
  activeFilePath,
  workspaceName,
  hasWorkspace,
  messages,
  isStreaming,
  pendingDiffCount,
  pendingTerminalCount,
  onSendPrompt,
  onStopStream,
  onOpenDiffView,
  onOpenTerminalView,
  onOpenSettings,
  onRunTerminalCommand,
}: AgentPanelProps) {
  const [promptInput, setPromptInput] = useState('');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [expandedTurnIds, setExpandedTurnIds] = useState<Record<string, boolean>>({});
  const [expandedTreeNodeIds, setExpandedTreeNodeIds] = useState<Record<string, boolean>>({});
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const userScrolledUpRef = useRef(false);

  const toggleTurnExpanded = (id: string) => {
    setExpandedTurnIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const toggleTreeNodeExpanded = (nodeId: string) => {
    setExpandedTreeNodeIds((prev) => ({
      ...prev,
      [nodeId]: prev[nodeId] === undefined ? false : !prev[nodeId],
    }));
  };

  useEffect(() => {
    if (isStreaming && messages.length > 0) {
      const latest = messages[messages.length - 1];
      if (latest && latest.role === 'assistant' && latest.toolTraces && latest.toolTraces.length > 0) {
        setExpandedTurnIds((prev) => (prev[latest.id] ? prev : { ...prev, [latest.id]: true }));
      }
    }
  }, [isStreaming, messages]);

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

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!promptInput.trim() || isStreaming) return;
    userScrolledUpRef.current = false;
    setIsScrolledUp(false);
    onSendPrompt(promptInput.trim());
    setPromptInput('');
  };

  const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : null;
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  const lastTps =
    lastAssistant &&
    typeof lastAssistant.streamChars === 'number' &&
    lastAssistant.streamChars > 0 &&
    typeof lastAssistant.streamDurationMs === 'number' &&
    lastAssistant.streamDurationMs > 50
      ? Math.max(1, Math.round((lastAssistant.streamChars / 4) / (lastAssistant.streamDurationMs / 1000)))
      : null;

  return (
    <section className="flex-1 flex flex-col min-w-0 min-h-0 bg-[var(--fc-canvas)]">
      {/* Main Centered Thread */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto px-6 py-8"
        >
          <div className="max-w-3xl w-full mx-auto">
            {messages.length === 0 ? (
              <div className="py-10 space-y-8">
                <div className="space-y-2">
                  <h1 className="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-[var(--fc-text)] text-balance">
                    What should we build next?
                  </h1>
                  <p className="text-sm text-[var(--fc-muted)] leading-relaxed max-w-xl">
                    {hasWorkspace
                      ? `Working inside ${workspaceName} with ${selectedModel}. Files, directories, and verification commands run directly on your machine.`
                      : `Autonomous local agent powered by ${selectedModel}. Ask to initialize a new project or open an existing workspace folder.`}
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {STARTER_PROMPTS.map((item) => (
                    <button
                      key={item.title}
                      type="button"
                      onClick={() => onSendPrompt(item.prompt)}
                      className="text-left p-4 rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] hover:border-[var(--fc-muted)] hover:bg-[var(--fc-elevated)] transition-colors space-y-1.5"
                    >
                      <p className="text-xs font-semibold text-[var(--fc-text)]">
                        {item.title}
                      </p>
                      <p className="text-xs text-[var(--fc-muted)] leading-relaxed">
                        {item.prompt}
                      </p>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-6">
                {messages.map((msg) => {
                  const isActive = isStreaming && msg.id === lastMessageId;
                  return (
                    <AgentMessageCard
                      key={msg.id}
                      msg={msg}
                      isActiveStream={isActive}
                      elapsedMs={isActive ? elapsedMs : 0}
                      onOpenDiffView={onOpenDiffView}
                      onOpenTerminalView={onOpenTerminalView}
                      onRunTerminalCommand={onRunTerminalCommand}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {isStreaming && isScrolledUp && (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute bottom-4 left-1/2 -translate-x-1/2 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--fc-border)] bg-[var(--fc-elevated)] text-[var(--fc-text)] shadow-lg hover:border-[var(--fc-muted)] transition-colors whitespace-nowrap"
          >
            <ArrowDown className="w-3.5 h-3.5" />
            <span>Jump to latest</span>
          </button>
        )}
      </div>

      {/* Bottom Anchored Thought Tree + Composer */}
      <div className="px-6 pb-5 pt-2 shrink-0">
        <div className="max-w-3xl w-full mx-auto space-y-2.5">
          {/* Animated Collapsible Thought Chain & Execution Throughput */}
          {messages.length > 0 && (
            <div className="rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden">
              <button
                type="button"
                onClick={() => setTimelineOpen((v) => !v)}
                aria-expanded={timelineOpen}
                className="w-full flex items-center justify-between px-3.5 py-2 text-xs text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors"
              >
                <span className="inline-flex items-center gap-2 font-medium">
                  {isStreaming ? (
                    <Loader2 className="w-3.5 h-3.5 text-[var(--fc-text)] animate-spin" />
                  ) : (
                    <Layers className="w-3.5 h-3.5 text-[var(--fc-muted)]" />
                  )}
                  <span>Execution Timeline &amp; Thought Chain</span>
                  <span className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)]">
                    · {messages.filter((m) => m.role === 'assistant').length} turns
                  </span>
                </span>
                <div className="flex items-center gap-3">
                  {lastTps !== null && (
                    <span className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)]">
                      {lastTps} t/s
                    </span>
                  )}
                  <ChevronRight
                    className={`w-3.5 h-3.5 text-[var(--fc-muted)] transition-transform duration-200 ${
                      timelineOpen ? 'rotate-90' : ''
                    }`}
                  />
                </div>
              </button>

              <div className="fc-collapse" data-open={timelineOpen ? 'true' : 'false'}>
                <div className="fc-collapse-inner">
                  <div className="px-3.5 pb-3 pt-2 space-y-3 border-t border-[var(--fc-border)] max-h-64 overflow-y-auto bg-[var(--fc-canvas)]">
                    {/* Live Streaming Latency & Throughput Graph */}
                    {(() => {
                      const assistantMsgs = messages.filter((m) => m.role === 'assistant');
                      const durations = assistantMsgs.map((m) => {
                        const activeLive = isStreaming && m.id === lastMessageId;
                        return activeLive ? Math.max(elapsedMs, m.streamDurationMs || 150) : m.streamDurationMs || 280;
                      });
                      const maxDur = Math.max(1200, ...durations);
                      const avgDur =
                        durations.length > 0
                          ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
                          : 0;
                      const latestDur = durations.length > 0 ? Math.round(durations[durations.length - 1]) : 0;

                      return (
                        <div className="space-y-2 font-mono text-[11px]">
                          <div className="flex items-center justify-between text-[var(--fc-muted)]">
                            <span>
                              {isStreaming
                                ? 'Live streaming turn latency'
                                : 'Turn streaming latency'}
                            </span>
                            <span className="tabular-nums">
                              {[
                                `latest ${latestDur}ms`,
                                avgDur > 0 ? `avg ${avgDur}ms` : null,
                                `${messages.filter((m) => m.toolTraces?.length).length} tool cycles`,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </div>
                          <div className="flex items-end gap-1.5 h-9 pt-1 border-b border-[var(--fc-border)]">
                            {assistantMsgs.map((m, idx) => {
                              const isLatestActive = isStreaming && m.id === lastMessageId;
                              const dur = isLatestActive
                                ? Math.max(elapsedMs, m.streamDurationMs || 150)
                                : m.streamDurationMs || 280;
                              const heightPct = Math.min(100, Math.max(16, Math.round((dur / maxDur) * 100)));
                              const turnKey = m.id || `assistant-${idx}`;
                              return (
                                <button
                                  key={turnKey}
                                  type="button"
                                  onClick={() => toggleTurnExpanded(turnKey)}
                                  title={`Turn ${idx + 1}: ${Math.round(dur)}ms${
                                    typeof m.ttftMs === 'number' ? ` · TTFT ${m.ttftMs}ms` : ''
                                  }`}
                                  style={{
                                    height: `${heightPct}%`,
                                    animationDelay: `${Math.min(idx * 45, 220)}ms`,
                                  }}
                                  className={`flex-1 rounded-t origin-bottom transition-all duration-150 fc-step-enter ${
                                    isLatestActive
                                      ? 'bg-[var(--fc-accent)]'
                                      : expandedTurnIds[turnKey]
                                        ? 'bg-[var(--fc-muted)]'
                                        : 'bg-[var(--fc-border)] hover:bg-[var(--fc-muted)]'
                                  }`}
                                />
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}

                    {/* Staggered Collapsible Thought Tree per Turn */}
                    <div className="space-y-1.5">
                      {messages.map((m, idx) => {
                        const turnKey = m.id || `turn-${idx}`;
                        const isTurnOpen = Boolean(expandedTurnIds[turnKey]);
                        const hasRunningTool = Boolean(
                          m.toolTraces?.some((tr) => tr.status === 'running'),
                        );
                        return (
                          <div
                            key={turnKey}
                            style={{ animationDelay: `${Math.min(idx * 40, 240)}ms` }}
                            className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden fc-step-enter"
                          >
                            <button
                              type="button"
                              onClick={() => toggleTurnExpanded(turnKey)}
                              aria-expanded={isTurnOpen}
                              className="w-full flex items-center justify-between px-3 py-1.5 text-[11px] font-mono hover:bg-[var(--fc-elevated)] transition-colors"
                            >
                              <span className="flex items-center gap-1.5 text-[var(--fc-text)] truncate">
                                <ChevronRight
                                  className={`w-3 h-3 text-[var(--fc-muted)] shrink-0 transition-transform duration-200 ${
                                    isTurnOpen ? 'rotate-90' : ''
                                  }`}
                                />
                                {hasRunningTool || (isStreaming && m.id === lastMessageId) ? (
                                  <Loader2 className="w-3 h-3 text-[var(--fc-text)] shrink-0 animate-spin" />
                                ) : (
                                  <Cpu className="w-3 h-3 text-[var(--fc-muted)] shrink-0" />
                                )}
                                <span>
                                  Turn {idx + 1} · {m.role}
                                </span>
                              </span>
                              <span className="text-[var(--fc-muted)] tabular-nums shrink-0">
                                {m.toolTraces?.length || 0} tools
                                {m.streamDurationMs ? ` · ${Math.round(m.streamDurationMs)}ms` : ''}
                              </span>
                            </button>

                            <div className="fc-collapse" data-open={isTurnOpen ? 'true' : 'false'}>
                              <div className="fc-collapse-inner">
                                <div className="p-2.5 space-y-2 text-[11px] font-mono border-t border-[var(--fc-border)] bg-[var(--fc-canvas)]">
                                  <div className="text-[var(--fc-muted)] whitespace-pre-wrap leading-relaxed">
                                    {m.content
                                      ? m.content.slice(0, 240) + (m.content.length > 240 ? '...' : '')
                                      : '(Waiting for output)'}
                                  </div>
                                  {m.toolTraces && m.toolTraces.length > 0 && (() => {
                                    const nodeMap = new Map<
                                      string,
                                      {
                                        key: string;
                                        label: string;
                                        kind: 'file' | 'folder' | 'terminal' | 'workspace';
                                        steps: Array<{ trace: AgentToolTrace; order: number }>;
                                      }
                                    >();

                                    m.toolTraces.forEach((tr, stepIdx) => {
                                      const toolLower = tr.toolName.toLowerCase();
                                      const isTerminal = toolLower === 'bash' || toolLower === 'terminal';
                                      const isFolder = toolLower === 'folder' || toolLower === 'project';
                                      const target = isTerminal
                                        ? 'Terminal Verification'
                                        : tr.inputSummary || tr.toolName;
                                      const groupKey = `${turnKey}::${isTerminal ? 'terminal' : target}`;
                                      if (!nodeMap.has(groupKey)) {
                                        nodeMap.set(groupKey, {
                                          key: groupKey,
                                          label: target,
                                          kind: isTerminal
                                            ? 'terminal'
                                            : isFolder
                                              ? 'folder'
                                              : toolLower === 'read' || toolLower === 'write' || toolLower === 'edit'
                                                ? 'file'
                                                : 'workspace',
                                          steps: [],
                                        });
                                      }
                                      nodeMap.get(groupKey)!.steps.push({ trace: tr, order: stepIdx + 1 });
                                    });

                                    const treeNodes = Array.from(nodeMap.values());

                                    return (
                                      <div className="space-y-1.5 pt-1.5 border-t border-[var(--fc-border)]">
                                        {treeNodes.map((node, nodeIdx) => {
                                          const isNodeOpen = expandedTreeNodeIds[node.key] ?? true;
                                          const hasNodeRunning = node.steps.some(
                                            (s) => s.trace.status === 'running',
                                          );
                                          const hasNodeError = node.steps.some(
                                            (s) => s.trace.status === 'error',
                                          );
                                          const orderLabel =
                                            node.steps.length === 1
                                              ? `#${node.steps[0].order}`
                                              : `#${node.steps[0].order}-${node.steps[node.steps.length - 1].order}`;

                                          return (
                                            <div
                                              key={node.key}
                                              style={{ animationDelay: `${Math.min(nodeIdx * 45, 220)}ms` }}
                                              className="rounded-md border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden fc-step-enter"
                                            >
                                              <button
                                                type="button"
                                                onClick={() => toggleTreeNodeExpanded(node.key)}
                                                aria-expanded={isNodeOpen}
                                                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] hover:bg-[var(--fc-elevated)] transition-colors"
                                              >
                                                <span className="flex items-center gap-1.5 text-[var(--fc-text)] min-w-0">
                                                  <ChevronRight
                                                    className={`w-3 h-3 text-[var(--fc-muted)] shrink-0 transition-transform duration-200 ${
                                                      isNodeOpen ? 'rotate-90' : ''
                                                    }`}
                                                  />
                                                  {node.kind === 'terminal' ? (
                                                    <Terminal className="w-3 h-3 text-[var(--fc-muted)] shrink-0" />
                                                  ) : node.kind === 'folder' ? (
                                                    <Folder className="w-3 h-3 text-[var(--fc-muted)] shrink-0" />
                                                  ) : node.kind === 'file' ? (
                                                    <FileCode2 className="w-3 h-3 text-[var(--fc-muted)] shrink-0" />
                                                  ) : (
                                                    <Wrench className="w-3 h-3 text-[var(--fc-muted)] shrink-0" />
                                                  )}
                                                  <span className="truncate font-medium">
                                                    {node.label}
                                                  </span>
                                                </span>

                                                <span className="flex items-center gap-2 shrink-0 text-[10px] tabular-nums text-[var(--fc-muted)]">
                                                  <span>{orderLabel}</span>
                                                  <span>·</span>
                                                  <span>
                                                    {hasNodeRunning
                                                      ? 'running'
                                                      : hasNodeError
                                                        ? 'error'
                                                        : `${node.steps.length} ${
                                                            node.steps.length === 1 ? 'step' : 'steps'
                                                          }`}
                                                  </span>
                                                </span>
                                              </button>

                                              <div
                                                className="fc-collapse"
                                                data-open={isNodeOpen ? 'true' : 'false'}
                                              >
                                                <div className="fc-collapse-inner">
                                                  <div className="px-2.5 py-1.5 space-y-1 border-t border-[var(--fc-border)] bg-[var(--fc-canvas)]">
                                                    {node.steps.map(({ trace, order }, sIdx) => (
                                                      <div
                                                        key={trace.id}
                                                        style={{
                                                          animationDelay: `${Math.min(sIdx * 35, 180)}ms`,
                                                        }}
                                                        className="flex items-center justify-between gap-2 text-[10px] fc-step-enter"
                                                      >
                                                        <span className="flex items-center gap-1.5 text-[var(--fc-text)] min-w-0">
                                                          <span className="text-[var(--fc-muted)] tabular-nums shrink-0">
                                                            {String(order).padStart(2, '0')}.
                                                          </span>
                                                          {trace.status === 'running' ? (
                                                            <Loader2 className="w-2.5 h-2.5 text-[var(--fc-text)] shrink-0 animate-spin" />
                                                          ) : trace.status === 'error' ? (
                                                            <AlertCircle className="w-2.5 h-2.5 text-red-400 shrink-0" />
                                                          ) : (
                                                            <Check className="w-2.5 h-2.5 text-emerald-400 shrink-0" />
                                                          )}
                                                          <span className="truncate">
                                                            {trace.toolName}
                                                            {node.kind === 'terminal'
                                                              ? ` · ${trace.inputSummary}`
                                                              : ''}
                                                          </span>
                                                        </span>
                                                        <span className="text-[var(--fc-muted)] shrink-0 tabular-nums truncate max-w-[160px]">
                                                          {trace.outputSummary || trace.status}
                                                        </span>
                                                      </div>
                                                    ))}
                                                  </div>
                                                </div>
                                              </div>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    );
                                  })()}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Pending Gates Banner (only if queued items exist) */}
          {(pendingDiffCount > 0 || pendingTerminalCount > 0) && (
            <div className="flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] text-xs">
              <span className="text-[var(--fc-muted)]">
                Pending agent actions require review
              </span>
              <div className="flex items-center gap-2 shrink-0">
                {pendingDiffCount > 0 && (
                  <button
                    type="button"
                    onClick={onOpenDiffView}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] whitespace-nowrap"
                  >
                    <FileDiff className="w-3.5 h-3.5" />
                    <span>{pendingDiffCount} Diffs</span>
                  </button>
                )}
                {pendingTerminalCount > 0 && (
                  <button
                    type="button"
                    onClick={onOpenTerminalView}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] whitespace-nowrap"
                  >
                    <Terminal className="w-3.5 h-3.5" />
                    <span>{pendingTerminalCount} Commands</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Codex Focused Composer */}
          <form
            onSubmit={handleSubmit}
            className="rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] focus-within:border-[var(--fc-muted)] transition-colors overflow-hidden"
          >
            <textarea
              rows={2}
              value={promptInput}
              onChange={(e) => setPromptInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSubmit(e);
                }
              }}
              placeholder="Ask ForgeCode to build features, edit files, or verify tests locally..."
              className="w-full px-4 pt-3.5 pb-2 text-sm bg-transparent text-[var(--fc-text)] placeholder:text-[var(--fc-muted)] resize-none focus:outline-none"
            />

            <div className="px-3 pb-2.5 pt-1 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0 text-[11px] text-[var(--fc-muted)]">
                {ollamaStatus.models.length > 0 ? (
                  <select
                    value={selectedModel}
                    onChange={(e) => onChangeModel(e.target.value)}
                    aria-label="Active Ollama model"
                    className="px-2 py-1 rounded-md bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-[11px] text-[var(--fc-text)] focus:outline-none max-w-[170px] truncate"
                  >
                    {ollamaStatus.models.map((m) => (
                      <option key={m.name} value={m.name}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <button
                    type="button"
                    onClick={() => onOpenSettings('models')}
                    className="font-mono text-[11px] text-[var(--fc-text)] hover:underline truncate"
                  >
                    {selectedModel}
                  </button>
                )}

                <span aria-hidden="true">·</span>

                <button
                  type="button"
                  onClick={() => onOpenSettings('autonomy')}
                  className="inline-flex items-center gap-1 hover:text-[var(--fc-text)] transition-colors whitespace-nowrap shrink-0"
                  title="Configure autonomous execution and terminal permissions"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>
                    {autoApplyEdits && autoRunTerminal ? 'Full Auto' : 'Approval Gate'}
                  </span>
                </button>

                <span aria-hidden="true" className="hidden sm:inline">
                  ·
                </span>

                <button
                  type="button"
                  onClick={() => onOpenSettings('models')}
                  className="hidden sm:inline-flex items-center gap-1 font-mono tabular-nums hover:text-[var(--fc-text)] transition-colors whitespace-nowrap shrink-0"
                >
                  <Settings2 className="w-3 h-3" />
                  <span>
                    {Math.round(contextLength / 1024)}k{useVectorRag ? ' · RAG' : ''}
                  </span>
                </button>

                {activeFilePath && (
                  <>
                    <span aria-hidden="true" className="hidden md:inline">
                      ·
                    </span>
                    <span className="hidden md:inline font-mono truncate max-w-[160px]">
                      {activeFilePath}
                    </span>
                  </>
                )}
              </div>

              <div className="shrink-0">
                {isStreaming ? (
                  <button
                    type="button"
                    onClick={onStopStream}
                    title="Stop generation"
                    aria-label="Stop generation"
                    className="p-2 rounded-lg border border-red-500/40 bg-red-500/15 text-red-400 hover:bg-red-500/25 transition-colors"
                  >
                    <Square className="w-4 h-4 fill-current" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!promptInput.trim()}
                    title="Send prompt"
                    aria-label="Send prompt"
                    className="p-2 rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-35 hover:opacity-90 transition-opacity"
                  >
                    <ArrowUp className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>
          </form>
        </div>
      </div>
    </section>
  );
}
