import { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Database,
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  RefreshCw,
  Replace,
  Search,
  Trash2,
} from 'lucide-react';
import { isTauriDesktop, pickNativeWorkspaceFolder } from '../lib/api';
import type {
  AppUpdateInfo,
  FileNode,
  VectorChunkHit,
  VectorIndexStats,
  WorkspaceSearchHit,
} from '../types/ide';

interface FileSidebarProps {
  workspaceName: string;
  workspaceRoot: string;
  hasWorkspace: boolean;
  tree: FileNode[];
  activeFilePath: string | null;
  vectorStats: VectorIndexStats;
  isIndexing: boolean;
  onSelectFile: (path: string) => void;
  onCreateFile: (path: string) => void;
  onDeleteFile: (path: string) => void;
  onOpenWorkspacePath: (rootPath: string) => void;
  onIndexWorkspace: () => void;
  onSearchVectors: (query: string) => Promise<VectorChunkHit[]>;
  onSearchWorkspace: (
    query: string,
    opts: { caseSensitive: boolean; useRegex: boolean },
  ) => Promise<WorkspaceSearchHit[]>;
  onReplaceWorkspace: (
    query: string,
    replacement: string,
    opts: { caseSensitive: boolean; useRegex: boolean },
  ) => Promise<{ filesChanged: number; replacements: number }>;
  onOpenFileAtLine: (path: string, line: number) => void;
  appVersion: string;
  updateInfo: AppUpdateInfo | null;
  isCheckingUpdates: boolean;
  onCheckUpdates: () => void;
  onOpenUpdateModal: () => void;
}

export function FileSidebar({
  workspaceName,
  workspaceRoot,
  hasWorkspace,
  tree,
  activeFilePath,
  vectorStats,
  isIndexing,
  onSelectFile,
  onCreateFile,
  onDeleteFile,
  onOpenWorkspacePath,
  onIndexWorkspace,
  onSearchVectors,
  onSearchWorkspace,
  onReplaceWorkspace,
  onOpenFileAtLine,
  appVersion,
  updateInfo,
  isCheckingUpdates,
  onCheckUpdates,
  onOpenUpdateModal,
}: FileSidebarProps) {
  const [sidebarTab, setSidebarTab] = useState<'files' | 'search' | 'vector'>('files');
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [showFolderInput, setShowFolderInput] = useState(false);
  const [folderDraft, setFolderDraft] = useState(workspaceRoot);
  const [showNewFileInput, setShowNewFileInput] = useState(false);
  const [newFileDraft, setNewFileDraft] = useState('');

  // Project-wide search & replace state
  const [searchQuery, setSearchQuery] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [showReplaceBox, setShowReplaceBox] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [searchingText, setSearchingText] = useState(false);
  const [replacingText, setReplacingText] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchHits, setSearchHits] = useState<WorkspaceSearchHit[]>([]);
  const [replaceNotice, setReplaceNotice] = useState<string | null>(null);

  // Vector search state
  const [vectorQuery, setVectorQuery] = useState('');
  const [vectorHits, setVectorHits] = useState<VectorChunkHit[]>([]);
  const [searchingVec, setSearchingVec] = useState(false);

  const toggleDir = (dirPath: string) => {
    setExpandedDirs((prev) => ({
      ...prev,
      [dirPath]: !(prev[dirPath] ?? true),
    }));
  };

  const handleOpenFolderSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!folderDraft.trim()) return;
    onOpenWorkspacePath(folderDraft.trim());
    setShowFolderInput(false);
  };

  const handleCreateFileSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFileDraft.trim()) return;
    onCreateFile(newFileDraft.trim());
    setNewFileDraft('');
    setShowNewFileInput(false);
  };

  const handleTextSearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim() || !hasWorkspace) return;
    setSearchingText(true);
    setSearchError(null);
    setReplaceNotice(null);
    try {
      const hits = await onSearchWorkspace(searchQuery, { caseSensitive, useRegex });
      setSearchHits(hits);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Search failed');
      setSearchHits([]);
    } finally {
      setSearchingText(false);
    }
  };

  const handleReplaceAll = async () => {
    if (!searchQuery.trim() || !hasWorkspace) return;
    setReplacingText(true);
    setSearchError(null);
    setReplaceNotice(null);
    try {
      const result = await onReplaceWorkspace(searchQuery, replaceText, {
        caseSensitive,
        useRegex,
      });
      setReplaceNotice(
        `Replaced ${result.replacements} match${result.replacements === 1 ? '' : 'es'} across ${result.filesChanged} file${result.filesChanged === 1 ? '' : 's'}.`,
      );
      const refreshed = await onSearchWorkspace(searchQuery, { caseSensitive, useRegex });
      setSearchHits(refreshed);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Replace failed');
    } finally {
      setReplacingText(false);
    }
  };

  const handleVectorSearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vectorQuery.trim()) return;
    setSearchingVec(true);
    try {
      const hits = await onSearchVectors(vectorQuery.trim());
      setVectorHits(hits);
    } finally {
      setSearchingVec(false);
    }
  };

  const renderNodes = (nodes: FileNode[], depth = 0) => {
    return nodes.map((node) => {
      if (node.type === 'directory') {
        const isOpen = expandedDirs[node.path] ?? true;
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              style={{ paddingLeft: `${10 + depth * 12}px` }}
              className="w-full flex items-center gap-1.5 py-1.5 pr-2 text-left text-xs font-medium text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] rounded transition-colors"
            >
              {isOpen ? (
                <ChevronDown className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 shrink-0" />
              )}
              <Folder className="w-3.5 h-3.5 shrink-0 text-[var(--fc-accent)]" />
              <span className="truncate">{node.name}</span>
            </button>
            {isOpen && node.children && <div>{renderNodes(node.children, depth + 1)}</div>}
          </div>
        );
      }

      const isActive = activeFilePath === node.path;
      return (
        <div
          key={node.path}
          className={`group flex items-center justify-between rounded transition-colors ${
            isActive
              ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
              : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]/60'
          }`}
        >
          <button
            type="button"
            onClick={() => onSelectFile(node.path)}
            style={{ paddingLeft: `${22 + depth * 12}px` }}
            className="flex-1 min-w-0 flex items-center gap-1.5 py-1.5 pr-1 text-left text-xs"
          >
            <FileCode2
              className={`w-3.5 h-3.5 shrink-0 ${
                isActive ? 'text-[var(--fc-accent)]' : 'text-[var(--fc-muted)]'
              }`}
            />
            <span className="truncate font-mono">{node.name}</span>
          </button>
          <div className="flex items-center gap-1 pr-2 shrink-0">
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
  };

  const handleTriggerOpenFolder = async () => {
    if (isTauriDesktop()) {
      const chosen = await pickNativeWorkspaceFolder();
      if (chosen) {
        onOpenWorkspacePath(chosen);
        return;
      }
    }
    setFolderDraft(workspaceRoot);
    setShowFolderInput((v) => !v);
  };

  const matchedFileCount = new Set(searchHits.map((h) => h.filePath)).size;

  return (
    <aside className="w-64 shrink-0 border-r border-[var(--fc-border)] bg-[var(--fc-surface)] flex flex-col min-h-0">
      <div className="p-3 border-b border-[var(--fc-border)] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[11px] text-[var(--fc-muted)]">Project Folder</p>
            <p className="text-xs font-semibold text-[var(--fc-text)] truncate" title={workspaceRoot}>
              {workspaceName}
            </p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={handleTriggerOpenFolder}
              title="Open local project folder"
              className="p-1.5 rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors"
            >
              <FolderOpen className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={!hasWorkspace}
              onClick={() => setShowNewFileInput((v) => !v)}
              title="New file"
              className="p-1.5 rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] disabled:opacity-40 transition-colors"
            >
              <FilePlus2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {showFolderInput && (
          <form onSubmit={handleOpenFolderSubmit} className="space-y-1.5">
            <input
              type="text"
              value={folderDraft}
              onChange={(e) => setFolderDraft(e.target.value)}
              placeholder="/path/to/project or C:\Projects\my-app"
              className="w-full px-2.5 py-1.5 text-xs font-mono rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
            />
            <button
              type="submit"
              className="w-full py-1 px-2 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] whitespace-nowrap"
            >
              Open Path
            </button>
          </form>
        )}

        {showNewFileInput && (
          <form onSubmit={handleCreateFileSubmit} className="flex items-center gap-1.5">
            <input
              type="text"
              value={newFileDraft}
              onChange={(e) => setNewFileDraft(e.target.value)}
              placeholder="src/helper.ts"
              className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
            />
            <button
              type="submit"
              className="py-1.5 px-2.5 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] whitespace-nowrap shrink-0"
            >
              Add
            </button>
          </form>
        )}

        <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)]">
          <button
            type="button"
            onClick={() => setSidebarTab('files')}
            className={`py-1 px-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              sidebarTab === 'files'
                ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
            }`}
          >
            Files
          </button>
          <button
            type="button"
            onClick={() => setSidebarTab('search')}
            className={`py-1 px-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              sidebarTab === 'search'
                ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
            }`}
          >
            Search
          </button>
          <button
            type="button"
            onClick={() => setSidebarTab('vector')}
            className={`py-1 px-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
              sidebarTab === 'vector'
                ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
            }`}
          >
            RAG
          </button>
        </div>
      </div>

      {sidebarTab === 'files' && (
        <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
          {tree.length === 0 ? (
            <div className="p-4 text-center space-y-3">
              <p className="text-xs text-[var(--fc-muted)] leading-relaxed">
                {hasWorkspace
                  ? 'No files found in this folder.'
                  : 'No project folder is open. Select a local repository to browse files and run code edits.'}
              </p>
              {!hasWorkspace && (
                <button
                  type="button"
                  onClick={handleTriggerOpenFolder}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 transition-opacity whitespace-nowrap"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  Open Project Folder
                </button>
              )}
            </div>
          ) : (
            renderNodes(tree)
          )}
        </div>
      )}

      {sidebarTab === 'search' && (
        <div className="flex-1 overflow-y-auto p-3 space-y-3">
          <form onSubmit={handleTextSearchSubmit} className="space-y-1.5">
            <div className="flex items-center gap-1">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3.5 h-3.5 text-[var(--fc-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Find across files..."
                  disabled={!hasWorkspace}
                  className="w-full pl-8 pr-2 py-1.5 text-xs rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)] disabled:opacity-50"
                />
              </div>
              <button
                type="button"
                onClick={() => setCaseSensitive((v) => !v)}
                title="Match Case"
                className={`px-1.5 py-1.5 text-[11px] font-mono rounded border transition-colors ${
                  caseSensitive
                    ? 'border-[var(--fc-accent)] text-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                    : 'border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                Aa
              </button>
              <button
                type="button"
                onClick={() => setUseRegex((v) => !v)}
                title="Use Regular Expression"
                className={`px-1.5 py-1.5 text-[11px] font-mono rounded border transition-colors ${
                  useRegex
                    ? 'border-[var(--fc-accent)] text-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                    : 'border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                .*
              </button>
            </div>

            {showReplaceBox && (
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={replaceText}
                  onChange={(e) => setReplaceText(e.target.value)}
                  placeholder="Replace with..."
                  disabled={!hasWorkspace}
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-xs rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
                />
                <button
                  type="button"
                  onClick={handleReplaceAll}
                  disabled={!hasWorkspace || !searchQuery.trim() || replacingText}
                  className="px-2 py-1.5 text-[11px] font-medium rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:border-[var(--fc-accent)] disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  {replacingText ? '...' : 'Replace All'}
                </button>
              </div>
            )}

            <div className="flex items-center gap-1.5">
              <button
                type="submit"
                disabled={!hasWorkspace || !searchQuery.trim() || searchingText}
                className="flex-1 py-1.5 px-3 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-40 transition-opacity whitespace-nowrap"
              >
                {searchingText ? 'Searching...' : 'Find All'}
              </button>
              <button
                type="button"
                onClick={() => setShowReplaceBox((v) => !v)}
                title="Toggle Replace"
                className={`p-1.5 rounded border transition-colors ${
                  showReplaceBox
                    ? 'border-[var(--fc-accent)] text-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                    : 'border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                <Replace className="w-3.5 h-3.5" />
              </button>
            </div>
          </form>

          {searchError && (
            <p className="text-[11px] text-red-400 leading-relaxed">{searchError}</p>
          )}
          {replaceNotice && (
            <p className="text-[11px] text-emerald-400 leading-relaxed">{replaceNotice}</p>
          )}

          {searchHits.length > 0 && (
            <div className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)]">
              {searchHits.length} matches · {matchedFileCount} files
            </div>
          )}

          <div className="space-y-1.5">
            {searchHits.map((hit, idx) => (
              <button
                key={`${hit.filePath}:${hit.line}:${hit.column}:${idx}`}
                type="button"
                onClick={() => onOpenFileAtLine(hit.filePath, hit.line)}
                className="w-full text-left p-2 rounded border border-[var(--fc-border)] bg-[var(--fc-canvas)] hover:border-[var(--fc-accent)] transition-colors space-y-1"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                  <span className="text-[var(--fc-text)] truncate">{hit.filePath}</span>
                  <span className="text-[var(--fc-accent)] tabular-nums shrink-0">
                    L{hit.line}
                  </span>
                </div>
                <p className="text-[11px] font-mono text-[var(--fc-muted)] truncate">
                  {hit.lineText}
                </p>
              </button>
            ))}
          </div>
        </div>
      )}

      {sidebarTab === 'vector' && (
        <div className="flex-1 overflow-y-auto p-3 space-y-3">
          <div className="p-2.5 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-[var(--fc-text)] flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-[var(--fc-accent)]" />
                LanceDB Store
              </span>
              <span className="font-mono tabular-nums text-[var(--fc-muted)]">
                {vectorStats.chunkCount} chunks
              </span>
            </div>
            <p className="text-[11px] text-[var(--fc-muted)]">
              {vectorStats.indexed
                ? `${vectorStats.fileCount} files · ${
                    vectorStats.embeddingMode === 'ollama' ? vectorStats.embeddingModel : 'local lexical vectors'
                  }`
                : 'Not indexed yet for this workspace.'}
            </p>
            <button
              type="button"
              onClick={onIndexWorkspace}
              disabled={isIndexing}
              className="w-full py-1.5 px-3 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-50 transition-opacity whitespace-nowrap"
            >
              {isIndexing ? 'Indexing Workspace...' : 'Index Workspace'}
            </button>
          </div>

          <form onSubmit={handleVectorSearchSubmit} className="space-y-1.5">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[var(--fc-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={vectorQuery}
                onChange={(e) => setVectorQuery(e.target.value)}
                placeholder="Semantic code search..."
                className="w-full pl-8 pr-2.5 py-1.5 text-xs rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
              />
            </div>
            <button
              type="submit"
              disabled={searchingVec}
              className="w-full py-1.5 px-3 text-xs font-medium rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors whitespace-nowrap"
            >
              {searchingVec ? 'Searching...' : 'Search Codebase'}
            </button>
          </form>

          <div className="space-y-2">
            {vectorHits.map((hit) => (
              <button
                key={hit.id}
                type="button"
                onClick={() => onOpenFileAtLine(hit.filePath, hit.startLine)}
                className="w-full text-left p-2 rounded border border-[var(--fc-border)] bg-[var(--fc-canvas)] hover:border-[var(--fc-accent)] transition-colors space-y-1"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                  <span className="text-[var(--fc-text)] truncate">{hit.filePath}</span>
                  <span className="text-[var(--fc-accent)] tabular-nums shrink-0">
                    L{hit.startLine}-{hit.endLine}
                  </span>
                </div>
                <pre className="text-[11px] font-mono text-[var(--fc-muted)] line-clamp-3 whitespace-pre-wrap break-all">
                  {hit.content}
                </pre>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="px-3 py-2 border-t border-[var(--fc-border)] flex items-center justify-between gap-2 text-[11px] text-[var(--fc-muted)]">
        <span className="font-mono tabular-nums whitespace-nowrap shrink-0">
          v{updateInfo?.currentVersion || appVersion}
        </span>
        {updateInfo?.updateAvailable ? (
          <button
            type="button"
            onClick={onOpenUpdateModal}
            className="font-medium text-[var(--fc-accent)] hover:underline whitespace-nowrap shrink-0"
          >
            Update v{updateInfo.latestVersion} Ready
          </button>
        ) : (
          <button
            type="button"
            onClick={onCheckUpdates}
            disabled={isCheckingUpdates}
            className="inline-flex items-center gap-1 text-[var(--fc-muted)] hover:text-[var(--fc-text)] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3 h-3 ${isCheckingUpdates ? 'animate-spin' : ''}`} />
            {isCheckingUpdates ? 'Checking...' : 'Check Updates'}
          </button>
        )}
      </div>
    </aside>
  );
}
