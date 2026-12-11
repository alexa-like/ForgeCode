import { useCallback, useEffect, useRef, useState } from 'react';
import { Palette } from 'lucide-react';
import { apiFetch, initApiBridge } from './lib/api';
import { AgentPanel } from './components/AgentPanel';
import { CodeEditorPane } from './components/CodeEditorPane';
import { DiffReviewerPane } from './components/DiffReviewerPane';
import { FileSidebar } from './components/FileSidebar';
import { LivePreviewPane } from './components/LivePreviewPane';
import { TerminalPane } from './components/TerminalPane';
import { ThemeCustomizerDrawer } from './components/ThemeCustomizerDrawer';
import { VectorIndexPane } from './components/VectorIndexPane';
import { applyThemeToRoot, BUILTIN_THEME_PRESETS } from './themes/presets';
import type {
  AgentMessage,
  DiffProposal,
  FileNode,
  OllamaStatus,
  OpenTab,
  TerminalCommandProposal,
  TerminalEntry,
  ThemePreset,
  ThemeTokens,
  VectorChunkHit,
  VectorIndexStats,
  WorkspaceInfo,
} from './types/ide';

type CenterView = 'editor' | 'diffs' | 'terminal' | 'preview' | 'vector';

const STORAGE_THEME_KEY = 'forgecode-active-theme';
const STORAGE_CUSTOM_THEMES_KEY = 'forgecode-custom-themes';

function loadSavedTheme(): ThemePreset {
  try {
    const raw = localStorage.getItem(STORAGE_THEME_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ThemePreset;
      if (parsed.tokens?.canvas && parsed.tokens?.accent) {
        return parsed;
      }
    }
  } catch {
    // Use default preset
  }
  return BUILTIN_THEME_PRESETS[0];
}

function loadCustomThemes(): ThemePreset[] {
  try {
    const raw = localStorage.getItem(STORAGE_CUSTOM_THEMES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ThemePreset[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // Ignore parse error
  }
  return [];
}

function detectLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  return ext || 'text';
}

export default function App() {
  const [centerView, setCenterView] = useState<CenterView>('editor');
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo>({
    rootPath: '',
    name: 'workspace-sample',
    isSampleWorkspace: true,
    fileCount: 0,
    hasHtmlPreview: false,
    previewEntry: null,
  });
  const [sampleRootPath, setSampleRootPath] = useState<string>('');
  const [fileTree, setFileTree] = useState<FileNode[]>([]);
  const [openTabs, setOpenTabs] = useState<OpenTab[]>([]);
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const [highlightLine, setHighlightLine] = useState<number | null>(null);

  const [diffProposals, setDiffProposals] = useState<DiffProposal[]>([]);
  const [previewRevision, setPreviewRevision] = useState<number>(1);

  const [ollamaUrl, setOllamaUrl] = useState<string>('http://127.0.0.1:11434');
  const [selectedModel, setSelectedModel] = useState<string>('qwen3-coder');
  const [embeddingModel, setEmbeddingModel] = useState<string>('nomic-embed-text');
  const [ollamaStatus, setOllamaStatus] = useState<OllamaStatus>({
    connected: false,
    baseUrl: 'http://127.0.0.1:11434',
    models: [],
    embeddingModels: ['nomic-embed-text'],
    recommendedContextLength: 64000,
  });

  const [vectorStats, setVectorStats] = useState<VectorIndexStats>({
    indexed: false,
    fileCount: 0,
    chunkCount: 0,
    embeddingModel: 'nomic-embed-text',
    embeddingMode: 'local-lexical',
    lastIndexedAt: null,
    dbPath: '.forgecode/lancedb',
  });
  const [isIndexing, setIsIndexing] = useState<boolean>(false);

  const [useVectorRag, setUseVectorRag] = useState<boolean>(true);
  const [autoApplyEdits, setAutoApplyEdits] = useState<boolean>(false);
  const [autoRunTerminal, setAutoRunTerminal] = useState<boolean>(false);
  const [terminalProposals, setTerminalProposals] = useState<TerminalCommandProposal[]>([]);
  const [terminalHistory, setTerminalHistory] = useState<TerminalEntry[]>([]);
  const [isRunningCommand, setIsRunningCommand] = useState<boolean>(false);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  const streamAbortRef = useRef<AbortController | null>(null);

  const [activeTheme, setActiveTheme] = useState<ThemePreset>(loadSavedTheme);
  const [customThemes, setCustomThemes] = useState<ThemePreset[]>(loadCustomThemes);
  const [themeDrawerOpen, setThemeDrawerOpen] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((curr) => (curr === msg ? null : curr));
    }, 3200);
  }, []);

  useEffect(() => {
    applyThemeToRoot(activeTheme);
    try {
      localStorage.setItem(STORAGE_THEME_KEY, JSON.stringify(activeTheme));
    } catch {
      // Ignore storage quota issues
    }
  }, [activeTheme]);

  const openFile = useCallback(async (relPath: string, targetLine?: number) => {
    setHighlightLine(targetLine ?? null);
    setCenterView('editor');

    const existing = openTabs.find((t) => t.path === relPath);
    if (existing) {
      setActiveTabPath(relPath);
      return;
    }

    try {
      const res = await apiFetch(`/api/workspace/file?path=${encodeURIComponent(relPath)}`);
      if (!res.ok) {
        const err = (await res.json()) as { error?: string };
        showToast(err.error || `Unable to open ${relPath}`);
        return;
      }
      const data = (await res.json()) as { path: string; content: string };
      const name = relPath.split('/').pop() || relPath;
      setOpenTabs((prev) => [
        ...prev,
        {
          path: relPath,
          name,
          content: data.content,
          savedContent: data.content,
          language: detectLanguage(relPath),
        },
      ]);
      setActiveTabPath(relPath);
    } catch {
      showToast(`Failed to read ${relPath}`);
    }
  }, [openTabs, showToast]);

  const refreshOllama = useCallback(async (urlToCheck = ollamaUrl) => {
    try {
      const res = await apiFetch(`/api/ollama/status?url=${encodeURIComponent(urlToCheck)}`);
      if (!res.ok) return;
      const status = (await res.json()) as OllamaStatus;
      setOllamaStatus(status);
      if (status.connected && status.models.length > 0) {
        setSelectedModel((curr) =>
          status.models.some((m) => m.name === curr) ? curr : status.models[0].name,
        );
      }
      if (status.embeddingModels.length > 0) {
        setEmbeddingModel((curr) =>
          status.embeddingModels.includes(curr) ? curr : status.embeddingModels[0],
        );
      }
    } catch {
      // Keep disconnected status
    }
  }, [ollamaUrl]);

  const refreshVectorStats = useCallback(async () => {
    try {
      const res = await apiFetch(
        `/api/vector/stats?embeddingModel=${encodeURIComponent(embeddingModel)}`,
      );
      if (res.ok) {
        const stats = (await res.json()) as VectorIndexStats;
        setVectorStats(stats);
      }
    } catch {
      // Ignore
    }
  }, [embeddingModel]);

  const loadWorkspace = useCallback(async () => {
    try {
      const res = await apiFetch('/api/workspace');
      if (!res.ok) return;
      const data = (await res.json()) as {
        info: WorkspaceInfo;
        tree: FileNode[];
        sampleRoot: string;
      };
      setWorkspaceInfo(data.info);
      setFileTree(data.tree);
      setSampleRootPath(data.sampleRoot);

      const firstFile =
        data.info.previewEntry ||
        data.tree.find((n) => n.type === 'file')?.path ||
        null;
      if (firstFile && openTabs.length === 0) {
        await openFile(firstFile);
      }
    } catch {
      showToast('Failed to load workspace metadata.');
    }
  }, [openFile, openTabs.length, showToast]);

  useEffect(() => {
    initApiBridge().then(() => {
      loadWorkspace();
      refreshOllama();
      refreshVectorStats();
    });
  }, []);

  const handleOpenWorkspacePath = async (rootPath: string) => {
    try {
      const res = await apiFetch('/api/workspace/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rootPath }),
      });
      const data = (await res.json()) as {
        info?: WorkspaceInfo;
        tree?: FileNode[];
        error?: string;
      };
      if (!res.ok || !data.info || !data.tree) {
        showToast(data.error || 'Could not open workspace folder.');
        return;
      }
      setWorkspaceInfo(data.info);
      setFileTree(data.tree);
      setOpenTabs([]);
      setActiveTabPath(null);
      setDiffProposals([]);
      setTerminalProposals([]);
      setPreviewRevision((r) => r + 1);
      await refreshVectorStats();
      showToast(`Opened workspace: ${data.info.name}`);
    } catch {
      showToast('Error opening workspace path.');
    }
  };

  const handleSaveFile = async (relPath: string) => {
    const tab = openTabs.find((t) => t.path === relPath);
    if (!tab) return;
    try {
      const res = await apiFetch('/api/workspace/file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: relPath, content: tab.content }),
      });
      const data = (await res.json()) as { tree?: FileNode[]; error?: string };
      if (!res.ok) {
        showToast(data.error || 'Failed to save file.');
        return;
      }
      if (data.tree) setFileTree(data.tree);
      setOpenTabs((prev) =>
        prev.map((t) => (t.path === relPath ? { ...t, savedContent: t.content } : t)),
      );
      setPreviewRevision((r) => r + 1);
      showToast(`Saved ${relPath}`);
    } catch {
      showToast(`Error saving ${relPath}`);
    }
  };

  const handleCreateFile = async (relPath: string) => {
    try {
      const res = await apiFetch('/api/workspace/file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: relPath, content: '' }),
      });
      const data = (await res.json()) as { tree?: FileNode[]; error?: string };
      if (!res.ok) {
        showToast(data.error || 'Failed to create file.');
        return;
      }
      if (data.tree) setFileTree(data.tree);
      await openFile(relPath);
      showToast(`Created ${relPath}`);
    } catch {
      showToast('Failed to create file.');
    }
  };

  const handleDeleteFile = async (relPath: string) => {
    try {
      const res = await apiFetch(`/api/workspace/file?path=${encodeURIComponent(relPath)}`, {
        method: 'DELETE',
      });
      const data = (await res.json()) as { tree?: FileNode[]; error?: string };
      if (!res.ok) {
        showToast(data.error || 'Failed to delete file.');
        return;
      }
      if (data.tree) setFileTree(data.tree);
      setOpenTabs((prev) => prev.filter((t) => t.path !== relPath));
      if (activeTabPath === relPath) {
        setActiveTabPath(null);
      }
      setPreviewRevision((r) => r + 1);
      showToast(`Deleted ${relPath}`);
    } catch {
      showToast('Failed to delete file.');
    }
  };

  const handleIndexWorkspace = async () => {
    setIsIndexing(true);
    try {
      const res = await apiFetch('/api/vector/index', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ollamaUrl, embeddingModel }),
      });
      const data = (await res.json()) as VectorIndexStats & { error?: string };
      if (!res.ok) {
        showToast(data.error || 'Vector indexing failed.');
        return;
      }
      setVectorStats(data);
      showToast(`Indexed ${data.chunkCount} chunks across ${data.fileCount} files in LanceDB.`);
    } catch {
      showToast('Vector indexing failed.');
    } finally {
      setIsIndexing(false);
    }
  };

  const handleSearchVectors = async (query: string): Promise<VectorChunkHit[]> => {
    try {
      const res = await apiFetch('/api/vector/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, ollamaUrl, embeddingModel, limit: 6 }),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        hits: VectorChunkHit[];
        stats: VectorIndexStats;
      };
      if (data.stats) setVectorStats(data.stats);
      return data.hits || [];
    } catch {
      return [];
    }
  };

  const handleApplyProposal = async (id: string) => {
    const proposal = diffProposals.find((p) => p.id === id);
    if (!proposal || proposal.status !== 'pending') return;

    try {
      const res = await apiFetch('/api/workspace/file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: proposal.filePath,
          content: proposal.proposedContent,
        }),
      });
      const data = (await res.json()) as { tree?: FileNode[]; error?: string };
      if (!res.ok) {
        showToast(data.error || 'Failed to apply diff.');
        return;
      }
      if (data.tree) setFileTree(data.tree);
      setDiffProposals((prev) =>
        prev.map((p) => (p.id === id ? { ...p, status: 'applied' } : p)),
      );
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.path === proposal.filePath
            ? {
                ...t,
                content: proposal.proposedContent,
                savedContent: proposal.proposedContent,
              }
            : t,
        ),
      );
      setPreviewRevision((r) => r + 1);
      showToast(`Applied edit to ${proposal.filePath}`);
    } catch {
      showToast('Failed to apply edit.');
    }
  };

  const handleRejectProposal = (id: string) => {
    setDiffProposals((prev) =>
      prev.map((p) => (p.id === id ? { ...p, status: 'rejected' } : p)),
    );
  };

  const handleRunTerminalCommand = async (command: string, proposalId?: string) => {
    if (!command.trim() || isRunningCommand) return;
    setIsRunningCommand(true);
    try {
      const res = await apiFetch('/api/terminal/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command }),
      });
      const data = (await res.json()) as {
        stdout?: string;
        stderr?: string;
        exitCode?: number | null;
        durationMs?: number;
        cwd?: string;
        error?: string;
      };
      if (!res.ok) {
        showToast(data.error || 'Terminal command failed.');
        return;
      }
      const entry: TerminalEntry = {
        id: `term-${Date.now()}`,
        command,
        cwd: data.cwd || workspaceInfo.rootPath,
        stdout: data.stdout || '',
        stderr: data.stderr || '',
        exitCode: data.exitCode ?? null,
        durationMs: data.durationMs || 0,
        timestamp: Date.now(),
      };
      setTerminalHistory((prev) => [entry, ...prev]);

      if (proposalId) {
        setTerminalProposals((prev) =>
          prev.map((p) =>
            p.id === proposalId
              ? {
                  ...p,
                  status: 'executed',
                  stdout: entry.stdout,
                  stderr: entry.stderr,
                  exitCode: entry.exitCode,
                }
              : p,
          ),
        );
      }

      setPreviewRevision((r) => r + 1);
      loadWorkspace();
    } catch {
      showToast('Failed to execute command in PC Terminal.');
    } finally {
      setIsRunningCommand(false);
    }
  };

  const handleRejectTerminalProposal = (id: string) => {
    setTerminalProposals((prev) =>
      prev.map((p) => (p.id === id ? { ...p, status: 'rejected' } : p)),
    );
  };

  const handleSendPrompt = async (prompt: string) => {
    const userMsgId = `u-${Date.now()}`;
    const assistantMsgId = `a-${Date.now()}`;

    setMessages((prev) => [
      ...prev,
      {
        id: userMsgId,
        role: 'user',
        content: prompt,
        timestamp: Date.now(),
      },
      {
        id: assistantMsgId,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        toolTraces: [],
        ragHits: [],
        proposedDiffIds: [],
        proposedTerminalIds: [],
      },
    ]);

    const abortController = new AbortController();
    streamAbortRef.current = abortController;
    setIsStreaming(true);

    try {
      const res = await apiFetch('/api/agent/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          ollamaUrl,
          model: selectedModel,
          embeddingModel,
          useVectorRag,
          autoApplyEdits,
          autoRunTerminal,
          activeFilePath: activeTabPath,
        }),
        signal: abortController.signal,
      });

      if (!res.body) {
        throw new Error('No response stream from local agent bridge.');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const chunks = buffer.split('\n\n');
        buffer = chunks.pop() || '';

        for (const chunk of chunks) {
          const line = chunk.trim();
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr) continue;

          try {
            const ev = JSON.parse(jsonStr) as {
              type: string;
              label?: string;
              delta?: string;
              message?: string;
              hits?: VectorChunkHit[];
              trace?: NonNullable<AgentMessage['toolTraces']>[number];
              proposal?: DiffProposal | TerminalCommandProposal;
            };

            if (ev.type === 'mode' && ev.label) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId ? { ...m, modeLabel: ev.label } : m,
                ),
              );
            } else if (ev.type === 'rag_hits' && ev.hits) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId ? { ...m, ragHits: ev.hits } : m,
                ),
              );
            } else if (ev.type === 'tool_trace' && ev.trace) {
              const incomingTrace = ev.trace;
              setMessages((prev) =>
                prev.map((m) => {
                  if (m.id !== assistantMsgId) return m;
                  const existing = m.toolTraces || [];
                  const idx = existing.findIndex((t) => t.id === incomingTrace.id);
                  const nextTraces =
                    idx >= 0
                      ? existing.map((t, i) => (i === idx ? incomingTrace : t))
                      : [...existing, incomingTrace];
                  return { ...m, toolTraces: nextTraces };
                }),
              );
            } else if (ev.type === 'text_delta' && ev.delta) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? { ...m, content: m.content + ev.delta }
                    : m,
                ),
              );
            } else if (ev.type === 'diff_proposal' && ev.proposal) {
              const proposal = ev.proposal as DiffProposal;
              setDiffProposals((prev) => [proposal, ...prev]);
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? {
                        ...m,
                        proposedDiffIds: [...(m.proposedDiffIds || []), proposal.id],
                      }
                    : m,
                ),
              );

              if (proposal.status === 'applied') {
                setOpenTabs((prev) =>
                  prev.map((t) =>
                    t.path === proposal.filePath
                      ? {
                          ...t,
                          content: proposal.proposedContent,
                          savedContent: proposal.proposedContent,
                        }
                      : t,
                  ),
                );
                setPreviewRevision((r) => r + 1);
                loadWorkspace();
              }
            } else if (ev.type === 'terminal_proposal' && ev.proposal) {
              const tProposal = ev.proposal as TerminalCommandProposal;
              setTerminalProposals((prev) => [tProposal, ...prev]);
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? {
                        ...m,
                        proposedTerminalIds: [
                          ...(m.proposedTerminalIds || []),
                          tProposal.id,
                        ],
                      }
                    : m,
                ),
              );
              if (tProposal.status === 'executed') {
                setTerminalHistory((prev) => [
                  {
                    id: `exec-${tProposal.id}`,
                    command: tProposal.command,
                    cwd: workspaceInfo.rootPath,
                    stdout: tProposal.stdout || '',
                    stderr: tProposal.stderr || '',
                    exitCode: tProposal.exitCode ?? null,
                    durationMs: 0,
                    timestamp: tProposal.createdAt,
                  },
                  ...prev,
                ]);
                setPreviewRevision((r) => r + 1);
                loadWorkspace();
              }
            } else if (ev.type === 'error' && ev.message) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? { ...m, content: `${m.content}\n\nError: ${ev.message}`.trim() }
                    : m,
                ),
              );
            }
          } catch {
            // Skip malformed event frames
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        const msg = err instanceof Error ? err.message : 'Agent request failed';
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantMsgId
              ? { ...m, content: m.content || `Agent error: ${msg}` }
              : m,
          ),
        );
      }
    } finally {
      setIsStreaming(false);
      streamAbortRef.current = null;
    }
  };

  const handleStopStream = () => {
    streamAbortRef.current?.abort();
    setIsStreaming(false);
  };

  const handleSaveCustomTheme = (name: string) => {
    const newTheme: ThemePreset = {
      ...activeTheme,
      id: `custom-${Date.now()}`,
      name,
    };
    const updated = [...customThemes, newTheme];
    setCustomThemes(updated);
    setActiveTheme(newTheme);
    try {
      localStorage.setItem(STORAGE_CUSTOM_THEMES_KEY, JSON.stringify(updated));
    } catch {
      // Ignore
    }
    showToast(`Saved theme "${name}"`);
  };

  const handleImportTheme = (imported: ThemePreset) => {
    const updated = [...customThemes, imported];
    setCustomThemes(updated);
    setActiveTheme(imported);
    try {
      localStorage.setItem(STORAGE_CUSTOM_THEMES_KEY, JSON.stringify(updated));
    } catch {
      // Ignore
    }
    showToast(`Imported theme "${imported.name}"`);
  };

  const pendingDiffCount = diffProposals.filter((p) => p.status === 'pending').length;
  const pendingTerminalCount = terminalProposals.filter((p) => p.status === 'pending').length;
  const allPresets = [...BUILTIN_THEME_PRESETS, ...customThemes];

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-[var(--fc-canvas)] text-[var(--fc-text)]">
      {/* Three-Zone Top Bar */}
      <header className="h-14 shrink-0 px-5 border-b border-[var(--fc-border)] bg-[var(--fc-surface)] flex items-center justify-between gap-8">
        <span className="font-display text-base font-bold tracking-tight text-[var(--fc-text)] whitespace-nowrap shrink-0">
          ForgeCode Local
        </span>

        <nav className="flex items-center gap-6 text-sm font-medium">
          {(
            [
              { id: 'editor', label: 'Code Editor' },
              {
                id: 'diffs',
                label: pendingDiffCount > 0 ? `Diff Review (${pendingDiffCount})` : 'Diff Review',
              },
              {
                id: 'terminal',
                label:
                  pendingTerminalCount > 0
                    ? `PC Terminal (${pendingTerminalCount})`
                    : 'PC Terminal',
              },
              { id: 'preview', label: 'Live Preview' },
              { id: 'vector', label: 'Vector Index' },
            ] as Array<{ id: CenterView; label: string }>
          ).map((item) => {
            const active = centerView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setCenterView(item.id)}
                className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                  active
                    ? 'border-[var(--fc-accent)] text-[var(--fc-text)]'
                    : 'border-transparent text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <button
          type="button"
          onClick={() => setThemeDrawerOpen(true)}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 transition-opacity whitespace-nowrap shrink-0"
        >
          <Palette className="w-3.5 h-3.5" />
          Theme Studio
        </button>
      </header>

      {/* Main Three-Pane Desktop IDE */}
      <div className="flex-1 flex min-h-0">
        <FileSidebar
          workspaceName={workspaceInfo.name}
          workspaceRoot={workspaceInfo.rootPath}
          isSampleWorkspace={workspaceInfo.isSampleWorkspace}
          tree={fileTree}
          activeFilePath={activeTabPath}
          vectorStats={vectorStats}
          isIndexing={isIndexing}
          onSelectFile={(p) => openFile(p)}
          onCreateFile={handleCreateFile}
          onDeleteFile={handleDeleteFile}
          onOpenWorkspacePath={handleOpenWorkspacePath}
          onResetSampleWorkspace={() => handleOpenWorkspacePath(sampleRootPath)}
          onIndexWorkspace={handleIndexWorkspace}
          onSearchVectors={handleSearchVectors}
          onOpenFileAtLine={(p, line) => openFile(p, line)}
        />

        <main className="flex-1 flex flex-col min-w-0 min-h-0">
          {centerView === 'editor' && (
            <CodeEditorPane
              tabs={openTabs}
              activeTabPath={activeTabPath}
              highlightLine={highlightLine}
              onSelectTab={(p) => {
                setActiveTabPath(p);
                setHighlightLine(null);
              }}
              onCloseTab={(p) => {
                setOpenTabs((prev) => {
                  const next = prev.filter((t) => t.path !== p);
                  if (activeTabPath === p) {
                    setActiveTabPath(next[next.length - 1]?.path ?? null);
                  }
                  return next;
                });
              }}
              onChangeContent={(p, nextContent) => {
                setOpenTabs((prev) =>
                  prev.map((t) => (t.path === p ? { ...t, content: nextContent } : t)),
                );
              }}
              onSaveFile={handleSaveFile}
            />
          )}

          {centerView === 'diffs' && (
            <DiffReviewerPane
              proposals={diffProposals}
              onApplyProposal={handleApplyProposal}
              onRejectProposal={handleRejectProposal}
            />
          )}

          {centerView === 'terminal' && (
            <TerminalPane
              workspaceRoot={workspaceInfo.rootPath}
              proposals={terminalProposals}
              entries={terminalHistory}
              isRunning={isRunningCommand}
              onRunCommand={handleRunTerminalCommand}
              onRejectProposal={handleRejectTerminalProposal}
              onClearHistory={() => setTerminalHistory([])}
            />
          )}

          {centerView === 'preview' && (
            <LivePreviewPane
              hasHtmlPreview={workspaceInfo.hasHtmlPreview}
              previewEntry={workspaceInfo.previewEntry}
              previewRevision={previewRevision}
              onRefresh={() => setPreviewRevision((r) => r + 1)}
            />
          )}

          {centerView === 'vector' && (
            <VectorIndexPane
              stats={vectorStats}
              isIndexing={isIndexing}
              onIndexWorkspace={handleIndexWorkspace}
              onSearchVectors={handleSearchVectors}
              onOpenFileAtLine={(p, line) => openFile(p, line)}
            />
          )}
        </main>

        <AgentPanel
          ollamaUrl={ollamaUrl}
          onChangeOllamaUrl={(url) => setOllamaUrl(url)}
          ollamaStatus={ollamaStatus}
          selectedModel={selectedModel}
          onChangeModel={(m) => setSelectedModel(m)}
          embeddingModel={embeddingModel}
          onChangeEmbeddingModel={(m) => setEmbeddingModel(m)}
          useVectorRag={useVectorRag}
          onToggleVectorRag={() => setUseVectorRag((v) => !v)}
          autoApplyEdits={autoApplyEdits}
          onToggleAutoApplyEdits={() => setAutoApplyEdits((v) => !v)}
          autoRunTerminal={autoRunTerminal}
          onToggleAutoRunTerminal={() => setAutoRunTerminal((v) => !v)}
          activeFilePath={activeTabPath}
          messages={messages}
          isStreaming={isStreaming}
          pendingDiffCount={pendingDiffCount}
          pendingTerminalCount={pendingTerminalCount}
          onRefreshOllama={() => refreshOllama(ollamaUrl)}
          onSendPrompt={handleSendPrompt}
          onStopStream={handleStopStream}
          onOpenDiffView={() => setCenterView('diffs')}
          onOpenTerminalView={() => setCenterView('terminal')}
        />
      </div>

      {/* Live Theme Customizer Drawer */}
      <ThemeCustomizerDrawer
        open={themeDrawerOpen}
        activeTheme={activeTheme}
        presets={allPresets}
        onClose={() => setThemeDrawerOpen(false)}
        onSelectPreset={(preset) => setActiveTheme(preset)}
        onUpdateToken={(key: keyof ThemeTokens, value: string) =>
          setActiveTheme((prev) => ({
            ...prev,
            id: prev.id.startsWith('custom-') ? prev.id : 'custom-live',
            tokens: { ...prev.tokens, [key]: value },
          }))
        }
        onUpdateFontSize={(size) =>
          setActiveTheme((prev) => ({ ...prev, editorFontSize: size }))
        }
        onToggleDarkMode={(isDark) =>
          setActiveTheme((prev) => ({ ...prev, isDark }))
        }
        onSaveCustomTheme={handleSaveCustomTheme}
        onImportTheme={handleImportTheme}
        onResetDefault={() => setActiveTheme(BUILTIN_THEME_PRESETS[0])}
      />

      {/* Non-blocking Toast Confirmation */}
      {toastMessage && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-elevated)] text-xs font-medium text-[var(--fc-text)] shadow-lg"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}
