import { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  Trash2,
  X,
} from 'lucide-react';
import { isTauriDesktop, pickNativeWorkspaceFolder } from '../lib/api';
import { CodeEditorPane } from './CodeEditorPane';
import { DiffReviewerPane } from './DiffReviewerPane';
import { GitPane } from './GitPane';
import { LivePreviewPane } from './LivePreviewPane';
import { TerminalPane } from './TerminalPane';
import { VectorIndexPane } from './VectorIndexPane';
import type {
  DiffProposal,
  FileNode,
  OpenTab,
  TerminalCommandProposal,
  TerminalEntry,
  VectorChunkHit,
  VectorIndexStats,
  WorkspaceInfo,
} from '../types/ide';

export type WorkbenchTab =
  | 'files'
  | 'editor'
  | 'diffs'
  | 'preview'
  | 'terminal'
  | 'git'
  | 'vector';

interface WorkbenchDrawerProps {
  open: boolean;
  activeTab: WorkbenchTab;
  onChangeTab: (tab: WorkbenchTab) => void;
  onClose: () => void;

  // Workspace & Files
  workspaceInfo: WorkspaceInfo;
  fileTree: FileNode[];
  onOpenWorkspacePath: (path: string) => void;
  onSelectFile: (path: string) => void;
  onCreateFile: (path: string) => void;
  onDeleteFile: (path: string) => void;

  // Editor
  openTabs: OpenTab[];
  activeTabPath: string | null;
  highlightLine: number | null;
  onSelectEditorTab: (path: string) => void;
  onCloseEditorTab: (path: string) => void;
  onChangeEditorContent: (path: string, content: string) => void;
  onSaveFile: (path: string) => void;

  // Diffs
  diffProposals: DiffProposal[];
  pendingDiffCount: number;
  onApplyProposal: (id: string) => void;
  onRejectProposal: (id: string) => void;

  // Terminal
  terminalProposals: TerminalCommandProposal[];
  terminalHistory: TerminalEntry[];
  pendingTerminalCount: number;
  isRunningCommand: boolean;
  onRunCommand: (cmd: string, proposalId?: string) => Promise<void> | void;
  onRejectTerminalProposal: (id: string) => void;
  onClearTerminalHistory: () => void;

  // Live Preview
  previewRevision: number;
  onRefreshPreview: () => void;

  // Git
  ollamaUrl: string;
  selectedModel: string;
  onWorkspaceFilesChanged: () => void;

  // Vector Index
  vectorStats: VectorIndexStats;
  isIndexing: boolean;
  onIndexWorkspace: () => void;
  onSearchVectors: (query: string) => Promise<VectorChunkHit[]>;
  onOpenFileAtLine: (path: string, line: number) => void;
}

export function WorkbenchDrawer({
  open,
  activeTab,
  onChangeTab,
  onClose,
  workspaceInfo,
  fileTree,
  onOpenWorkspacePath,
  onSelectFile,
  onCreateFile,
  onDeleteFile,
  openTabs,
  activeTabPath,
  highlightLine,
  onSelectEditorTab,
  onCloseEditorTab,
  onChangeEditorContent,
  onSaveFile,
  diffProposals,
  pendingDiffCount,
  onApplyProposal,
  onRejectProposal,
  terminalProposals,
  terminalHistory,
  pendingTerminalCount,
  isRunningCommand,
  onRunCommand,
  onRejectTerminalProposal,
  onClearTerminalHistory,
  previewRevision,
  onRefreshPreview,
  ollamaUrl,
  selectedModel,
  onWorkspaceFilesChanged,
  vectorStats,
  isIndexing,
  onIndexWorkspace,
  onSearchVectors,
  onOpenFileAtLine,
}: WorkbenchDrawerProps) {
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [showFolderInput, setShowFolderInput] = useState(false);
  const [folderDraft, setFolderDraft] = useState(workspaceInfo.rootPath);
  const [showNewFileInput, setShowNewFileInput] = useState(false);
  const [newFileDraft, setNewFileDraft] = useState('');

  if (!open) return null;

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => ({
      ...prev,
      [dirPath]: !(prev[dirPath] ?? true),
    }));
  };

  const handleTriggerOpenFolder = async () => {
    if (isTauriDesktop()) {
      const chosen = await pickNativeWorkspaceFolder();
      if (chosen) {
        onOpenWorkspacePath(chosen);
        return;
      }
    }
    setFolderDraft(workspaceInfo.rootPath);
    setShowFolderInput((v) => !v);
  };

  const renderNodes = (nodes: FileNode[], depth = 0) =>
    nodes.map((node) => {
      if (node.type === 'directory') {
        const isOpen = expandedDirs[node.path] ?? true;
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              style={{ paddingLeft: `${12 + depth * 14}px` }}
              className="w-full flex items-center gap-2 py-1.5 pr-3 text-left text-xs font-medium text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] rounded-md transition-colors"
            >
              {isOpen ? (
                <ChevronDown className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 shrink-0" />
              )}
              <Folder className="w-3.5 h-3.5 shrink-0 text-[var(--fc-muted)]" />
              <span className="truncate">{node.name}</span>
            </button>
            {isOpen && node.children && <div>{renderNodes(node.children, depth + 1)}</div>}
          </div>
        );
      }

      const isActive = activeTabPath === node.path;
      return (
        <div
          key={node.path}
          className={`group flex items-center justify-between rounded-md transition-colors ${
            isActive
              ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
              : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]/60'
          }`}
        >
          <button
            type="button"
            onClick={() => onSelectFile(node.path)}
            style={{ paddingLeft: `${26 + depth * 14}px` }}
            className="flex-1 min-w-0 flex items-center gap-2 py-1.5 pr-2 text-left text-xs"
          >
            <FileCode2 className="w-3.5 h-3.5 shrink-0 text-[var(--fc-muted)]" />
            <span className="truncate font-mono">{node.name}</span>
          </button>
          <div className="flex items-center gap-1.5 pr-2.5 shrink-0">
            {typeof node.lines === 'number' && (
              <span className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)] group-hover:hidden">
                {node.lines}L
              </span>
            )}
            <button
              type="button"
              onClick={() => onDeleteFile(node.path)}
              title={`Delete ${node.name}`}
              aria-label={`Delete ${node.name}`}
              className="hidden group-hover:inline-flex p-0.5 text-[var(--fc-muted)] hover:text-red-400 transition-colors"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        </div>
      );
    });

  const tabs: Array<{ id: WorkbenchTab; label: string }> = [
    { id: 'files', label: 'Files' },
    { id: 'editor', label: 'Editor' },
    {
      id: 'diffs',
      label: pendingDiffCount > 0 ? `Diffs (${pendingDiffCount})` : 'Diffs',
    },
    { id: 'preview', label: 'Preview' },
    {
      id: 'terminal',
      label: pendingTerminalCount > 0 ? `Terminal (${pendingTerminalCount})` : 'Terminal',
    },
    { id: 'git', label: 'Git' },
    { id: 'vector', label: 'Vector' },
  ];

  return (
    <aside className="w-[52%] min-w-[440px] max-w-[760px] shrink-0 border-l border-[var(--fc-border)] bg-[var(--fc-surface)] flex flex-col min-h-0">
      {/* Drawer Header Bar */}
      <div className="px-4 py-2.5 border-b border-[var(--fc-border)] bg-[var(--fc-surface)] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onChangeTab(tab.id)}
                className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                    : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={onClose}
          title="Collapse Workbench Drawer"
          aria-label="Collapse Workbench Drawer"
          className="p-1.5 rounded-md border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Drawer Content */}
      <div className="flex-1 flex flex-col min-h-0">
        {activeTab === 'files' && (
          <div className="flex-1 flex flex-col min-h-0 bg-[var(--fc-canvas)]">
            <div className="px-4 py-3 border-b border-[var(--fc-border)] bg-[var(--fc-surface)] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[var(--fc-text)] truncate">
                    {workspaceInfo.name}
                  </p>
                  <p className="text-[11px] font-mono text-[var(--fc-muted)] truncate">
                    {workspaceInfo.rootPath || 'No local project mounted'}
                  </p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleTriggerOpenFolder}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] whitespace-nowrap"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    <span>Open Folder</span>
                  </button>
                  <button
                    type="button"
                    disabled={!workspaceInfo.hasWorkspace}
                    onClick={() => setShowNewFileInput((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] disabled:opacity-40 whitespace-nowrap"
                  >
                    <FilePlus2 className="w-3.5 h-3.5" />
                    <span>New File</span>
                  </button>
                </div>
              </div>

              {showFolderInput && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!folderDraft.trim()) return;
                    onOpenWorkspacePath(folderDraft.trim());
                    setShowFolderInput(false);
                  }}
                  className="flex items-center gap-2"
                >
                  <input
                    type="text"
                    value={folderDraft}
                    onChange={(e) => setFolderDraft(e.target.value)}
                    placeholder="C:\\Projects\\my-app"
                    className="flex-1 px-2.5 py-1.5 text-xs font-mono rounded-md bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1.5 text-xs font-semibold rounded-md bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] whitespace-nowrap"
                  >
                    Open
                  </button>
                </form>
              )}

              {showNewFileInput && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!newFileDraft.trim()) return;
                    onCreateFile(newFileDraft.trim());
                    setNewFileDraft('');
                    setShowNewFileInput(false);
                  }}
                  className="flex items-center gap-2"
                >
                  <input
                    type="text"
                    value={newFileDraft}
                    onChange={(e) => setNewFileDraft(e.target.value)}
                    placeholder="src/styles/main.css"
                    className="flex-1 px-2.5 py-1.5 text-xs font-mono rounded-md bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1.5 text-xs font-semibold rounded-md bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] whitespace-nowrap"
                  >
                    Create
                  </button>
                </form>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-0.5">
              {fileTree.length === 0 ? (
                <div className="py-12 px-4 text-center space-y-3">
                  <p className="text-xs text-[var(--fc-muted)]">
                    {workspaceInfo.hasWorkspace
                      ? 'This workspace directory is currently empty.'
                      : 'No project folder opened yet. Ask the agent to scaffold a project or open a local folder above.'}
                  </p>
                </div>
              ) : (
                renderNodes(fileTree)
              )}
            </div>
          </div>
        )}

        {activeTab === 'editor' && (
          <CodeEditorPane
            tabs={openTabs}
            activeTabPath={activeTabPath}
            highlightLine={highlightLine}
            onSelectTab={onSelectEditorTab}
            onCloseTab={onCloseEditorTab}
            onChangeContent={onChangeEditorContent}
            onSaveFile={onSaveFile}
          />
        )}

        {activeTab === 'diffs' && (
          <DiffReviewerPane
            proposals={diffProposals}
            onApplyProposal={onApplyProposal}
            onRejectProposal={onRejectProposal}
          />
        )}

        {activeTab === 'terminal' && (
          <TerminalPane
            workspaceRoot={workspaceInfo.rootPath}
            proposals={terminalProposals}
            entries={terminalHistory}
            isRunning={isRunningCommand}
            onRunCommand={onRunCommand}
            onRejectProposal={onRejectTerminalProposal}
            onClearHistory={onClearTerminalHistory}
          />
        )}

        {activeTab === 'preview' && (
          <LivePreviewPane
            hasHtmlPreview={workspaceInfo.hasHtmlPreview}
            previewEntry={workspaceInfo.previewEntry}
            previewRevision={previewRevision}
            onRefresh={onRefreshPreview}
          />
        )}

        {activeTab === 'git' && (
          <GitPane
            hasWorkspace={workspaceInfo.hasWorkspace}
            ollamaUrl={ollamaUrl}
            selectedModel={selectedModel}
            onWorkspaceFilesChanged={onWorkspaceFilesChanged}
            onOpenFile={(p) => onSelectFile(p)}
          />
        )}

        {activeTab === 'vector' && (
          <VectorIndexPane
            stats={vectorStats}
            isIndexing={isIndexing}
            onIndexWorkspace={onIndexWorkspace}
            onSearchVectors={onSearchVectors}
            onOpenFileAtLine={onOpenFileAtLine}
          />
        )}
      </div>
    </aside>
  );
}
