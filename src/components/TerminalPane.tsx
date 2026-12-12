import { useState } from 'react';
import {
  Check,
  Copy,
  CornerDownLeft,
  ExternalLink,
  Loader2,
  Play,
  Radio,
  Send,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BackgroundProcessInfo,
  TerminalCommandProposal,
  TerminalEntry,
} from '../types/ide';

interface TerminalPaneProps {
  workspaceRoot: string;
  proposals: TerminalCommandProposal[];
  entries: TerminalEntry[];
  backgroundProcesses: BackgroundProcessInfo[];
  isRunning: boolean;
  onRunCommand: (command: string, proposalId?: string) => Promise<void> | void;
  onStopCommand?: () => void;
  onSendStdin: (processId: string, input: string) => Promise<void> | void;
  onRunBackgroundProcess: (command: string) => Promise<void> | void;
  onStopBackgroundProcess: (id: string) => Promise<void> | void;
  onClearBackgroundProcesses: () => Promise<void> | void;
  onOpenPreviewUrl?: (url: string) => void;
  onRejectProposal: (id: string) => void;
  onClearHistory: () => void;
}

const QUICK_COMMANDS = [
  'ollama list',
  'git status',
  'node -v',
  'python --version',
];

export function TerminalPane({
  workspaceRoot,
  proposals,
  entries,
  backgroundProcesses,
  isRunning,
  onRunCommand,
  onStopCommand,
  onSendStdin,
  onRunBackgroundProcess,
  onStopBackgroundProcess,
  onClearBackgroundProcesses,
  onOpenPreviewUrl,
  onRejectProposal,
  onClearHistory,
}: TerminalPaneProps) {
  const [commandInput, setCommandInput] = useState('');
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const [stdinDrafts, setStdinDrafts] = useState<Record<string, string>>({});
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = commandInput.trim();
    if (!trimmed || isRunning) return;
    setCmdHistory((prev) => [trimmed, ...prev.slice(0, 39)]);
    setHistoryCursor(-1);
    setCommandInput('');
    await onRunCommand(trimmed);
  };

  const handleRunInBackground = async () => {
    const trimmed = commandInput.trim();
    if (!trimmed) return;
    setCmdHistory((prev) => [trimmed, ...prev.slice(0, 39)]);
    setHistoryCursor(-1);
    setCommandInput('');
    await onRunBackgroundProcess(trimmed);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp' && cmdHistory.length > 0) {
      e.preventDefault();
      const nextIdx = Math.min(historyCursor + 1, cmdHistory.length - 1);
      setHistoryCursor(nextIdx);
      setCommandInput(cmdHistory[nextIdx]);
    } else if (e.key === 'ArrowDown') {
      if (historyCursor <= 0) {
        setHistoryCursor(-1);
        setCommandInput('');
      } else {
        e.preventDefault();
        const nextIdx = historyCursor - 1;
        setHistoryCursor(nextIdx);
        setCommandInput(cmdHistory[nextIdx]);
      }
    }
  };

  const handleStdinSubmit = async (processId: string, e: React.FormEvent) => {
    e.preventDefault();
    const raw = stdinDrafts[processId] ?? '';
    setStdinDrafts((prev) => ({ ...prev, [processId]: '' }));
    await onSendStdin(processId, `${raw}\n`);
  };

  const handleCopyUrl = (url: string) => {
    navigator.clipboard.writeText(url).catch(() => {});
    setCopiedUrl(url);
    setTimeout(() => {
      setCopiedUrl((curr) => (curr === url ? null : curr));
    }, 1800);
  };

  const hasStoppedBackground = backgroundProcesses.some((p) => !p.running);

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[var(--fc-canvas)]">
      {/* Header & Working Directory */}
      <div className="px-5 py-3 border-b border-[var(--fc-border)] bg-[var(--fc-surface)] flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <Terminal className="w-4 h-4 text-[var(--fc-accent)] shrink-0" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-[var(--fc-text)]">
              PC Terminal · Workspace Shell
            </p>
            <p className="text-[11px] font-mono text-[var(--fc-muted)] truncate">
              cwd: {workspaceRoot || 'Home directory'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="hidden lg:flex items-center gap-1.5">
            {QUICK_COMMANDS.map((cmd) => (
              <button
                key={cmd}
                type="button"
                disabled={isRunning}
                onClick={() => onRunCommand(cmd)}
                className="px-2.5 py-1 rounded border border-[var(--fc-border)] bg-[var(--fc-canvas)] hover:border-[var(--fc-accent)] font-mono text-[11px] text-[var(--fc-muted)] hover:text-[var(--fc-text)] transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                {cmd}
              </button>
            ))}
          </div>

          {entries.length > 0 && (
            <button
              type="button"
              onClick={onClearHistory}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Background Servers, Proposals & Execution History */}
      <div className="flex-1 overflow-y-auto p-5 space-y-4">
        {backgroundProcesses.length > 0 && (
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold text-[var(--fc-muted)] flex items-center gap-1.5">
                <Radio className="w-3.5 h-3.5 text-[var(--fc-accent)]" />
                Background Processes ({backgroundProcesses.filter((p) => p.running).length} active)
              </h2>
              {hasStoppedBackground && (
                <button
                  type="button"
                  onClick={onClearBackgroundProcesses}
                  className="text-[11px] text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
                >
                  Clear Stopped
                </button>
              )}
            </div>

            {backgroundProcesses.map((proc) => (
              <div
                key={proc.id}
                className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden"
              >
                <div className="px-4 py-2 bg-[var(--fc-elevated)] border-b border-[var(--fc-border)] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="min-w-0 flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        proc.running ? 'bg-emerald-500' : 'bg-[var(--fc-muted)]'
                      }`}
                    />
                    <span className="font-mono font-semibold text-[var(--fc-text)] break-all">
                      $ {proc.command}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {proc.running ? (
                      <button
                        type="button"
                        onClick={() => onStopBackgroundProcess(proc.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded border border-red-500/40 bg-red-500/10 text-red-400 hover:bg-red-500/20 whitespace-nowrap"
                      >
                        <Square className="w-3 h-3 fill-current" />
                        Stop
                      </button>
                    ) : (
                      <span className="font-mono text-[11px] tabular-nums text-[var(--fc-muted)]">
                        exit {proc.exitCode ?? '?'}
                      </span>
                    )}
                  </div>
                </div>

                {proc.detectedUrls.length > 0 && (
                  <div className="px-4 py-2 border-b border-[var(--fc-border)] flex flex-wrap items-center gap-2 bg-[var(--fc-canvas)]">
                    <span className="text-[11px] text-[var(--fc-muted)]">Detected URLs:</span>
                    {proc.detectedUrls.map((url) => (
                      <div key={url} className="inline-flex items-center gap-1">
                        {onOpenPreviewUrl && (
                          <button
                            type="button"
                            onClick={() => onOpenPreviewUrl(url)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[var(--fc-accent)]/60 bg-[var(--fc-surface)] font-mono text-[11px] text-[var(--fc-accent)] hover:bg-[var(--fc-elevated)]"
                          >
                            <ExternalLink className="w-3 h-3" />
                            Preview {url}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleCopyUrl(url)}
                          title="Copy URL"
                          className="p-1 rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
                        >
                          {copiedUrl === url ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <pre className="px-4 py-2.5 font-mono text-[11px] text-[var(--fc-text)] max-h-40 overflow-auto whitespace-pre-wrap break-words">
                  {proc.logsTail || (proc.running ? 'Listening for server output...' : '(no output)')}
                </pre>
              </div>
            ))}
          </section>
        )}

        {proposals.length > 0 && (
          <section className="space-y-2.5">
            <h2 className="text-xs font-semibold text-[var(--fc-muted)]">
              Agent Terminal Queue
            </h2>
            {proposals.map((proposal) => (
              <div
                key={proposal.id}
                className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-[var(--fc-elevated)] border-b border-[var(--fc-border)]">
                  <div className="min-w-0">
                    <p className="text-xs font-mono font-semibold text-[var(--fc-text)] break-all">
                      $ {proposal.command}
                    </p>
                    <p className="text-[11px] text-[var(--fc-muted)] mt-0.5">
                      {proposal.reason}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {proposal.status === 'pending' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => onRejectProposal(proposal.id)}
                          disabled={isRunning}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-canvas)] transition-colors disabled:opacity-50 whitespace-nowrap"
                        >
                          <X className="w-3.5 h-3.5" />
                          Reject
                        </button>
                        <button
                          type="button"
                          onClick={() => onRunCommand(proposal.command, proposal.id)}
                          disabled={isRunning}
                          className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-50 whitespace-nowrap"
                        >
                          <Play className="w-3 h-3" />
                          Run Command
                        </button>
                      </>
                    ) : (
                      <span
                        className={`inline-flex items-center gap-1 text-xs font-mono tabular-nums ${
                          proposal.status === 'executed'
                            ? proposal.exitCode === 0
                              ? 'text-emerald-400'
                              : 'text-amber-400'
                            : 'text-[var(--fc-muted)]'
                        }`}
                      >
                        {proposal.status === 'executed' ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            exit {proposal.exitCode ?? '?'}
                          </>
                        ) : (
                          'Rejected'
                        )}
                      </span>
                    )}
                  </div>
                </div>

                {proposal.status === 'executed' && (proposal.stdout || proposal.stderr) && (
                  <div className="px-4 py-2.5 font-mono text-xs space-y-2 max-h-48 overflow-auto">
                    {proposal.stdout && (
                      <pre className="whitespace-pre-wrap break-words text-[var(--fc-text)]">
                        {proposal.stdout}
                      </pre>
                    )}
                    {proposal.stderr && (
                      <pre className="whitespace-pre-wrap break-words text-red-400">
                        {proposal.stderr}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            ))}
          </section>
        )}

        {entries.length === 0 && proposals.length === 0 && backgroundProcesses.length === 0 ? (
          <div className="h-full min-h-[260px] flex flex-col items-center justify-center text-center p-6">
            <Terminal className="w-8 h-8 text-[var(--fc-muted)] mb-3" />
            <h2 className="text-base font-semibold text-[var(--fc-text)] mb-1">
              Local PC Shell Ready
            </h2>
            <p className="text-xs text-[var(--fc-muted)] max-w-md leading-relaxed mb-4">
              Run builds, interactive CLI prompts, tests, or start persistent background dev servers inside your workspace folder.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {QUICK_COMMANDS.map((cmd) => (
                <button
                  key={cmd}
                  type="button"
                  disabled={isRunning}
                  onClick={() => onRunCommand(cmd)}
                  className="px-3 py-1.5 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] hover:border-[var(--fc-accent)] font-mono text-xs text-[var(--fc-text)] transition-colors"
                >
                  {cmd}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <section className="space-y-3">
            {entries.length > 0 && (proposals.length > 0 || backgroundProcesses.length > 0) && (
              <h2 className="text-xs font-semibold text-[var(--fc-muted)]">
                Command Output Log
              </h2>
            )}
            {entries.map((entry) => (
              <article
                key={entry.id}
                className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden"
              >
                <div className="px-4 py-2 bg-[var(--fc-elevated)] border-b border-[var(--fc-border)] flex items-center justify-between gap-3 text-xs">
                  <span className="font-mono font-semibold text-[var(--fc-text)] break-all">
                    $ {entry.command}
                  </span>
                  {entry.running ? (
                    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums shrink-0 text-[var(--fc-accent)]">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      Running...
                    </span>
                  ) : (
                    <span
                      className={`font-mono text-[11px] tabular-nums shrink-0 ${
                        entry.exitCode === 0 ? 'text-emerald-400' : 'text-red-400'
                      }`}
                    >
                      exit {entry.exitCode ?? '?'} · {entry.durationMs} ms
                    </span>
                  )}
                </div>

                <div className="p-4 font-mono text-xs space-y-2 max-h-80 overflow-auto">
                  {entry.stdout ? (
                    <pre className="whitespace-pre-wrap break-words text-[var(--fc-text)]">
                      {entry.stdout}
                    </pre>
                  ) : null}
                  {entry.stderr ? (
                    <pre className="whitespace-pre-wrap break-words text-red-400">
                      {entry.stderr}
                    </pre>
                  ) : null}
                  {!entry.stdout && !entry.stderr && (
                    <p className="text-[var(--fc-muted)]">
                      {entry.running ? 'Streaming command output...' : '(completed with no console output)'}
                    </p>
                  )}
                </div>

                {entry.running && entry.processId && (
                  <form
                    onSubmit={(e) => handleStdinSubmit(entry.processId!, e)}
                    className="px-4 py-2 border-t border-[var(--fc-border)] bg-[var(--fc-canvas)] flex items-center gap-2"
                  >
                    <span className="font-mono text-[11px] text-[var(--fc-accent)] shrink-0">
                      stdin &gt;
                    </span>
                    <input
                      type="text"
                      value={stdinDrafts[entry.processId] ?? ''}
                      onChange={(e) =>
                        setStdinDrafts((prev) => ({
                          ...prev,
                          [entry.processId!]: e.target.value,
                        }))
                      }
                      placeholder="Type prompt answer (e.g. y) and press Send..."
                      className="flex-1 min-w-0 px-2.5 py-1 rounded bg-[var(--fc-surface)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
                    />
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] text-xs font-medium whitespace-nowrap shrink-0"
                    >
                      <Send className="w-3 h-3" />
                      Send
                    </button>
                  </form>
                )}
              </article>
            ))}
          </section>
        )}
      </div>

      {/* Command Prompt Bar */}
      <form
        onSubmit={handleSubmit}
        className="px-5 py-3 border-t border-[var(--fc-border)] bg-[var(--fc-surface)] flex items-center gap-2"
      >
        <span className="font-mono text-xs font-semibold text-[var(--fc-accent)] shrink-0">
          $
        </span>
        <input
          type="text"
          value={commandInput}
          onChange={(e) => setCommandInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Run command (e.g. npm test) or launch dev server in Background..."
          className="flex-1 px-3 py-2 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
        />
        <button
          type="button"
          disabled={!commandInput.trim()}
          onClick={handleRunInBackground}
          title="Start long-running server in background"
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-canvas)] text-[var(--fc-text)] hover:border-[var(--fc-accent)] text-xs font-medium disabled:opacity-40 shrink-0 whitespace-nowrap"
        >
          <Radio className="w-3.5 h-3.5 text-[var(--fc-accent)]" />
          Background
        </button>
        {isRunning && onStopCommand ? (
          <button
            type="button"
            onClick={onStopCommand}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-red-500/40 bg-red-500/10 text-red-400 hover:bg-red-500/20 text-xs font-semibold shrink-0 whitespace-nowrap transition-colors"
          >
            <Square className="w-3.5 h-3.5 fill-current" />
            Stop
          </button>
        ) : (
          <button
            type="submit"
            disabled={!commandInput.trim() || isRunning}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] text-xs font-semibold disabled:opacity-40 shrink-0 whitespace-nowrap"
          >
            {isRunning ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                Running
              </>
            ) : (
              <>
                <CornerDownLeft className="w-3.5 h-3.5" />
                Run
              </>
            )}
          </button>
        )}
      </form>
    </div>
  );
}
