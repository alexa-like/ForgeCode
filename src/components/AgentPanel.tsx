import { useState } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronUp,
  Database,
  FileDiff,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  Square,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { AgentMessage, OllamaStatus } from '../types/ide';

interface AgentPanelProps {
  ollamaUrl: string;
  onChangeOllamaUrl: (url: string) => void;
  ollamaStatus: OllamaStatus;
  selectedModel: string;
  onChangeModel: (model: string) => void;
  embeddingModel: string;
  onChangeEmbeddingModel: (model: string) => void;
  useVectorRag: boolean;
  onToggleVectorRag: () => void;
  autoApplyEdits: boolean;
  onToggleAutoApplyEdits: () => void;
  autoRunTerminal: boolean;
  onToggleAutoRunTerminal: () => void;
  activeFilePath: string | null;
  messages: AgentMessage[];
  isStreaming: boolean;
  pendingDiffCount: number;
  pendingTerminalCount: number;
  onRefreshOllama: () => void;
  onSendPrompt: (prompt: string) => void;
  onStopStream: () => void;
  onOpenDiffView: () => void;
  onOpenTerminalView: () => void;
}

const STARTER_PROMPTS = [
  'Add hover accent borders to cards in styles.css',
  'Explain how monthly runway is calculated in this workspace',
  'Suggest improvements for accessibility and contrast',
];

export function AgentPanel({
  ollamaUrl,
  onChangeOllamaUrl,
  ollamaStatus,
  selectedModel,
  onChangeModel,
  embeddingModel,
  onChangeEmbeddingModel,
  useVectorRag,
  onToggleVectorRag,
  autoApplyEdits,
  onToggleAutoApplyEdits,
  autoRunTerminal,
  onToggleAutoRunTerminal,
  activeFilePath,
  messages,
  isStreaming,
  pendingDiffCount,
  pendingTerminalCount,
  onRefreshOllama,
  onSendPrompt,
  onStopStream,
  onOpenDiffView,
  onOpenTerminalView,
}: AgentPanelProps) {
  const [promptInput, setPromptInput] = useState('');
  const [showConfig, setShowConfig] = useState(false);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!promptInput.trim() || isStreaming) return;
    onSendPrompt(promptInput.trim());
    setPromptInput('');
  };

  return (
    <aside className="w-[400px] shrink-0 border-l border-[var(--fc-border)] bg-[var(--fc-surface)] flex flex-col min-h-0">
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
                  ? `Ollama Connected · ${selectedModel}`
                  : 'Offline Sandbox · Ollama Disconnected'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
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
              title="Ollama & SDK configuration"
              className="inline-flex items-center gap-1 px-2 py-1.5 text-xs rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors"
            >
              <Settings2 className="w-3.5 h-3.5" />
              {showConfig ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
          </div>
        </div>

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

            <div className="pt-1 border-t border-[var(--fc-border)] text-[11px] text-[var(--fc-muted)] space-y-1">
              <p className="flex items-center gap-1.5 text-[var(--fc-text)] font-medium">
                <ShieldCheck className="w-3.5 h-3.5 text-[var(--fc-accent)]" />
                Windows Local Launch Command
              </p>
              <code className="block p-1.5 rounded bg-[var(--fc-surface)] font-mono text-[11px] text-[var(--fc-muted)] break-all">
                OLLAMA_CONTEXT_LENGTH=64000 ollama serve
              </code>
            </div>
          </div>
        )}

        {/* Quick Mode Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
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
              LanceDB RAG {useVectorRag ? 'On' : 'Off'}
            </button>
            <button
              type="button"
              onClick={onToggleAutoApplyEdits}
              className={`px-2 py-1 rounded border text-[11px] font-medium transition-colors whitespace-nowrap ${
                autoApplyEdits
                  ? 'border-amber-500 text-amber-400 bg-[var(--fc-elevated)]'
                  : 'border-[var(--fc-border)] text-[var(--fc-muted)]'
              }`}
            >
              {autoApplyEdits ? 'Auto-Apply Edits' : 'Diff Review Gate'}
            </button>
            <button
              type="button"
              onClick={onToggleAutoRunTerminal}
              className={`px-2 py-1 rounded border text-[11px] font-medium transition-colors whitespace-nowrap ${
                autoRunTerminal
                  ? 'border-amber-500 text-amber-400 bg-[var(--fc-elevated)]'
                  : 'border-[var(--fc-border)] text-[var(--fc-muted)]'
              }`}
            >
              {autoRunTerminal ? 'Auto-Run Terminal' : 'Terminal Gate'}
            </button>
          </div>

          <div className="flex items-center gap-2.5">
            {pendingDiffCount > 0 && (
              <button
                type="button"
                onClick={onOpenDiffView}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fc-accent)] hover:underline whitespace-nowrap"
              >
                <FileDiff className="w-3 h-3" />
                {pendingDiffCount} Pending
              </button>
            )}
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
      </div>

      {/* Conversation Thread */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
        {messages.length === 0 ? (
          <div className="space-y-4 py-4">
            <div className="p-3.5 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-canvas)] space-y-1.5">
              <p className="text-xs font-semibold text-[var(--fc-text)]">
                Private Offline Coding Agent
              </p>
              <p className="text-xs text-[var(--fc-muted)] leading-relaxed">
                Routes the official Claude Agent SDK directly to your local Ollama server with LanceDB code retrieval and diff approval gates.
              </p>
            </div>

            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-[var(--fc-muted)]">Try a workspace task</p>
              {STARTER_PROMPTS.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  onClick={() => onSendPrompt(starter)}
                  className="w-full text-left px-3 py-2 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-canvas)] hover:border-[var(--fc-accent)] text-xs text-[var(--fc-text)] transition-colors"
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={`space-y-2 ${
                msg.role === 'user' ? 'pl-6' : ''
              }`}
            >
              <div
                className={`rounded-lg p-3 text-xs leading-relaxed border ${
                  msg.role === 'user'
                    ? 'bg-[var(--fc-elevated)] border-[var(--fc-border)] text-[var(--fc-text)]'
                    : 'bg-[var(--fc-canvas)] border-[var(--fc-border)] text-[var(--fc-text)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-1.5 text-[11px] text-[var(--fc-muted)]">
                  <span className="font-medium text-[var(--fc-text)]">
                    {msg.role === 'user' ? 'You' : 'ForgeCode Agent'}
                  </span>
                  {msg.modeLabel && <span className="truncate">{msg.modeLabel}</span>}
                </div>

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

                <div className="whitespace-pre-wrap break-words font-sans">
                  {msg.content || (isStreaming ? 'Thinking...' : '')}
                </div>

                {(msg.proposedDiffIds?.length || msg.proposedTerminalIds?.length) ? (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    {msg.proposedDiffIds && msg.proposedDiffIds.length > 0 && (
                      <button
                        type="button"
                        onClick={onOpenDiffView}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)]"
                      >
                        <FileDiff className="w-3.5 h-3.5" />
                        Inspect Proposed Diff ({msg.proposedDiffIds.length})
                      </button>
                    )}
                    {msg.proposedTerminalIds && msg.proposedTerminalIds.length > 0 && (
                      <button
                        type="button"
                        onClick={onOpenTerminalView}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded border border-[var(--fc-accent)] text-[var(--fc-accent)] hover:bg-[var(--fc-elevated)] transition-colors"
                      >
                        <Terminal className="w-3.5 h-3.5" />
                        Inspect in PC Terminal ({msg.proposedTerminalIds.length})
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          ))
        )}
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="p-3 border-t border-[var(--fc-border)] space-y-2">
        {activeFilePath && (
          <p className="text-[11px] font-mono text-[var(--fc-muted)] truncate">
            Active file: {activeFilePath}
          </p>
        )}
        <div className="flex items-end gap-2">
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
            placeholder="Describe a local code edit, refactor, or bug fix..."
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
