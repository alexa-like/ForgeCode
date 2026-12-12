import { useMemo, useState } from 'react';
import {
  Check,
  Download,
  FolderOpen,
  MessageSquarePlus,
  PanelLeftClose,
  Pencil,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import { isTauriDesktop, pickNativeWorkspaceFolder } from '../lib/api';
import { getDirectInstallerHref, getSafeReleasePageUrl } from '../lib/updates';
import type { AppUpdateInfo, ChatSessionSummary } from '../types/ide';

interface RecentChatsSidebarProps {
  sessions: ChatSessionSummary[];
  activeSessionId: string;
  workspaceName: string;
  workspaceRoot: string;
  hasWorkspace: boolean;
  fileCount: number;
  updateInfo: AppUpdateInfo | null;
  appVersion: string;
  isCheckingUpdates?: boolean;
  onCheckUpdates?: () => void;
  onNewChat: () => void;
  onSelectSession: (id: string) => void;
  onRenameSession: (id: string, nextTitle: string) => void;
  onDeleteSession: (id: string) => void;
  onOpenWorkspacePath: (rootPath: string) => void;
  onOpenSettings: (tab?: 'models' | 'autonomy' | 'workspace' | 'appearance') => void;
  onCollapseSidebar: () => void;
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return '1d';
  return `${diffDay}d`;
}

function getDateBucket(ts: number): 'Today' | 'Yesterday' | 'Previous' {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;
  if (ts >= startOfToday) return 'Today';
  if (ts >= startOfYesterday) return 'Yesterday';
  return 'Previous';
}

export function RecentChatsSidebar({
  sessions,
  activeSessionId,
  workspaceName,
  workspaceRoot,
  hasWorkspace,
  fileCount,
  updateInfo,
  appVersion,
  isCheckingUpdates = false,
  onCheckUpdates,
  onNewChat,
  onSelectSession,
  onRenameSession,
  onDeleteSession,
  onOpenWorkspacePath,
  onOpenSettings,
  onCollapseSidebar,
}: RecentChatsSidebarProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [showFolderPrompt, setShowFolderPrompt] = useState(false);
  const [folderDraft, setFolderDraft] = useState(workspaceRoot);

  const groupedSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? sessions.filter((s) => s.title.toLowerCase().includes(q))
      : sessions;

    const groups: Record<'Today' | 'Yesterday' | 'Previous', ChatSessionSummary[]> = {
      Today: [],
      Yesterday: [],
      Previous: [],
    };
    for (const item of filtered) {
      groups[getDateBucket(item.updatedAt)].push(item);
    }
    return groups;
  }, [sessions, searchQuery]);

  const handleTriggerFolder = async () => {
    if (isTauriDesktop()) {
      const chosen = await pickNativeWorkspaceFolder();
      if (chosen) {
        onOpenWorkspacePath(chosen);
        return;
      }
    }
    setFolderDraft(workspaceRoot);
    setShowFolderPrompt((v) => !v);
  };

  const handleFolderSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!folderDraft.trim()) return;
    onOpenWorkspacePath(folderDraft.trim());
    setShowFolderPrompt(false);
  };

  const startRename = (s: ChatSessionSummary) => {
    setEditingId(s.id);
    setEditDraft(s.title);
  };

  const commitRename = (id: string) => {
    if (editDraft.trim()) {
      onRenameSession(id, editDraft.trim());
    }
    setEditingId(null);
  };

  const hasAnySessions =
    groupedSessions.Today.length > 0 ||
    groupedSessions.Yesterday.length > 0 ||
    groupedSessions.Previous.length > 0;

  return (
    <aside className="w-[264px] shrink-0 border-r border-[var(--fc-border)] bg-[var(--fc-surface)] flex flex-col min-h-0 select-none">
      {/* Top Actions: New Thread + Collapse */}
      <div className="p-3 space-y-2.5 border-b border-[var(--fc-border)]">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onNewChat}
            className="flex-1 inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 transition-opacity whitespace-nowrap"
          >
            <MessageSquarePlus className="w-3.5 h-3.5" />
            <span>New Thread</span>
          </button>
          <button
            type="button"
            onClick={onCollapseSidebar}
            title="Collapse sidebar"
            aria-label="Collapse sidebar"
            className="p-2 rounded-lg border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors shrink-0"
          >
            <PanelLeftClose className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--fc-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter recent chats..."
            className="w-full pl-8 pr-7 py-1.5 text-xs rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] placeholder:text-[var(--fc-muted)] focus:outline-none focus:border-[var(--fc-muted)]"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear filter"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Recent Chats List */}
      <div className="flex-1 overflow-y-auto px-2 py-3 space-y-4">
        {!hasAnySessions ? (
          <div className="px-3 py-8 text-center space-y-1.5">
            <p className="text-xs font-medium text-[var(--fc-text)]">
              {searchQuery ? 'No matching threads' : 'No recent chats yet'}
            </p>
            <p className="text-[11px] text-[var(--fc-muted)] leading-relaxed">
              {searchQuery
                ? 'Try a different keyword or start a new thread.'
                : 'Send a prompt to start your first autonomous engineering thread.'}
            </p>
          </div>
        ) : (
          (['Today', 'Yesterday', 'Previous'] as const).map((bucket) => {
            const list = groupedSessions[bucket];
            if (list.length === 0) return null;
            return (
              <div key={bucket} className="space-y-0.5">
                <div className="px-2.5 pb-1 text-[11px] font-medium text-[var(--fc-muted)]">
                  {bucket}
                </div>
                {list.map((session) => {
                  const isActive = session.id === activeSessionId;
                  const isEditing = editingId === session.id;
                  return (
                    <div
                      key={session.id}
                      className={`group flex items-center gap-1.5 px-2.5 py-2 rounded-lg transition-colors ${
                        isActive
                          ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                          : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]/60'
                      }`}
                    >
                      {isEditing ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            commitRename(session.id);
                          }}
                          className="flex-1 flex items-center gap-1 min-w-0"
                        >
                          <input
                            type="text"
                            autoFocus
                            value={editDraft}
                            onChange={(e) => setEditDraft(e.target.value)}
                            onBlur={() => commitRename(session.id)}
                            className="flex-1 min-w-0 px-1.5 py-0.5 text-xs rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none"
                          />
                          <button
                            type="submit"
                            aria-label="Save title"
                            className="p-0.5 text-[var(--fc-text)]"
                          >
                            <Check className="w-3 h-3" />
                          </button>
                        </form>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => onSelectSession(session.id)}
                            className="flex-1 min-w-0 text-left space-y-0.5"
                          >
                            <p className="text-xs font-medium truncate text-inherit">
                              {session.title}
                            </p>
                            <p className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)] truncate">
                              {[
                                typeof session.messageCount === 'number'
                                  ? `${session.messageCount} msg`
                                  : null,
                                formatRelativeTime(session.updatedAt),
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </p>
                          </button>

                          <div className="hidden group-hover:flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => startRename(session)}
                              title="Rename thread"
                              aria-label={`Rename ${session.title}`}
                              className="p-1 rounded text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-canvas)]"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onDeleteSession(session.id)}
                              title="Delete thread"
                              aria-label={`Delete ${session.title}`}
                              className="p-1 rounded text-[var(--fc-muted)] hover:text-red-400 hover:bg-[var(--fc-canvas)]"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })
        )}
      </div>

      {/* Bottom Zone: Workspace Switcher & Unified Settings */}
      <div className="p-3 border-t border-[var(--fc-border)] space-y-2.5 bg-[var(--fc-surface)]">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[11px] text-[var(--fc-muted)] truncate">
                {hasWorkspace ? `${fileCount} files indexed locally` : 'Workspace'}
              </p>
              <p className="text-xs font-medium text-[var(--fc-text)] truncate" title={workspaceRoot}>
                {workspaceName}
              </p>
            </div>
            <button
              type="button"
              onClick={handleTriggerFolder}
              title="Open or switch local project folder"
              className="px-2 py-1 text-[11px] font-medium rounded-md border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1"
            >
              <FolderOpen className="w-3 h-3" />
              <span>{hasWorkspace ? 'Switch' : 'Open'}</span>
            </button>
          </div>

          {showFolderPrompt && (
            <form onSubmit={handleFolderSubmit} className="space-y-1.5 pt-1">
              <input
                type="text"
                value={folderDraft}
                onChange={(e) => setFolderDraft(e.target.value)}
                placeholder="C:\\Projects\\my-app"
                className="w-full px-2.5 py-1.5 text-xs font-mono rounded-md bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-muted)]"
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="submit"
                  className="flex-1 py-1 px-2 text-xs font-medium rounded-md bg-[var(--fc-accent)] text-[var(--fc-accent-fg)]"
                >
                  Open Folder
                </button>
                <button
                  type="button"
                  onClick={() => setShowFolderPrompt(false)}
                  className="py-1 px-2 text-xs rounded-md border border-[var(--fc-border)] text-[var(--fc-muted)]"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 px-1 py-0.5 text-[11px] text-[var(--fc-muted)]">
          {(() => {
            const directHref = getDirectInstallerHref(updateInfo);
            const releasePageUrl = getSafeReleasePageUrl(updateInfo);
            return (
              <>
                <button
                  type="button"
                  onClick={() => (onCheckUpdates ? onCheckUpdates() : onOpenSettings('workspace'))}
                  disabled={isCheckingUpdates}
                  className="inline-flex items-center gap-1.5 hover:text-[var(--fc-text)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                  title="Check GitHub Releases for updates"
                >
                  <RefreshCw className={`w-3 h-3 ${isCheckingUpdates ? 'animate-spin' : ''}`} />
                  <span>{isCheckingUpdates ? 'Checking...' : 'Check Updates'}</span>
                </button>

                <a
                  href={directHref || releasePageUrl}
                  download={directHref ? updateInfo?.assetName || 'ForgeCode-Setup.exe' : undefined}
                  target={!directHref || updateInfo?.isDesktop ? '_blank' : undefined}
                  rel="noopener noreferrer"
                  className={`inline-flex items-center gap-1 font-medium transition-colors whitespace-nowrap shrink-0 ${
                    updateInfo?.updateAvailable
                      ? 'text-[var(--fc-text)] hover:underline'
                      : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                  }`}
                >
                  <Download className="w-3 h-3" />
                  <span>
                    {updateInfo?.updateAvailable && updateInfo.latestVersion
                      ? `Download v${updateInfo.latestVersion}`
                      : 'Download App'}
                  </span>
                </a>
              </>
            );
          })()}
        </div>

        <button
          type="button"
          onClick={() => onOpenSettings(updateInfo?.updateAvailable ? 'workspace' : 'models')}
          className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-canvas)] hover:bg-[var(--fc-elevated)] text-xs font-medium text-[var(--fc-text)] transition-colors"
        >
          <span className="inline-flex items-center gap-2 whitespace-nowrap">
            <Settings className="w-3.5 h-3.5 text-[var(--fc-muted)]" />
            <span>Settings</span>
          </span>
          <span className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)] truncate">
            {updateInfo?.updateAvailable
              ? `Update v${updateInfo.latestVersion}`
              : `v${updateInfo?.currentVersion || appVersion}`}
          </span>
        </button>
      </div>
    </aside>
  );
}
