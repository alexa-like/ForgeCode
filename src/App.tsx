import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Download,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  X,
} from 'lucide-react';
import { apiFetch, initApiBridge } from './lib/api';
import {
  getDirectInstallerHref,
  getSafeReleasePageUrl,
  triggerDirectUpdateDownload,
} from './lib/updates';
import { AgentPanel } from './components/AgentPanel';
import { RecentChatsSidebar } from './components/RecentChatsSidebar';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';
import { WorkbenchDrawer, type WorkbenchTab } from './components/WorkbenchDrawer';
import { applyThemeToRoot, BUILTIN_THEME_PRESETS } from './themes/presets';
import type {
  AgentMessage,
  AppUpdateInfo,
  ChatSessionRecord,
  ChatSessionSummary,
  DiffProposal,
  FileNode,
  OllamaSamplingConfig,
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

const STORAGE_THEME_KEY = 'forgecode-active-theme';
const STORAGE_CUSTOM_THEMES_KEY = 'forgecode-custom-themes';
const STORAGE_AGENT_SETTINGS_KEY = 'forgecode-agent-settings';
const STORAGE_LAST_WORKSPACE_KEY = 'forgecode-last-workspace';
const STORAGE_LOCAL_SESSIONS_KEY = 'forgecode-local-sessions';

const DEFAULT_SAMPLING: OllamaSamplingConfig = {
  temperature: 0.2,
  topP: 0.9,
  repeatPenalty: 1.1,
};

interface SavedAgentSettings {
  ollamaUrl: string;
  selectedModel: string;
  embeddingModel: string;
  contextLength: number;
  sampling: OllamaSamplingConfig;
  autoApplyEdits: boolean;
  autoRunTerminal: boolean;
  useVectorRag: boolean;
}

function loadSavedAgentSettings(): SavedAgentSettings {
  const defaults: SavedAgentSettings = {
    ollamaUrl: 'http://127.0.0.1:11434',
    selectedModel: 'qwen3-coder',
    embeddingModel: 'nomic-embed-text',
    contextLength: 16384,
    sampling: DEFAULT_SAMPLING,
    autoApplyEdits: true,
    autoRunTerminal: true,
    useVectorRag: true,
  };
  try {
    const raw = localStorage.getItem(STORAGE_AGENT_SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<SavedAgentSettings>;
    return {
      ollamaUrl:
        typeof parsed.ollamaUrl === 'string' && parsed.ollamaUrl.trim()
          ? parsed.ollamaUrl
          : defaults.ollamaUrl,
      selectedModel:
        typeof parsed.selectedModel === 'string' && parsed.selectedModel.trim()
          ? parsed.selectedModel
          : defaults.selectedModel,
      embeddingModel:
        typeof parsed.embeddingModel === 'string' && parsed.embeddingModel.trim()
          ? parsed.embeddingModel
          : defaults.embeddingModel,
      contextLength:
        typeof parsed.contextLength === 'number' && Number.isFinite(parsed.contextLength)
          ? parsed.contextLength
          : defaults.contextLength,
      sampling: {
        temperature:
          typeof parsed.sampling?.temperature === 'number' &&
          Number.isFinite(parsed.sampling.temperature)
            ? parsed.sampling.temperature
            : DEFAULT_SAMPLING.temperature,
        topP:
          typeof parsed.sampling?.topP === 'number' && Number.isFinite(parsed.sampling.topP)
            ? parsed.sampling.topP
            : DEFAULT_SAMPLING.topP,
        repeatPenalty:
          typeof parsed.sampling?.repeatPenalty === 'number' &&
          Number.isFinite(parsed.sampling.repeatPenalty)
            ? parsed.sampling.repeatPenalty
            : DEFAULT_SAMPLING.repeatPenalty,
      },
      autoApplyEdits:
        typeof parsed.autoApplyEdits === 'boolean' ? parsed.autoApplyEdits : true,
      autoRunTerminal:
        typeof parsed.autoRunTerminal === 'boolean' ? parsed.autoRunTerminal : true,
      useVectorRag: typeof parsed.useVectorRag === 'boolean' ? parsed.useVectorRag : true,
    };
  } catch {
    return defaults;
  }
}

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
    // Ignore
  }
  return [];
}

function loadLocalSessions(): ChatSessionRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_LOCAL_SESSIONS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ChatSessionRecord[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // Ignore
  }
  return [];
}

function saveLocalSessions(records: ChatSessionRecord[]): void {
  try {
    const trimmed = [...records]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 30);
    localStorage.setItem(STORAGE_LOCAL_SESSIONS_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota errors
  }
}

function detectLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  return ext || 'text';
}

function deriveSessionTitle(msgs: AgentMessage[]): string {
  const firstUser = msgs.find((m) => m.role === 'user' && m.content.trim());
  if (!firstUser) return 'New thread';
  const line = firstUser.content.trim().split(/\r?\n/)[0] || '';
  return line.length > 48 ? `${line.slice(0, 48)}...` : line;
}

export default function App() {
  const [savedAgent] = useState<SavedAgentSettings>(loadSavedAgentSettings);

  // Shell layout state
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [drawerTab, setDrawerTab] = useState<WorkbenchTab>('editor');
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('models');

  // Session state
  const [activeSessionId, setActiveSessionId] = useState<string>(() => `sess-${Date.now()}`);
  const [activeSessionCreatedAt, setActiveSessionCreatedAt] = useState<number>(() => Date.now());
  const [activeSessionTitle, setActiveSessionTitle] = useState<string>('New thread');
  const [sessionSummaries, setSessionSummaries] = useState<ChatSessionSummary[]>(() =>
    loadLocalSessions().map((s) => ({
      id: s.id,
      title: s.title,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: s.messages.length,
    })),
  );

  // Workspace & files
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo>({
    rootPath: '',
    name: 'No Project Open',
    hasWorkspace: false,
    fileCount: 0,
    hasHtmlPreview: false,
    previewEntry: null,
  });
  const [fileTree, setFileTree] = useState<FileNode[]>([]);
  const [openTabs, setOpenTabs] = useState<OpenTab[]>([]);
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const [highlightLine, setHighlightLine] = useState<number | null>(null);
  const [diffProposals, setDiffProposals] = useState<DiffProposal[]>([]);
  const [previewRevision, setPreviewRevision] = useState<number>(1);

  // Ollama & Agent runtime
  const [ollamaUrl, setOllamaUrl] = useState<string>(savedAgent.ollamaUrl);
  const [selectedModel, setSelectedModel] = useState<string>(savedAgent.selectedModel);
  const [embeddingModel, setEmbeddingModel] = useState<string>(savedAgent.embeddingModel);
  const [ollamaStatus, setOllamaStatus] = useState<OllamaStatus>({
    connected: false,
    baseUrl: savedAgent.ollamaUrl,
    models: [],
    embeddingModels: ['nomic-embed-text'],
    recommendedContextLength: 64000,
  });

  const [vectorStats, setVectorStats] = useState<VectorIndexStats>({
    indexed: false,
    fileCount: 0,
    chunkCount: 0,
    embeddingModel: savedAgent.embeddingModel,
    embeddingMode: 'local-lexical',
    lastIndexedAt: null,
    dbPath: '.forgecode/lancedb',
  });
  const [isIndexing, setIsIndexing] = useState<boolean>(false);

  const [useVectorRag, setUseVectorRag] = useState<boolean>(savedAgent.useVectorRag);
  const [autoApplyEdits, setAutoApplyEdits] = useState<boolean>(savedAgent.autoApplyEdits);
  const [autoRunTerminal, setAutoRunTerminal] = useState<boolean>(savedAgent.autoRunTerminal);
  const [contextLength, setContextLength] = useState<number>(savedAgent.contextLength);
  const [sampling, setSampling] = useState<OllamaSamplingConfig>(savedAgent.sampling);
  const [isWarmingModel, setIsWarmingModel] = useState<boolean>(false);
  const [warmedModel, setWarmedModel] = useState<string | null>(null);
  const [terminalProposals, setTerminalProposals] = useState<TerminalCommandProposal[]>([]);
  const [terminalHistory, setTerminalHistory] = useState<TerminalEntry[]>([]);
  const [isRunningCommand, setIsRunningCommand] = useState<boolean>(false);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState<boolean>(false);

  const streamAbortRef = useRef<AbortController | null>(null);
  const pendingDeltaRef = useRef<string>('');
  const pendingMsgIdRef = useRef<string | null>(null);
  const rafFlushRef = useRef<number | null>(null);
  const streamMetaRef = useRef<{ startedAt: number; firstTokenAt: number | null; chars: number }>({
    startedAt: 0,
    firstTokenAt: null,
    chars: 0,
  });

  // App Updates & Appearance
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState<boolean>(false);
  const [isInstallingUpdate, setIsInstallingUpdate] = useState<boolean>(false);
  const [updatePromptDismissed, setUpdatePromptDismissed] = useState<boolean>(false);

  const [activeTheme, setActiveTheme] = useState<ThemePreset>(loadSavedTheme);
  const [customThemes, setCustomThemes] = useState<ThemePreset[]>(loadCustomThemes);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage((curr) => (curr === msg ? null : curr));
    }, 3200);
  }, []);

  const openWorkbenchTab = useCallback((tab: WorkbenchTab) => {
    setDrawerTab(tab);
    setDrawerOpen(true);
  }, []);

  const openSettings = useCallback((tab: SettingsTab = 'models') => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const flushPendingDeltas = useCallback(() => {
    if (rafFlushRef.current !== null) {
      cancelAnimationFrame(rafFlushRef.current);
      rafFlushRef.current = null;
    }
    const delta = pendingDeltaRef.current;
    const targetId = pendingMsgIdRef.current;
    if (!delta || !targetId) return;
    pendingDeltaRef.current = '';

    const meta = streamMetaRef.current;
    const now = performance.now();
    const ttftMs =
      meta.firstTokenAt !== null ? Math.round(meta.firstTokenAt - meta.startedAt) : undefined;
    const streamDurationMs = Math.max(1, Math.round(now - (meta.firstTokenAt ?? meta.startedAt)));
    const totalChars = meta.chars;

    setMessages((prev) =>
      prev.map((m) =>
        m.id === targetId
          ? {
              ...m,
              content: m.content + delta,
              ttftMs: m.ttftMs ?? ttftMs,
              streamChars: totalChars,
              streamDurationMs,
            }
          : m,
      ),
    );
  }, []);

  useEffect(() => {
    return () => {
      if (rafFlushRef.current !== null) {
        cancelAnimationFrame(rafFlushRef.current);
      }
    };
  }, []);

  useEffect(() => {
    applyThemeToRoot(activeTheme);
    try {
      localStorage.setItem(STORAGE_THEME_KEY, JSON.stringify(activeTheme));
    } catch {
      // Ignore
    }
  }, [activeTheme]);

  useEffect(() => {
    try {
      const payload: SavedAgentSettings = {
        ollamaUrl,
        selectedModel,
        embeddingModel,
        contextLength,
        sampling,
        autoApplyEdits,
        autoRunTerminal,
        useVectorRag,
      };
      localStorage.setItem(STORAGE_AGENT_SETTINGS_KEY, JSON.stringify(payload));
    } catch {
      // Ignore
    }
  }, [
    ollamaUrl,
    selectedModel,
    embeddingModel,
    contextLength,
    sampling,
    autoApplyEdits,
    autoRunTerminal,
    useVectorRag,
  ]);

  // Persist current chat session to localStorage + workspace backend when non-empty
  const persistSession = useCallback(
    async (
      id: string,
      title: string,
      createdAt: number,
      msgs: AgentMessage[],
      proposals: TerminalCommandProposal[],
      hasWs: boolean,
    ) => {
      if (msgs.length === 0) return;
      const effectiveTitle = title === 'New thread' ? deriveSessionTitle(msgs) : title;
      const record: ChatSessionRecord = {
        id,
        title: effectiveTitle,
        createdAt,
        updatedAt: Date.now(),
        messages: msgs,
        terminalProposals: proposals,
      };

      const existingLocal = loadLocalSessions().filter((s) => s.id !== id);
      const nextLocal = [record, ...existingLocal];
      saveLocalSessions(nextLocal);
      setSessionSummaries(
        nextLocal.map((s) => ({
          id: s.id,
          title: s.title,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          messageCount: s.messages.length,
        })),
      );

      if (hasWs) {
        try {
          const res = await apiFetch('/api/sessions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(record),
          });
          if (res.ok) {
            const data = (await res.json()) as { sessions?: ChatSessionSummary[] };
            if (Array.isArray(data.sessions) && data.sessions.length > 0) {
              setSessionSummaries(data.sessions);
            }
          }
        } catch {
          // Keep local copy
        }
      }
    },
    [],
  );

  // Sync active session whenever streaming finishes or messages update while idle
  useEffect(() => {
    if (!isStreaming && messages.length > 0) {
      const nextTitle =
        activeSessionTitle === 'New thread'
          ? deriveSessionTitle(messages)
          : activeSessionTitle;
      if (nextTitle !== activeSessionTitle) {
        setActiveSessionTitle(nextTitle);
      }
      void persistSession(
        activeSessionId,
        nextTitle,
        activeSessionCreatedAt,
        messages,
        terminalProposals,
        workspaceInfo.hasWorkspace,
      );
    }
  }, [
    isStreaming,
    messages,
    activeSessionId,
    activeSessionTitle,
    activeSessionCreatedAt,
    terminalProposals,
    workspaceInfo.hasWorkspace,
    persistSession,
  ]);

  const loadWorkspaceSessions = useCallback(async () => {
    try {
      const res = await apiFetch('/api/sessions');
      if (res.ok) {
        const data = (await res.json()) as { sessions?: ChatSessionSummary[] };
        if (Array.isArray(data.sessions) && data.sessions.length > 0) {
          setSessionSummaries(data.sessions);
        }
      }
    } catch {
      // Fallback to localStorage sessions
    }
  }, []);

  const handleNewChat = () => {
    if (isStreaming) {
      handleStopStream();
    }
    const nextId = `sess-${Date.now()}`;
    setActiveSessionId(nextId);
    setActiveSessionCreatedAt(Date.now());
    setActiveSessionTitle('New thread');
    setMessages([]);
    setDiffProposals([]);
    setTerminalProposals([]);
  };

  const handleSelectSession = async (sessionId: string) => {
    if (sessionId === activeSessionId) return;
    if (isStreaming) {
      handleStopStream();
    }
    let loaded: ChatSessionRecord | null = null;
    if (workspaceInfo.hasWorkspace) {
      try {
        const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`);
        if (res.ok) {
          const data = (await res.json()) as { session?: ChatSessionRecord };
          loaded = data.session || null;
        }
      } catch {
        // Fallback to local
      }
    }
    if (!loaded) {
      loaded = loadLocalSessions().find((s) => s.id === sessionId) || null;
    }
    if (!loaded) {
      showToast('Session record not found.');
      return;
    }
    setActiveSessionId(loaded.id);
    setActiveSessionCreatedAt(loaded.createdAt);
    setActiveSessionTitle(loaded.title);
    setMessages(loaded.messages || []);
    setTerminalProposals(loaded.terminalProposals || []);
    setDiffProposals([]);
  };

  const handleRenameSession = async (sessionId: string, nextTitle: string) => {
    const clean = nextTitle.trim();
    if (!clean) return;
    if (sessionId === activeSessionId) {
      setActiveSessionTitle(clean);
    }
    const localList = loadLocalSessions();
    const updatedLocal = localList.map((s) =>
      s.id === sessionId ? { ...s, title: clean, updatedAt: Date.now() } : s,
    );
    saveLocalSessions(updatedLocal);
    setSessionSummaries((prev) =>
      prev.map((s) => (s.id === sessionId ? { ...s, title: clean } : s)),
    );

    if (workspaceInfo.hasWorkspace) {
      try {
        const target = updatedLocal.find((s) => s.id === sessionId);
        if (target) {
          await apiFetch('/api/sessions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(target),
          });
        }
      } catch {
        // Keep local rename
      }
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    const updatedLocal = loadLocalSessions().filter((s) => s.id !== sessionId);
    saveLocalSessions(updatedLocal);
    setSessionSummaries((prev) => prev.filter((s) => s.id !== sessionId));

    if (workspaceInfo.hasWorkspace) {
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE',
        });
      } catch {
        // Ignore
      }
    }

    if (sessionId === activeSessionId) {
      handleNewChat();
    }
  };

  const openFile = useCallback(
    async (relPath: string, targetLine?: number) => {
      setHighlightLine(targetLine ?? null);
      openWorkbenchTab('editor');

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
    },
    [openTabs, showToast, openWorkbenchTab],
  );

  const warmupOllama = useCallback(
    async (
      urlToUse: string,
      modelToWarm: string,
      ctxLen: number,
      samplingConfig: OllamaSamplingConfig = sampling,
    ) => {
      if (!modelToWarm) return;
      setIsWarmingModel(true);
      try {
        const res = await apiFetch('/api/ollama/warmup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ollamaUrl: urlToUse,
            model: modelToWarm,
            contextLength: ctxLen,
            temperature: samplingConfig.temperature,
            topP: samplingConfig.topP,
            repeatPenalty: samplingConfig.repeatPenalty,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { ok?: boolean; model?: string };
          if (data.ok && data.model) {
            setWarmedModel(data.model);
          }
        }
      } catch {
        // Ignore warmup failures
      } finally {
        setIsWarmingModel(false);
      }
    },
    [sampling],
  );

  const refreshOllama = useCallback(
    async (urlToCheck = ollamaUrl) => {
      try {
        const res = await apiFetch(`/api/ollama/status?url=${encodeURIComponent(urlToCheck)}`);
        if (!res.ok) return;
        const status = (await res.json()) as OllamaStatus;
        setOllamaStatus(status);
        if (status.connected && status.models.length > 0) {
          const targetModel = status.models.some((m) => m.name === selectedModel)
            ? selectedModel
            : status.models[0].name;
          setSelectedModel(targetModel);
          warmupOllama(status.baseUrl || urlToCheck, targetModel, contextLength);
        }
        if (status.embeddingModels.length > 0) {
          setEmbeddingModel((curr) =>
            status.embeddingModels.includes(curr) ? curr : status.embeddingModels[0],
          );
        }
      } catch {
        // Keep disconnected status
      }
    },
    [ollamaUrl, selectedModel, contextLength, warmupOllama],
  );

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

  const loadWorkspace = useCallback(
    async (restoreSaved = false) => {
      try {
        const res = await apiFetch('/api/workspace');
        if (!res.ok) return;
        const data = (await res.json()) as {
          info: WorkspaceInfo;
          tree: FileNode[];
        };

        if (!data.info.hasWorkspace && restoreSaved) {
          try {
            const lastPath = localStorage.getItem(STORAGE_LAST_WORKSPACE_KEY);
            if (lastPath) {
              const reopenRes = await apiFetch('/api/workspace/open', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ rootPath: lastPath }),
              });
              if (reopenRes.ok) {
                const reopened = (await reopenRes.json()) as {
                  info: WorkspaceInfo;
                  tree: FileNode[];
                };
                setWorkspaceInfo(reopened.info);
                setFileTree(reopened.tree);
                void loadWorkspaceSessions();
                return;
              }
              localStorage.removeItem(STORAGE_LAST_WORKSPACE_KEY);
            }
          } catch {
            // Continue with empty state
          }
        }

        setWorkspaceInfo(data.info);
        setFileTree(data.tree);
        if (data.info.hasWorkspace) {
          void loadWorkspaceSessions();
        }
      } catch {
        showToast('Failed to load workspace metadata.');
      }
    },
    [showToast, loadWorkspaceSessions],
  );

  const checkForUpdates = useCallback(
    async (silent = false) => {
      setIsCheckingUpdates(true);
      try {
        const res = await apiFetch('/api/app/update-check');
        if (!res.ok) {
          if (!silent) showToast('Could not check GitHub Releases for updates.');
          return;
        }
        const data = (await res.json()) as AppUpdateInfo;
        setUpdateInfo(data);
        if (data.updateAvailable) {
          setUpdatePromptDismissed(false);
          if (!silent) openSettings('workspace');
        } else if (!silent) {
          showToast(
            data.error
              ? data.error
              : `ForgeCode Local v${data.currentVersion} is up to date.`,
          );
        }
      } catch {
        if (!silent) showToast('Unable to check GitHub Releases.');
      } finally {
        setIsCheckingUpdates(false);
      }
    },
    [showToast, openSettings],
  );

  const handleInstallAppUpdate = async () => {
    if (!updateInfo || isInstallingUpdate) return;
    if (!updateInfo.isDesktop) {
      if (triggerDirectUpdateDownload(updateInfo)) {
        showToast(
          `Downloading ${updateInfo.assetName || `ForgeCode v${updateInfo.latestVersion || ''}`.trim()}...`,
        );
      } else {
        openSettings('workspace');
      }
      return;
    }
    if (!updateInfo.downloadUrl) {
      openSettings('workspace');
      return;
    }
    setIsInstallingUpdate(true);
    try {
      const res = await apiFetch('/api/app/update-install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadUrl: updateInfo.downloadUrl }),
      });
      const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      if (!res.ok || !data.ok) {
        showToast(data.error || 'Failed to install update.');
        setIsInstallingUpdate(false);
        return;
      }
      showToast(data.message || 'Installing update and restarting...');
    } catch {
      showToast('Failed to download or launch update installer.');
      setIsInstallingUpdate(false);
    }
  };

  useEffect(() => {
    initApiBridge().then(() => {
      loadWorkspace(true);
      refreshOllama();
      refreshVectorStats();
      checkForUpdates(true);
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
      try {
        localStorage.setItem(STORAGE_LAST_WORKSPACE_KEY, data.info.rootPath);
      } catch {
        // Ignore
      }
      await refreshVectorStats();
      await loadWorkspaceSessions();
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

    pendingDeltaRef.current = '';
    pendingMsgIdRef.current = assistantMsgId;
    streamMetaRef.current = {
      startedAt: performance.now(),
      firstTokenAt: null,
      chars: 0,
    };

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
        streamStartedAt: Date.now(),
        toolTraces: [],
        ragHits: [],
        proposedDiffIds: [],
        proposedTerminalIds: [],
      },
    ]);

    const abortController = new AbortController();
    streamAbortRef.current = abortController;
    setIsStreaming(true);

    const historyPayload = messages
      .filter((m) => m.content && m.content.trim())
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content }));

    try {
      const res = await apiFetch('/api/agent/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          history: historyPayload,
          ollamaUrl,
          model: selectedModel,
          embeddingModel,
          contextLength,
          temperature: sampling.temperature,
          topP: sampling.topP,
          repeatPenalty: sampling.repeatPenalty,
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

        const chunks = buffer.split(/\r?\n\r?\n/);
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

            if (ev.type === 'text_delta' && ev.delta) {
              const meta = streamMetaRef.current;
              if (meta.firstTokenAt === null) {
                meta.firstTokenAt = performance.now();
              }
              meta.chars += ev.delta.length;
              pendingMsgIdRef.current = assistantMsgId;
              pendingDeltaRef.current += ev.delta;
              if (rafFlushRef.current === null) {
                rafFlushRef.current = requestAnimationFrame(() => {
                  rafFlushRef.current = null;
                  flushPendingDeltas();
                });
              }
              continue;
            }

            flushPendingDeltas();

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
            } else if (ev.type === 'workspace_updated') {
              const info = (ev as unknown as { info?: WorkspaceInfo }).info;
              const tree = (ev as unknown as { tree?: FileNode[] }).tree;
              if (info) {
                setWorkspaceInfo((prev) => {
                  if (!prev.hasWorkspace || prev.rootPath !== info.rootPath) {
                    showToast(`Workspace ready: ${info.name || 'Project'}`);
                  }
                  return info;
                });
                try {
                  localStorage.setItem(STORAGE_LAST_WORKSPACE_KEY, info.rootPath);
                } catch {
                  // ignore
                }
              }
              if (tree) setFileTree(tree);
              setPreviewRevision((r) => r + 1);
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
            // Skip malformed frames
          }
        }
      }
      flushPendingDeltas();
    } catch (err) {
      flushPendingDeltas();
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
      flushPendingDeltas();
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
      <header className="h-12 shrink-0 px-4 border-b border-[var(--fc-border)] bg-[var(--fc-surface)] flex items-center justify-between gap-8">
        <div className="flex items-center gap-3 min-w-0">
          {!sidebarOpen && (
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              title="Open Recent Chats sidebar"
              aria-label="Open Recent Chats sidebar"
              className="p-1.5 rounded-md border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors shrink-0"
            >
              <PanelLeftOpen className="w-3.5 h-3.5" />
            </button>
          )}
          <span className="font-display text-sm font-bold tracking-tight text-[var(--fc-text)] whitespace-nowrap shrink-0">
            ForgeCode
          </span>
        </div>

        <nav className="hidden sm:flex items-center gap-6 text-xs font-medium">
          {(
            [
              { id: 'files', label: 'Files' },
              { id: 'editor', label: 'Editor' },
              { id: 'preview', label: 'Preview' },
              {
                id: 'terminal',
                label: pendingTerminalCount > 0 ? `Terminal (${pendingTerminalCount})` : 'Terminal',
              },
            ] as Array<{ id: WorkbenchTab; label: string }>
          ).map((item) => {
            const active = drawerOpen && drawerTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => openWorkbenchTab(item.id)}
                className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b ${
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
          onClick={() => setDrawerOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--fc-border)] bg-[var(--fc-canvas)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors whitespace-nowrap shrink-0"
        >
          {drawerOpen ? (
            <PanelRightClose className="w-3.5 h-3.5 text-[var(--fc-muted)]" />
          ) : (
            <PanelRightOpen className="w-3.5 h-3.5 text-[var(--fc-muted)]" />
          )}
          <span>{drawerOpen ? 'Hide Workbench' : 'Open Workbench'}</span>
        </button>
      </header>

      {/* Non-blocking GitHub Release Update Prompt */}
      {updateInfo?.updateAvailable && !updatePromptDismissed && (() => {
        const directInstallerHref = getDirectInstallerHref(updateInfo);
        const releasePageUrl = getSafeReleasePageUrl(updateInfo);
        return (
          <div className="shrink-0 px-4 py-2 border-b border-[var(--fc-border)] bg-[var(--fc-elevated)] flex items-center justify-between gap-4 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <Download className="w-3.5 h-3.5 text-[var(--fc-text)] shrink-0" />
              <span className="font-medium text-[var(--fc-text)] whitespace-nowrap shrink-0">
                Update available
              </span>
              <span className="font-mono tabular-nums text-[var(--fc-muted)] truncate">
                v{updateInfo.latestVersion || updateInfo.currentVersion}
                {updateInfo.assetName ? ` · ${updateInfo.assetName}` : ''}
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {updateInfo.isDesktop && updateInfo.downloadUrl && (
                <button
                  type="button"
                  onClick={handleInstallAppUpdate}
                  disabled={isInstallingUpdate}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] font-semibold disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3 h-3" />
                  <span>{isInstallingUpdate ? 'Installing...' : 'Update & Restart'}</span>
                </button>
              )}
              {directInstallerHref ? (
                <a
                  href={directInstallerHref}
                  download={updateInfo.assetName || 'ForgeCode-Setup.exe'}
                  rel="noopener noreferrer"
                  target={updateInfo.isDesktop ? '_blank' : undefined}
                  onClick={() => {
                    if (!updateInfo.isDesktop) {
                      showToast(
                        `Downloading ${updateInfo.assetName || `v${updateInfo.latestVersion}`}...`,
                      );
                    }
                  }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    updateInfo.isDesktop
                      ? 'border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-surface)]'
                      : 'bg-[var(--fc-accent)] text-[var(--fc-accent-fg)]'
                  }`}
                >
                  <Download className="w-3 h-3" />
                  <span>Download</span>
                </a>
              ) : (
                <a
                  href={releasePageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] font-semibold whitespace-nowrap shrink-0"
                >
                  <Download className="w-3 h-3" />
                  <span>Download Release</span>
                </a>
              )}
              <button
                type="button"
                onClick={() => openSettings('workspace')}
                className="px-2.5 py-1 rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-surface)] transition-colors whitespace-nowrap shrink-0"
              >
                Details
              </button>
              <button
                type="button"
                onClick={() => setUpdatePromptDismissed(true)}
                aria-label="Dismiss update notification"
                className="p-1 text-[var(--fc-muted)] hover:text-[var(--fc-text)] transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        );
      })()}

      {/* Main Codex Workspace */}
      <div className="flex-1 flex min-h-0">
        {sidebarOpen && (
          <RecentChatsSidebar
            sessions={sessionSummaries}
            activeSessionId={activeSessionId}
            workspaceName={workspaceInfo.name}
            workspaceRoot={workspaceInfo.rootPath}
            hasWorkspace={workspaceInfo.hasWorkspace}
            fileCount={workspaceInfo.fileCount}
            updateInfo={updateInfo}
            appVersion={updateInfo?.currentVersion || '0.1.0'}
            isCheckingUpdates={isCheckingUpdates}
            onCheckUpdates={() => checkForUpdates(false)}
            onNewChat={handleNewChat}
            onSelectSession={handleSelectSession}
            onRenameSession={handleRenameSession}
            onDeleteSession={handleDeleteSession}
            onOpenWorkspacePath={handleOpenWorkspacePath}
            onOpenSettings={(tab) => openSettings(tab)}
            onCollapseSidebar={() => setSidebarOpen(false)}
          />
        )}

        <main className="flex-1 flex min-w-0 min-h-0">
          <AgentPanel
            ollamaStatus={ollamaStatus}
            selectedModel={selectedModel}
            onChangeModel={(m) => {
              setSelectedModel(m);
              if (ollamaStatus.connected) {
                warmupOllama(ollamaStatus.baseUrl || ollamaUrl, m, contextLength);
              }
            }}
            contextLength={contextLength}
            autoApplyEdits={autoApplyEdits}
            autoRunTerminal={autoRunTerminal}
            useVectorRag={useVectorRag}
            activeFilePath={activeTabPath}
            workspaceName={workspaceInfo.name}
            hasWorkspace={workspaceInfo.hasWorkspace}
            messages={messages}
            isStreaming={isStreaming}
            pendingDiffCount={pendingDiffCount}
            pendingTerminalCount={pendingTerminalCount}
            onSendPrompt={handleSendPrompt}
            onStopStream={handleStopStream}
            onOpenDiffView={() => openWorkbenchTab('diffs')}
            onOpenTerminalView={() => openWorkbenchTab('terminal')}
            onOpenSettings={(tab) => openSettings(tab)}
            onRunTerminalCommand={(cmd) => {
              handleRunTerminalCommand(cmd);
              openWorkbenchTab('terminal');
            }}
          />

          <WorkbenchDrawer
            open={drawerOpen}
            activeTab={drawerTab}
            onChangeTab={setDrawerTab}
            onClose={() => setDrawerOpen(false)}
            workspaceInfo={workspaceInfo}
            fileTree={fileTree}
            onOpenWorkspacePath={handleOpenWorkspacePath}
            onSelectFile={(p) => openFile(p)}
            onCreateFile={handleCreateFile}
            onDeleteFile={handleDeleteFile}
            openTabs={openTabs}
            activeTabPath={activeTabPath}
            highlightLine={highlightLine}
            onSelectEditorTab={(p) => {
              setActiveTabPath(p);
              setHighlightLine(null);
            }}
            onCloseEditorTab={(p) => {
              setOpenTabs((prev) => {
                const next = prev.filter((t) => t.path !== p);
                if (activeTabPath === p) {
                  setActiveTabPath(next[next.length - 1]?.path ?? null);
                }
                return next;
              });
            }}
            onChangeEditorContent={(p, nextContent) => {
              setOpenTabs((prev) =>
                prev.map((t) => (t.path === p ? { ...t, content: nextContent } : t)),
              );
            }}
            onSaveFile={handleSaveFile}
            diffProposals={diffProposals}
            pendingDiffCount={pendingDiffCount}
            onApplyProposal={handleApplyProposal}
            onRejectProposal={handleRejectProposal}
            terminalProposals={terminalProposals}
            terminalHistory={terminalHistory}
            pendingTerminalCount={pendingTerminalCount}
            isRunningCommand={isRunningCommand}
            onRunCommand={handleRunTerminalCommand}
            onRejectTerminalProposal={handleRejectTerminalProposal}
            onClearTerminalHistory={() => setTerminalHistory([])}
            previewRevision={previewRevision}
            onRefreshPreview={() => setPreviewRevision((r) => r + 1)}
            ollamaUrl={ollamaUrl}
            selectedModel={selectedModel}
            onWorkspaceFilesChanged={() => loadWorkspace()}
            vectorStats={vectorStats}
            isIndexing={isIndexing}
            onIndexWorkspace={handleIndexWorkspace}
            onSearchVectors={handleSearchVectors}
            onOpenFileAtLine={(p, line) => openFile(p, line)}
          />
        </main>
      </div>

      {/* Unified Categorized Settings Modal */}
      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        onClose={() => setSettingsOpen(false)}
        ollamaUrl={ollamaUrl}
        onChangeOllamaUrl={(url) => setOllamaUrl(url)}
        ollamaStatus={ollamaStatus}
        selectedModel={selectedModel}
        onChangeModel={(m) => {
          setSelectedModel(m);
          if (ollamaStatus.connected) {
            warmupOllama(ollamaStatus.baseUrl || ollamaUrl, m, contextLength);
          }
        }}
        embeddingModel={embeddingModel}
        onChangeEmbeddingModel={(m) => setEmbeddingModel(m)}
        contextLength={contextLength}
        onChangeContextLength={(ctx) => setContextLength(ctx)}
        sampling={sampling}
        onChangeSampling={(next) => setSampling(next)}
        onResetSampling={() => setSampling(DEFAULT_SAMPLING)}
        isWarmingModel={isWarmingModel}
        warmedModel={warmedModel}
        onWarmupModel={() =>
          warmupOllama(ollamaStatus.baseUrl || ollamaUrl, selectedModel, contextLength, sampling)
        }
        onRefreshOllama={() => refreshOllama(ollamaUrl)}
        autoApplyEdits={autoApplyEdits}
        onToggleAutoApplyEdits={() => setAutoApplyEdits((v) => !v)}
        autoRunTerminal={autoRunTerminal}
        onToggleAutoRunTerminal={() => setAutoRunTerminal((v) => !v)}
        useVectorRag={useVectorRag}
        onToggleVectorRag={() => setUseVectorRag((v) => !v)}
        workspaceRoot={workspaceInfo.rootPath}
        workspaceName={workspaceInfo.name}
        hasWorkspace={workspaceInfo.hasWorkspace}
        onOpenWorkspacePath={handleOpenWorkspacePath}
        vectorStats={vectorStats}
        isIndexing={isIndexing}
        onIndexWorkspace={handleIndexWorkspace}
        updateInfo={updateInfo}
        isCheckingUpdates={isCheckingUpdates}
        isInstallingUpdate={isInstallingUpdate}
        onCheckUpdates={() => checkForUpdates(false)}
        onInstallAppUpdate={handleInstallAppUpdate}
        activeTheme={activeTheme}
        presets={allPresets}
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
        onResetThemeDefault={() => setActiveTheme(BUILTIN_THEME_PRESETS[0])}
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
