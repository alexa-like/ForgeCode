import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { GitFileChange, GitStatusInfo } from '../types/ide';

interface GitPaneProps {
  hasWorkspace: boolean;
  ollamaUrl: string;
  selectedModel: string;
  onWorkspaceFilesChanged: () => void;
  onOpenFile: (filePath: string) => void;
}

export function GitPane({
  hasWorkspace,
  ollamaUrl,
  selectedModel,
  onWorkspaceFilesChanged,
  onOpenFile,
}: GitPaneProps) {
  const [status, setStatus] = useState<GitStatusInfo>({
    isRepo: false,
    gitAvailable: true,
    branch: '',
    branches: [],
    ahead: 0,
    behind: 0,
    changes: [],
  });
  const [loading, setLoading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [viewStagedDiff, setViewStagedDiff] = useState(false);
  const [diffText, setDiffText] = useState('');
  const [loadingDiff, setLoadingDiff] = useState(false);

  const [commitMessage, setCommitMessage] = useState('');
  const [draftingCommit, setDraftingCommit] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [showNewBranch, setShowNewBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    if (!hasWorkspace) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/git/status');
      const data = (await res.json()) as GitStatusInfo & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to read Git status');
      }
      setStatus(data);
      if (data.changes.length === 0) {
        setSelectedFile(null);
        setDiffText('');
      } else if (
        !selectedFile ||
        !data.changes.some((c) => c.path === selectedFile)
      ) {
        const first = data.changes[0];
        setSelectedFile(first.path);
        setViewStagedDiff(Boolean(first.staged && !first.unstaged));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Git status failed');
    } finally {
      setLoading(false);
    }
  }, [hasWorkspace, selectedFile]);

  const loadDiff = useCallback(
    async (filePath: string | null, staged: boolean) => {
      if (!hasWorkspace || !filePath || !status.isRepo) {
        setDiffText('');
        return;
      }
      setLoadingDiff(true);
      try {
        const params = new URLSearchParams({
          path: filePath,
          staged: staged ? 'true' : 'false',
        });
        const res = await apiFetch(`/api/git/diff?${params.toString()}`);
        const data = (await res.json()) as { diff?: string; error?: string };
        if (res.ok) {
          setDiffText(data.diff || '');
        } else {
          setDiffText('');
        }
      } finally {
        setLoadingDiff(false);
      }
    },
    [hasWorkspace, status.isRepo],
  );

  useEffect(() => {
    loadStatus();
  }, [hasWorkspace]);

  useEffect(() => {
    loadDiff(selectedFile, viewStagedDiff);
  }, [selectedFile, viewStagedDiff, status.changes, loadDiff]);

  const handleInitRepo = async () => {
    setErrorMsg(null);
    const res = await apiFetch('/api/git/init', { method: 'POST' });
    const data = (await res.json()) as GitStatusInfo & { error?: string };
    if (!res.ok) {
      setErrorMsg(data.error || 'Failed to initialize repository');
      return;
    }
    setStatus(data);
  };

  const handleStage = async (paths?: string[]) => {
    setErrorMsg(null);
    const res = await apiFetch('/api/git/stage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    const data = (await res.json()) as GitStatusInfo & { error?: string };
    if (!res.ok) {
      setErrorMsg(data.error || 'Stage failed');
      return;
    }
    setStatus(data);
  };

  const handleUnstage = async (paths?: string[]) => {
    setErrorMsg(null);
    const res = await apiFetch('/api/git/unstage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths }),
    });
    const data = (await res.json()) as GitStatusInfo & { error?: string };
    if (!res.ok) {
      setErrorMsg(data.error || 'Unstage failed');
      return;
    }
    setStatus(data);
  };

  const handleDiscard = async (change: GitFileChange) => {
    setErrorMsg(null);
    const res = await apiFetch('/api/git/discard', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: change.path, untracked: change.untracked }),
    });
    const data = (await res.json()) as { status?: GitStatusInfo; error?: string };
    setConfirmDiscardPath(null);
    if (!res.ok) {
      setErrorMsg(data.error || 'Discard failed');
      return;
    }
    if (data.status) setStatus(data.status);
    onWorkspaceFilesChanged();
  };

  const handleCheckoutBranch = async (branch: string, create = false) => {
    if (!branch.trim()) return;
    setErrorMsg(null);
    const res = await apiFetch('/api/git/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: branch.trim(), create }),
    });
    const data = (await res.json()) as { status?: GitStatusInfo; error?: string };
    if (!res.ok) {
      setErrorMsg(data.error || 'Checkout failed');
      return;
    }
    if (data.status) setStatus(data.status);
    setShowNewBranch(false);
    setNewBranchName('');
    onWorkspaceFilesChanged();
  };

  const handleDraftCommitMsg = async () => {
    setDraftingCommit(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/git/generate-commit-msg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ollamaUrl, model: selectedModel }),
      });
      const data = (await res.json()) as { message?: string; error?: string };
      if (!res.ok) {
        setErrorMsg(data.error || 'Unable to draft commit message');
        return;
      }
      if (data.message) setCommitMessage(data.message);
    } finally {
      setDraftingCommit(false);
    }
  };

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commitMessage.trim()) return;
    setCommitting(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/git/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: commitMessage.trim() }),
      });
      const data = (await res.json()) as GitStatusInfo & { error?: string };
      if (!res.ok) {
        setErrorMsg(data.error || 'Commit failed');
        return;
      }
      setStatus(data);
      setCommitMessage('');
      setDiffText('');
    } finally {
      setCommitting(false);
    }
  };

  if (!hasWorkspace) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[var(--fc-canvas)]">
        <GitBranch className="w-8 h-8 text-[var(--fc-muted)] mb-3" />
        <h2 className="text-base font-semibold text-[var(--fc-text)] mb-1">
          Open a project folder for Git
        </h2>
        <p className="text-xs text-[var(--fc-muted)] max-w-sm">
          Select a local folder to inspect branches, review staged and unstaged diffs, and commit changes.
        </p>
      </div>
    );
  }

  if (!status.gitAvailable) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[var(--fc-canvas)]">
        <GitBranch className="w-8 h-8 text-[var(--fc-muted)] mb-3" />
        <h2 className="text-base font-semibold text-[var(--fc-text)] mb-1">
          Git CLI not found on this machine
        </h2>
        <p className="text-xs text-[var(--fc-muted)] max-w-sm">
          {status.error || 'Install Git and restart ForgeCode Local to manage branches and commits.'}
        </p>
      </div>
    );
  }

  if (!status.isRepo) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[var(--fc-canvas)] space-y-3">
        <GitBranch className="w-8 h-8 text-[var(--fc-muted)]" />
        <div>
          <h2 className="text-base font-semibold text-[var(--fc-text)] mb-1">
            Not a Git repository yet
          </h2>
          <p className="text-xs text-[var(--fc-muted)] max-w-sm">
            Initialize Git in this workspace to track file diffs, switch branches, and create commits.
          </p>
        </div>
        {errorMsg && <p className="text-xs text-red-400">{errorMsg}</p>}
        <button
          type="button"
          onClick={handleInitRepo}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 transition-opacity"
        >
          <GitBranch className="w-3.5 h-3.5" />
          Initialize Git Repository
        </button>
      </div>
    );
  }

  const stagedChanges = status.changes.filter((c) => c.staged);
  const unstagedChanges = status.changes.filter((c) => c.unstaged || c.untracked);
  const activeChange = status.changes.find((c) => c.path === selectedFile) || null;

  return (
    <div className="flex-1 flex min-h-0 bg-[var(--fc-canvas)]">
      {/* Left Column: Branch + Changes + Commit */}
      <div className="w-80 shrink-0 border-r border-[var(--fc-border)] bg-[var(--fc-surface)] flex flex-col min-h-0">
        <div className="p-3 border-b border-[var(--fc-border)] space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <GitBranch className="w-3.5 h-3.5 text-[var(--fc-accent)] shrink-0" />
              <select
                value={status.branch}
                onChange={(e) => handleCheckoutBranch(e.target.value, false)}
                className="flex-1 min-w-0 px-2 py-1 text-xs font-mono rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
              >
                {(!status.branches || status.branches.length === 0) ? (
                  <option value={status.branch}>{status.branch || 'main'}</option>
                ) : (
                  status.branches.map((br) => (
                    <option key={br} value={br}>
                      {br}
                    </option>
                  ))
                )}
              </select>
            </div>
            <button
              type="button"
              onClick={() => setShowNewBranch((v) => !v)}
              title="Create new branch"
              className="p-1.5 rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={loadStatus}
              disabled={loading}
              title="Refresh Git status"
              className="p-1.5 rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)]">
            {status.changes.length} changed
            {(status.ahead || 0) > 0 ? ` · ↑${status.ahead}` : ''}
            {(status.behind || 0) > 0 ? ` · ↓${status.behind}` : ''}
          </div>

          {showNewBranch && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleCheckoutBranch(newBranchName, true);
              }}
              className="flex items-center gap-1.5"
            >
              <input
                type="text"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder="feat/new-branch"
                className="flex-1 min-w-0 px-2 py-1 text-xs font-mono rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
              />
              <button
                type="submit"
                className="px-2.5 py-1 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] whitespace-nowrap"
              >
                Create
              </button>
            </form>
          )}

          {errorMsg && <p className="text-[11px] text-red-400 leading-relaxed">{errorMsg}</p>}
        </div>

        {/* Changes Lists */}
        <div className="flex-1 overflow-y-auto p-3 space-y-4">
          {/* Staged Changes */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-[var(--fc-muted)]">
              <span className="tabular-nums">Staged Changes ({stagedChanges.length})</span>
              {stagedChanges.length > 0 && (
                <button
                  type="button"
                  onClick={() => handleUnstage()}
                  className="hover:text-[var(--fc-text)]"
                >
                  Unstage All
                </button>
              )}
            </div>
            {stagedChanges.length === 0 ? (
              <p className="text-[11px] text-[var(--fc-muted)]/70 py-1">No staged files.</p>
            ) : (
              stagedChanges.map((item) => (
                <div
                  key={`staged:${item.path}`}
                  className={`group flex items-center justify-between gap-1.5 px-2 py-1.5 rounded border text-xs transition-colors ${
                    selectedFile === item.path && viewStagedDiff
                      ? 'border-[var(--fc-accent)] bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                      : 'border-[var(--fc-border)] bg-[var(--fc-canvas)] text-[var(--fc-text)]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFile(item.path);
                      setViewStagedDiff(true);
                    }}
                    className="flex-1 min-w-0 text-left font-mono truncate"
                    title={item.path}
                  >
                    {item.path}
                  </button>
                  <span className="text-[11px] font-mono text-emerald-400 shrink-0">
                    {item.status[0] || 'M'}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleUnstage([item.path])}
                    title="Unstage file"
                    className="p-0.5 text-[var(--fc-muted)] hover:text-[var(--fc-text)] shrink-0"
                  >
                    <Minus className="w-3 h-3" />
                  </button>
                </div>
              ))
            )}
          </div>

          {/* Unstaged Changes */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-[var(--fc-muted)]">
              <span className="tabular-nums">Working Tree ({unstagedChanges.length})</span>
              {unstagedChanges.length > 0 && (
                <button
                  type="button"
                  onClick={() => handleStage()}
                  className="hover:text-[var(--fc-text)]"
                >
                  Stage All
                </button>
              )}
            </div>
            {unstagedChanges.length === 0 ? (
              <p className="text-[11px] text-[var(--fc-muted)]/70 py-1">
                Working tree clean.
              </p>
            ) : (
              unstagedChanges.map((item) => (
                <div
                  key={`unstaged:${item.path}`}
                  className={`group flex items-center justify-between gap-1.5 px-2 py-1.5 rounded border text-xs transition-colors ${
                    selectedFile === item.path && !viewStagedDiff
                      ? 'border-[var(--fc-accent)] bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                      : 'border-[var(--fc-border)] bg-[var(--fc-canvas)] text-[var(--fc-text)]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFile(item.path);
                      setViewStagedDiff(false);
                    }}
                    className="flex-1 min-w-0 text-left font-mono truncate"
                    title={item.path}
                  >
                    {item.path}
                  </button>
                  <span className="text-[11px] font-mono text-[var(--fc-accent)] shrink-0">
                    {item.untracked ? 'U' : item.status[1] || item.status[0] || 'M'}
                  </span>
                  {confirmDiscardPath === item.path ? (
                    <button
                      type="button"
                      onClick={() => handleDiscard(item)}
                      title="Confirm discard changes"
                      className="text-[11px] text-red-400 hover:underline shrink-0"
                    >
                      Confirm
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDiscardPath(item.path)}
                      title="Discard local changes"
                      className="p-0.5 text-[var(--fc-muted)] hover:text-red-400 shrink-0"
                    >
                      <RotateCcw className="w-3 h-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleStage([item.path])}
                    title="Stage file"
                    className="p-0.5 text-[var(--fc-muted)] hover:text-emerald-400 shrink-0"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Commit Composer */}
        <form
          onSubmit={handleCommit}
          className="p-3 border-t border-[var(--fc-border)] space-y-2"
        >
          <textarea
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            rows={2}
            placeholder={
              stagedChanges.length > 0
                ? 'Commit message...'
                : 'Stage changes to commit...'
            }
            className="w-full px-2.5 py-2 text-xs rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)] resize-none"
          />
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleDraftCommitMsg}
              disabled={draftingCommit || status.changes.length === 0}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] disabled:opacity-40 whitespace-nowrap"
            >
              <Sparkles className="w-3 h-3 text-[var(--fc-accent)]" />
              {draftingCommit ? 'Drafting...' : 'Draft Msg'}
            </button>
            <button
              type="submit"
              disabled={committing || stagedChanges.length === 0 || !commitMessage.trim()}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-40 whitespace-nowrap"
            >
              <GitCommitHorizontal className="w-3.5 h-3.5" />
              {committing ? 'Committing...' : `Commit (${stagedChanges.length})`}
            </button>
          </div>
        </form>
      </div>

      {/* Right Column: Diff Viewer */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {!selectedFile || !activeChange ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
            <Check className="w-8 h-8 text-emerald-400 mb-3" />
            <h3 className="text-sm font-semibold text-[var(--fc-text)] mb-1">
              {status.changes.length === 0 ? 'Working tree clean' : 'Select a changed file'}
            </h3>
            <p className="text-xs text-[var(--fc-muted)] max-w-sm">
              {status.changes.length === 0
                ? 'All tracked files match the current HEAD commit.'
                : 'Choose a modified or staged file from the list to inspect its unified diff.'}
            </p>
          </div>
        ) : (
          <>
            <div className="px-4 py-2.5 border-b border-[var(--fc-border)] bg-[var(--fc-surface)] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="text-xs font-mono text-[var(--fc-text)] truncate">
                  {activeChange.path}
                </span>
                {activeChange.staged && (activeChange.unstaged || activeChange.untracked) && (
                  <div className="inline-flex rounded border border-[var(--fc-border)] bg-[var(--fc-canvas)] p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setViewStagedDiff(false)}
                      className={`px-2 py-0.5 rounded ${
                        !viewStagedDiff
                          ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                          : 'text-[var(--fc-muted)]'
                      }`}
                    >
                      Working
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewStagedDiff(true)}
                      className={`px-2 py-0.5 rounded ${
                        viewStagedDiff
                          ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                          : 'text-[var(--fc-muted)]'
                      }`}
                    >
                      Staged
                    </button>
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => onOpenFile(activeChange.path)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
                >
                  <FileCode2 className="w-3 h-3" />
                  Open
                </button>
                {viewStagedDiff ? (
                  <button
                    type="button"
                    onClick={() => handleUnstage([activeChange.path])}
                    className="px-2.5 py-1 text-xs rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
                  >
                    Unstage
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleStage([activeChange.path])}
                    className="px-2.5 py-1 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)]"
                  >
                    Stage
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed">
              {loadingDiff ? (
                <p className="text-[var(--fc-muted)]">Loading diff...</p>
              ) : !diffText.trim() ? (
                <p className="text-[var(--fc-muted)]">
                  {activeChange.untracked
                    ? 'New untracked file — stage it or open it in the editor to inspect contents.'
                    : 'No textual diff lines to display.'}
                </p>
              ) : (
                <div className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-x-auto">
                  {diffText.split(/\r?\n/).map((line, idx) => {
                    let rowClass = 'text-[var(--fc-text)]';
                    if (line.startsWith('+') && !line.startsWith('+++')) {
                      rowClass = 'bg-emerald-500/12 text-emerald-300';
                    } else if (line.startsWith('-') && !line.startsWith('---')) {
                      rowClass = 'bg-red-500/12 text-red-300';
                    } else if (line.startsWith('@@')) {
                      rowClass = 'bg-[var(--fc-elevated)] text-[var(--fc-accent)]';
                    } else if (
                      line.startsWith('diff ') ||
                      line.startsWith('index ') ||
                      line.startsWith('+++') ||
                      line.startsWith('---')
                    ) {
                      rowClass = 'text-[var(--fc-muted)]';
                    }
                    return (
                      <div key={idx} className={`px-3 py-0.5 whitespace-pre ${rowClass}`}>
                        {line || ' '}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
