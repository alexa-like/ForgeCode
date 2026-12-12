import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Palette, X } from 'lucide-react';
import { apiFetch, getApiBase, initApiBridge, isTauriDesktop } from './lib/api';
import { AgentPanel } from './components/AgentPanel';
import { CodeEditorPane } from './components/CodeEditorPane';
import { FileSidebar } from './components/FileSidebar';
import { GitPane } from './components/GitPane';
import { LivePreviewPane } from './components/LivePreviewPane';
import { TerminalPane } from './components/TerminalPane';
import { ThemeCustomizerDrawer } from './components/ThemeCustomizerDrawer';
import { VectorIndexPane } from './components/VectorIndexPane';
import { applyThemeToRoot, BUILTIN_THEME_PRESETS } from './themes/presets';
import type {
  AgentGateFeedback,
  AgentMessage,
  AppUpdateInfo,
  BackgroundProcessInfo,
  ChatSessionRecord,
  ChatSessionSummary,
  ContextUsageInfo,
  FileNode,
  OllamaSamplingConfig,
  OllamaStatus,
  OpenTab,
  TerminalCommandProposal,
  TerminalEntry,
  TerminalPermissionRules,
  ThemePreset,
  ThemeTokens,
  TurnCheckpoint,
  VectorChunkHit,
  VectorIndexStats,
  VerifyConfig,
  VerifyResult,
  WorkspaceInfo,
  WorkspaceSearchHit,
} from './types/ide';

type CenterView = 'editor' | 'git' | 'terminal' | 'preview' | 'vector';

const STORAGE_THEME_KEY = 'forgecode-active-theme';
const STORAGE_CUSTOM_THEMES_KEY = 'forgecode-custom-themes';
const STORAGE_AGENT_SETTINGS_KEY = 'forgecode-agent-settings';
const STORAGE_LAST_WORKSPACE_KEY = 'forgecode-last-workspace';
const STORAGE_SESSION_KEY = 'forgecode-session-state';

const DEFAULT_SAMPLING: OllamaSamplingConfig = {
  temperature: 0.2,
  topP: 0.9,
  repeatPenalty: 1.1,
};

const DEFAULT_ALLOW_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'git branch',
  'ls',
  'dir',
  'pwd',
  'cat ',
  'head ',
  'tail ',
  'wc ',
  'node -v',
  'node --version',
  'python --version',
  'python3 --version',
  'npm test',
  'npm run lint',
  'npm run build',
  'npm run typecheck',
  'npx tsc',
  'cargo check',
  'cargo test',
  'pytest',
  'ollama list',
];

const DEFAULT_DENY_PREFIXES = [
  'rm ',
  'rm -rf',
  'del ',
  'rmdir',
  'git reset --hard',
  'git push --force',
  'git push -f',
  'git clean -f',
  'sudo ',
  'chmod ',
  'chown ',
  'curl ',
  'wget ',
  'mkfs',
  'dd ',
];

const DEFAULT_PERMISSION_RULES: TerminalPermissionRules = {
  mode: 'rules',
  allowPrefixes: DEFAULT_ALLOW_PREFIXES,
  denyPrefixes: DEFAULT_DENY_PREFIXES,
};

interface SavedAgentSettings {
  ollamaUrl: string;
  selectedModel: string;
  embeddingModel: string;
  contextLength: number;
  sampling: OllamaSamplingConfig;
  useVectorRag: boolean;
  permissionRules: TerminalPermissionRules;
  autoVerify: boolean;
}

interface SavedSessionState {
  messages: AgentMessage[];
  terminalHistory: TerminalEntry[];
}

function loadSavedSession(): SavedSessionState {
  const empty: SavedSessionState = {
    messages: [],
    terminalHistory: [],
  };
  try {
    const raw = localStorage.getItem(STORAGE_SESSION_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<SavedSessionState>;
    return {
      messages: Array.isArray(parsed.messages) ? parsed.messages.slice(-40) : [],
      terminalHistory: Array.isArray(parsed.terminalHistory) ? parsed.terminalHistory.slice(0, 40) : [],
    };
  } catch {
    return empty;
  }
}

function loadSavedAgentSettings(): SavedAgentSettings {
  const defaults: SavedAgentSettings = {
    ollamaUrl: 'http://127.0.0.1:11434',
    selectedModel: 'qwen3-coder',
    embeddingModel: 'nomic-embed-text',
    contextLength: 16384,
    sampling: DEFAULT_SAMPLING,
    useVectorRag: true,
    permissionRules: DEFAULT_PERMISSION_RULES,
    autoVerify: true,
  };
  try {
    const raw = localStorage.getItem(STORAGE_AGENT_SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<SavedAgentSettings> & { autoRunTerminal?: boolean };
    const mode =
      parsed.permissionRules?.mode === 'ask' ||
      parsed.permissionRules?.mode === 'rules' ||
      parsed.permissionRules?.mode === 'always'
        ? parsed.permissionRules.mode
        : parsed.autoRunTerminal
          ? 'always'
          : defaults.permissionRules.mode;

    return {
      ollamaUrl: typeof parsed.ollamaUrl === 'string' && parsed.ollamaUrl.trim() ? parsed.ollamaUrl : defaults.ollamaUrl,
      selectedModel: typeof parsed.selectedModel === 'string' && parsed.selectedModel.trim() ? parsed.selectedModel : defaults.selectedModel,
      embeddingModel: typeof parsed.embeddingModel === 'string' && parsed.embeddingModel.trim() ? parsed.embeddingModel : defaults.embeddingModel,
      contextLength: typeof parsed.contextLength === 'number' && Number.isFinite(parsed.contextLength) ? parsed.contextLength : defaults.contextLength,
      sampling: {
        temperature:
          typeof parsed.sampling?.temperature === 'number' && Number.isFinite(parsed.sampling.temperature)
            ? parsed.sampling.temperature
            : DEFAULT_SAMPLING.temperature,
        topP:
          typeof parsed.sampling?.topP === 'number' && Number.isFinite(parsed.sampling.topP)
            ? parsed.sampling.topP
            : DEFAULT_SAMPLING.topP,
        repeatPenalty:
          typeof parsed.sampling?.repeatPenalty === 'number' && Number.isFinite(parsed.sampling.repeatPenalty)
            ? parsed.sampling.repeatPenalty
            : DEFAULT_SAMPLING.repeatPenalty,
      },
      useVectorRag: typeof parsed.useVectorRag === 'boolean' ? parsed.useVectorRag : defaults.useVectorRag,
      permissionRules: {
        mode,
        allowPrefixes: Array.isArray(parsed.permissionRules?.allowPrefixes)
          ? parsed.permissionRules.allowPrefixes
          : DEFAULT_ALLOW_PREFIXES,
        denyPrefixes: Array.isArray(parsed.permissionRules?.denyPrefixes)
          ? parsed.permissionRules.denyPrefixes
          : DEFAULT_DENY_PREFIXES,
      },
      autoVerify: typeof parsed.autoVerify === 'boolean' ? parsed.autoVerify : defaults.autoVerify,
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
    // Ignore parse error
  }
  return [];
}

function detectLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  return ext || 'text';
}

function deriveSessionTitle(messages: AgentMessage[]): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.content.trim());
  if (!firstUser) return 'New Session';
  const clean = firstUser.content.replace(/\s+/g, ' ').trim();
  return clean.length > 48 ? `${clean.slice(0, 48)}...` : clean;
}

export default function App() {
  const [savedAgent] = useState<SavedAgentSettings>(loadSavedAgentSettings);
  const [savedSession] = useState<SavedSessionState>(loadSavedSession);
  const [centerView, setCenterView] = useState<CenterView>('editor');
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfo>({
    rootPath: '',
    name: 'No Project Open',
    hasWorkspace: false,
    fileCount: 0,
    hasHtmlPreview: false,
    previewEntry: null,
  });
  const workspaceInfoRef = useRef<WorkspaceInfo>(workspaceInfo);
  workspaceInfoRef.current = workspaceInfo;
  const [fileTree, setFileTree] = useState<FileNode[]>([]);
  const [openTabs, setOpenTabs] = useState<OpenTab[]>([]);
  const openTabsRef = useRef<OpenTab[]>(openTabs);
  openTabsRef.current = openTabs;
  const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
  const [highlightLine, setHighlightLine] = useState<number | null>(null);
  const [previewRevision, setPreviewRevision] = useState<number>(1);
  const [externalPreviewUrl, setExternalPreviewUrl] = useState<string | null>(null);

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
  const [permissionRules, setPermissionRules] = useState<TerminalPermissionRules>(
    savedAgent.permissionRules,
  );
  const [autoVerify, setAutoVerify] = useState<boolean>(savedAgent.autoVerify);
  const [verifyConfig, setVerifyConfig] = useState<VerifyConfig>({
    detectedCommand: null,
    customCommand: '',
    effectiveCommand: null,
    source: 'none',
  });
  const [isRunningVerify, setIsRunningVerify] = useState<boolean>(false);

  const [contextLength, setContextLength] = useState<number>(savedAgent.contextLength);
  const [sampling, setSampling] = useState<OllamaSamplingConfig>(savedAgent.sampling);
  const [isWarmingModel, setIsWarmingModel] = useState<boolean>(false);
  const [warmedModel, setWarmedModel] = useState<string | null>(null);

  const [terminalProposals, setTerminalProposals] = useState<TerminalCommandProposal[]>([]);
  const [terminalHistory, setTerminalHistory] = useState<TerminalEntry[]>(
    savedSession.terminalHistory,
  );
  const [backgroundProcesses, setBackgroundProcesses] = useState<BackgroundProcessInfo[]>([]);
  const [isRunningCommand, setIsRunningCommand] = useState<boolean>(false);
  const terminalAbortRef = useRef<AbortController | null>(null);

  const [messages, setMessages] = useState<AgentMessage[]>(savedSession.messages);
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>(() => `sess-${Date.now()}`);
  const [activeSessionCreatedAt, setActiveSessionCreatedAt] = useState<number>(() => Date.now());
  const [serverContextUsage, setServerContextUsage] = useState<ContextUsageInfo | null>(null);
  const [isCompacting, setIsCompacting] = useState<boolean>(false);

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

  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState<boolean>(false);
  const [isInstallingUpdate, setIsInstallingUpdate] = useState<boolean>(false);
  const [updatePromptDismissed, setUpdatePromptDismissed] = useState<boolean>(false);
  const [showUpdateModal, setShowUpdateModal] = useState<boolean>(false);

  const [activeTheme, setActiveTheme] = useState<ThemePreset>(loadSavedTheme);
  const [customThemes, setCustomThemes] = useState<ThemePreset[]>(loadCustomThemes);
  const [themeDrawerOpen, setThemeDrawerOpen] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToastMessage(msg);
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage((curr) => (curr === msg ? null : curr));
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  const contextUsage = useMemo<ContextUsageInfo>(() => {
    if (serverContextUsage && serverContextUsage.maxTokens === contextLength) {
      return serverContextUsage;
    }
    const chars = messages.reduce((sum, m) => sum + (m.content?.length || 0), 0);
    const usedTokens = Math.min(contextLength, 1400 + Math.ceil(chars / 3.8));
    const percent = Math.min(100, Math.round((usedTokens / Math.max(1000, contextLength)) * 100));
    return { usedTokens, maxTokens: contextLength, percent };
  }, [serverContextUsage, messages, contextLength]);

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
      terminalAbortRef.current?.abort();
      if (rafFlushRef.current !== null) {
        cancelAnimationFrame(rafFlushRef.current);
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    applyThemeToRoot(activeTheme);
    try {
      localStorage.setItem(STORAGE_THEME_KEY, JSON.stringify(activeTheme));
    } catch {
      // Ignore storage quota issues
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
        useVectorRag,
        permissionRules,
        autoVerify,
      };
      localStorage.setItem(STORAGE_AGENT_SETTINGS_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota issues
    }
  }, [
    ollamaUrl,
    selectedModel,
    embeddingModel,
    contextLength,
    sampling,
    useVectorRag,
    permissionRules,
    autoVerify,
  ]);

  useEffect(() => {
    if (isStreaming) return;
    try {
      const payload: SavedSessionState = {
        messages: messages.slice(-40),
        terminalHistory: terminalHistory.slice(0, 40),
      };
      localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota issues
    }
  }, [messages, terminalHistory, isStreaming]);

  const reloadOpenFile = useCallback(async (relPath: string) => {
    try {
      const res = await apiFetch(`/api/workspace/file?path=${encodeURIComponent(relPath)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { content: string };
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.path === relPath
            ? { ...t, content: data.content, savedContent: data.content }
            : t,
        ),
      );
    } catch {
      // ignore
    }
  }, []);

  const openFile = useCallback(
    async (relPath: string, targetLine?: number) => {
      setHighlightLine(targetLine ?? null);
      setCenterView('editor');

      const existing = openTabsRef.current.find((t) => t.path === relPath);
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
        setOpenTabs((prev) => {
          if (prev.some((t) => t.path === relPath)) return prev;
          return [
            ...prev,
            {
              path: relPath,
              name,
              content: data.content,
              savedContent: data.content,
              language: detectLanguage(relPath),
            },
          ];
        });
        setActiveTabPath(relPath);
      } catch {
        showToast(`Failed to read ${relPath}`);
      }
    },
    [showToast],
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

  const refreshVerifyConfig = useCallback(async () => {
    try {
      const res = await apiFetch('/api/workspace/verify-config');
      if (res.ok) {
        const data = (await res.json()) as VerifyConfig;
        setVerifyConfig(data);
      }
    } catch {
      // Ignore on unsupported runtimes
    }
  }, []);

  const refreshSessions = useCallback(async (): Promise<ChatSessionSummary[]> => {
    try {
      const res = await apiFetch('/api/sessions');
      if (!res.ok) return [];
      const data = (await res.json()) as { sessions?: ChatSessionSummary[] };
      const list = Array.isArray(data.sessions) ? data.sessions : [];
      setSessions(list);
      return list;
    } catch {
      return [];
    }
  }, []);

  const refreshBackgroundProcesses = useCallback(async () => {
    try {
      const res = await apiFetch('/api/terminal/background');
      if (!res.ok) return;
      const data = (await res.json()) as { processes?: BackgroundProcessInfo[] };
      if (Array.isArray(data.processes)) {
        setBackgroundProcesses(data.processes);
      }
    } catch {
      // Ignore
    }
  }, []);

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
                const firstFile =
                  reopened.info.previewEntry ||
                  reopened.tree.find((n) => n.type === 'file')?.path ||
                  null;
                if (firstFile && openTabsRef.current.length === 0) {
                  await openFile(firstFile);
                }
                await refreshVerifyConfig();
                await refreshSessions();
                return;
              }
              localStorage.removeItem(STORAGE_LAST_WORKSPACE_KEY);
            }
          } catch {
            // Continue with empty workspace state
          }
        }

        setWorkspaceInfo(data.info);
        setFileTree(data.tree);

        const firstFile =
          data.info.previewEntry ||
          data.tree.find((n) => n.type === 'file')?.path ||
          null;
        if (firstFile && openTabsRef.current.length === 0) {
          await openFile(firstFile);
        }
        if (data.info.hasWorkspace) {
          await refreshVerifyConfig();
          await refreshSessions();
        }
      } catch {
        showToast('Failed to load workspace metadata.');
      }
    },
    [openFile, refreshSessions, refreshVerifyConfig, showToast],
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
          if (!silent) setShowUpdateModal(true);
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
    [showToast],
  );

  const handleInstallAppUpdate = async () => {
    if (!updateInfo?.downloadUrl || isInstallingUpdate) return;
    if (!updateInfo.isDesktop) {
      setShowUpdateModal(true);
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
      refreshBackgroundProcesses();
      checkForUpdates(true);
    });
  }, []);

  // Auto-save active session per project when conversation finishes updating
  useEffect(() => {
    if (isStreaming || !workspaceInfo.hasWorkspace || messages.length === 0) return;
    const timer = window.setTimeout(async () => {
      try {
        const record: ChatSessionRecord = {
          id: activeSessionId,
          title: deriveSessionTitle(messages),
          createdAt: activeSessionCreatedAt,
          updatedAt: Date.now(),
          messages: messages.slice(-60),
          terminalProposals: terminalProposals.slice(0, 30),
        };
        const res = await apiFetch('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(record),
        });
        if (res.ok) {
          const data = (await res.json()) as { sessions?: ChatSessionSummary[] };
          if (Array.isArray(data.sessions)) {
            setSessions(data.sessions);
          }
        }
      } catch {
        // Non-fatal session persistence error
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [
    messages,
    terminalProposals,
    isStreaming,
    workspaceInfo.hasWorkspace,
    activeSessionId,
    activeSessionCreatedAt,
  ]);

  // Live workspace filesystem watcher + incremental LanceDB stats updates
  useEffect(() => {
    if (!workspaceInfo.hasWorkspace || isTauriDesktop()) return;
    const base = getApiBase();
    const es = new EventSource(`${base}/api/workspace/events`);
    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as {
          type?: string;
          changedPaths?: string[];
          deletedPaths?: string[];
          info?: WorkspaceInfo;
          tree?: FileNode[];
          vectorStats?: VectorIndexStats;
        };
        if (data.type !== 'workspace_fs_changed') return;
        if (data.info) setWorkspaceInfo(data.info);
        if (data.tree) setFileTree(data.tree);
        if (data.vectorStats) setVectorStats(data.vectorStats);
        setPreviewRevision((r) => r + 1);

        if (Array.isArray(data.deletedPaths) && data.deletedPaths.length > 0) {
          const deletedSet = new Set(data.deletedPaths);
          setOpenTabs((prev) => prev.filter((t) => !deletedSet.has(t.path)));
        }

        if (Array.isArray(data.changedPaths) && data.changedPaths.length > 0) {
          const cleanOpenChanged = openTabsRef.current.filter(
            (t) => data.changedPaths!.includes(t.path) && t.content === t.savedContent,
          );
          for (const tab of cleanOpenChanged) {
            void reloadOpenFile(tab.path);
          }
        }
      } catch {
        // Ignore malformed SSE events
      }
    };
    return () => {
      es.close();
    };
  }, [workspaceInfo.hasWorkspace, workspaceInfo.rootPath, reloadOpenFile]);

  // Poll managed background processes while any process is active or Terminal tab is focused
  const hasActiveBackgroundProc = backgroundProcesses.some((p) => p.running);
  useEffect(() => {
    if (!hasActiveBackgroundProc && centerView !== 'terminal') return;
    const timer = window.setInterval(() => {
      void refreshBackgroundProcesses();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasActiveBackgroundProc, centerView, refreshBackgroundProcesses]);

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
      setTerminalProposals([]);
      setExternalPreviewUrl(null);
      setPreviewRevision((r) => r + 1);
      try {
        localStorage.setItem(STORAGE_LAST_WORKSPACE_KEY, data.info.rootPath);
      } catch {
        // Ignore storage quota issues
      }
      await refreshVectorStats();
      await refreshVerifyConfig();
      const loadedSessions = await refreshSessions();
      if (loadedSessions.length > 0) {
        await handleSelectSession(loadedSessions[0].id);
      } else {
        setMessages([]);
        setActiveSessionId(`sess-${Date.now()}`);
        setActiveSessionCreatedAt(Date.now());
      }
      showToast(`Opened workspace: ${data.info.name}`);
    } catch {
      showToast('Error opening workspace path.');
    }
  };

  const handleSelectSession = async (sessionId: string) => {
    if (isStreaming) return;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`);
      if (!res.ok) return;
      const data = (await res.json()) as { session?: ChatSessionRecord };
      if (!data.session) return;
      setActiveSessionId(data.session.id);
      setActiveSessionCreatedAt(data.session.createdAt);
      setMessages(data.session.messages || []);
      setTerminalProposals(data.session.terminalProposals || []);
      setServerContextUsage(null);
    } catch {
      showToast('Failed to load saved session.');
    }
  };

  const handleCreateNewSession = () => {
    if (isStreaming) return;
    setActiveSessionId(`sess-${Date.now()}`);
    setActiveSessionCreatedAt(Date.now());
    setMessages([]);
    setTerminalProposals([]);
    setServerContextUsage(null);
    showToast('Started new chat session.');
  };

  const handleDeleteSession = async (sessionId: string) => {
    if (isStreaming) return;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) return;
      const data = (await res.json()) as { sessions?: ChatSessionSummary[] };
      const nextList = data.sessions || [];
      setSessions(nextList);
      if (sessionId === activeSessionId) {
        if (nextList.length > 0) {
          await handleSelectSession(nextList[0].id);
        } else {
          handleCreateNewSession();
        }
      }
    } catch {
      showToast('Failed to delete session.');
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

  const handleSearchWorkspace = async (
    query: string,
    opts: { caseSensitive: boolean; useRegex: boolean },
  ): Promise<WorkspaceSearchHit[]> => {
    const res = await apiFetch('/api/workspace/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        caseSensitive: opts.caseSensitive,
        useRegex: opts.useRegex,
      }),
    });
    const data = (await res.json()) as { hits?: WorkspaceSearchHit[]; error?: string };
    if (!res.ok) {
      throw new Error(data.error || 'Workspace search failed');
    }
    return data.hits || [];
  };

  const handleReplaceWorkspace = async (
    query: string,
    replacement: string,
    opts: { caseSensitive: boolean; useRegex: boolean },
  ): Promise<{ filesChanged: number; replacements: number }> => {
    const res = await apiFetch('/api/workspace/replace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        replacement,
        caseSensitive: opts.caseSensitive,
        useRegex: opts.useRegex,
      }),
    });
    const data = (await res.json()) as {
      filesChanged?: number;
      replacements?: number;
      tree?: FileNode[];
      error?: string;
    };
    if (!res.ok) {
      throw new Error(data.error || 'Workspace replace failed');
    }
    if (data.tree) setFileTree(data.tree);
    for (const tab of openTabsRef.current) {
      void reloadOpenFile(tab.path);
    }
    setPreviewRevision((r) => r + 1);
    return {
      filesChanged: data.filesChanged || 0,
      replacements: data.replacements || 0,
    };
  };

  const handleSaveCustomVerifyCommand = async (cmd: string) => {
    try {
      const res = await apiFetch('/api/workspace/verify-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customCommand: cmd }),
      });
      const data = (await res.json()) as VerifyConfig & { error?: string };
      if (!res.ok) {
        showToast(data.error || 'Failed to save verification command.');
        return;
      }
      setVerifyConfig(data);
      showToast(
        data.effectiveCommand
          ? `Verification command set: ${data.effectiveCommand}`
          : 'Cleared custom verification command.',
      );
    } catch {
      showToast('Failed to save verification command.');
    }
  };

  const handleRunManualVerify = async () => {
    if (isRunningVerify) return;
    setIsRunningVerify(true);
    try {
      const res = await apiFetch('/api/workspace/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json()) as { result?: VerifyResult; error?: string };
      if (!res.ok || !data.result) {
        showToast(data.error || 'Verification failed.');
        return;
      }
      const vr = data.result;
      setMessages((prev) => {
        const idx = [...prev].reverse().findIndex((m) => m.role === 'assistant');
        if (idx === -1) return prev;
        const targetIdx = prev.length - 1 - idx;
        return prev.map((m, i) => (i === targetIdx ? { ...m, verifyResult: vr } : m));
      });
      showToast(
        vr.passed
          ? `Verify passed (${vr.durationMs} ms)`
          : `Verify failed (exit ${vr.exitCode ?? '?'})`,
      );
    } catch {
      showToast('Verification failed.');
    } finally {
      setIsRunningVerify(false);
    }
  };

  const handleRestoreCheckpoint = async (checkpointId: string, messageId: string) => {
    if (isStreaming) return;
    try {
      const res = await apiFetch('/api/checkpoints/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ checkpointId }),
      });
      const data = (await res.json()) as {
        restoredFiles?: string[];
        removedFiles?: string[];
        info?: WorkspaceInfo;
        tree?: FileNode[];
        error?: string;
      };
      if (!res.ok) {
        showToast(data.error || 'Failed to restore checkpoint.');
        return;
      }
      if (data.info) setWorkspaceInfo(data.info);
      if (data.tree) setFileTree(data.tree);

      const removedSet = new Set(data.removedFiles || []);
      setOpenTabs((prev) => prev.filter((t) => !removedSet.has(t.path)));
      for (const relPath of data.restoredFiles || []) {
        if (openTabsRef.current.some((t) => t.path === relPath)) {
          void reloadOpenFile(relPath);
        }
      }
      setMessages((prev) =>
        prev.map((m) => (m.id === messageId ? { ...m, checkpointRestored: true } : m)),
      );
      setPreviewRevision((r) => r + 1);
      const count = (data.restoredFiles?.length || 0) + (data.removedFiles?.length || 0);
      showToast(`Rewound ${count} file${count === 1 ? '' : 's'} to pre-turn checkpoint.`);
    } catch {
      showToast('Failed to restore checkpoint.');
    }
  };

  const handleCompactContext = async () => {
    if (isStreaming || isCompacting || messages.length <= 2) return;
    setIsCompacting(true);
    try {
      const historyPayload = messages
        .filter((m) => m.content && m.content.trim())
        .map((m) => ({ role: m.role, content: m.content }));
      const res = await apiFetch('/api/agent/compact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          history: historyPayload,
          ollamaUrl,
          model: selectedModel,
          contextLength,
        }),
      });
      const data = (await res.json()) as {
        didCompact?: boolean;
        compacted?: boolean;
        summary?: string | null;
        beforeTokens?: number;
        afterTokens?: number;
        error?: string;
      };
      if (!res.ok) {
        showToast(data.error || 'Context compaction failed.');
        return;
      }
      if ((data.didCompact || data.compacted) && data.summary) {
        const recent = messages.slice(-2);
        const summaryMsg: AgentMessage = {
          id: `compact-${Date.now()}`,
          role: 'assistant',
          modeLabel: 'Compacted Context',
          content: `**Session Summary**\n\n${data.summary}`,
          timestamp: Date.now(),
        };
        setMessages([summaryMsg, ...recent]);
        if (typeof data.afterTokens === 'number') {
          setServerContextUsage({
            usedTokens: data.afterTokens,
            maxTokens: contextLength,
            percent: Math.min(
              100,
              Math.round((data.afterTokens / Math.max(1000, contextLength)) * 100),
            ),
            compacted: true,
          });
        }
        showToast(
          `Compacted context (${data.beforeTokens ?? '?'} → ${data.afterTokens ?? '?'} tokens).`,
        );
      } else {
        showToast('Need more turns before compacting.');
      }
    } catch {
      showToast('Context compaction failed.');
    } finally {
      setIsCompacting(false);
    }
  };

  const handleStopTerminalCommand = useCallback(() => {
    terminalAbortRef.current?.abort();
  }, []);

  const handleSendTerminalStdin = async (processId: string, input: string) => {
    try {
      const res = await apiFetch('/api/terminal/stdin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ processId, input }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        showToast(data.error || 'Process no longer accepts stdin.');
      }
    } catch {
      showToast('Failed to send stdin to process.');
    }
  };

  const handleRunBackgroundProcess = async (command: string) => {
    try {
      const res = await apiFetch('/api/terminal/background/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command }),
      });
      const data = (await res.json()) as {
        processes?: BackgroundProcessInfo[];
        error?: string;
      };
      if (!res.ok) {
        showToast(data.error || 'Failed to start background process.');
        return;
      }
      if (data.processes) setBackgroundProcesses(data.processes);
      showToast(`Started background process: ${command}`);
    } catch {
      showToast('Failed to start background process.');
    }
  };

  const handleStopBackgroundProcess = async (id: string) => {
    try {
      const res = await apiFetch('/api/terminal/background/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const data = (await res.json()) as {
        processes?: BackgroundProcessInfo[];
        error?: string;
      };
      if (res.ok && data.processes) {
        setBackgroundProcesses(data.processes);
      }
    } catch {
      showToast('Failed to stop background process.');
    }
  };

  const handleClearBackgroundProcesses = async () => {
    try {
      const res = await apiFetch('/api/terminal/background/clear', { method: 'POST' });
      const data = (await res.json()) as { processes?: BackgroundProcessInfo[] };
      if (res.ok && data.processes) {
        setBackgroundProcesses(data.processes);
      }
    } catch {
      // Ignore
    }
  };

  const handleRunTerminalCommand = async (command: string, proposalId?: string) => {
    const trimmedCmd = command.trim();
    if (!trimmedCmd || isRunningCommand) return;

    const entryId = `term-${Date.now()}`;
    const abortController = new AbortController();
    terminalAbortRef.current = abortController;
    setIsRunningCommand(true);

    let cwdVal = workspaceInfoRef.current.rootPath;
    let processIdVal: string | undefined;
    let stdoutBuf = '';
    let stderrBuf = '';
    let finalExitCode: number | null = null;
    let finalDurationMs = 0;

    setTerminalHistory((prev) => [
      {
        id: entryId,
        command: trimmedCmd,
        cwd: cwdVal,
        stdout: '',
        stderr: '',
        exitCode: null,
        durationMs: 0,
        timestamp: Date.now(),
        running: true,
      },
      ...prev,
    ]);

    const syncEntry = (running: boolean) => {
      setTerminalHistory((prev) =>
        prev.map((item) =>
          item.id === entryId
            ? {
                ...item,
                processId: processIdVal,
                cwd: cwdVal,
                stdout: stdoutBuf,
                stderr: stderrBuf,
                exitCode: finalExitCode,
                durationMs: finalDurationMs,
                running,
              }
            : item,
        ),
      );
    };

    try {
      const res = await apiFetch('/api/terminal/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: trimmedCmd }),
        signal: abortController.signal,
      });

      const contentType = res.headers.get('content-type') || '';

      if (res.status === 404) {
        const fallbackRes = await apiFetch('/api/terminal/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command: trimmedCmd }),
          signal: abortController.signal,
        });
        const data = (await fallbackRes.json()) as {
          stdout?: string;
          stderr?: string;
          exitCode?: number | null;
          durationMs?: number;
          cwd?: string;
          error?: string;
        };
        if (!fallbackRes.ok) {
          stderrBuf = data.error || 'Terminal command failed.';
          finalExitCode = 1;
          syncEntry(false);
          showToast(stderrBuf);
          return;
        }
        cwdVal = data.cwd || cwdVal;
        stdoutBuf = data.stdout || '';
        stderrBuf = data.stderr || '';
        finalExitCode = data.exitCode ?? null;
        finalDurationMs = data.durationMs || 0;
        syncEntry(false);
      } else if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        stderrBuf = data.error || 'Terminal command failed.';
        finalExitCode = 1;
        syncEntry(false);
        showToast(stderrBuf);
        return;
      } else if (contentType.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() || '';

          for (const frame of frames) {
            const line = frame.trim();
            if (!line.startsWith('data:')) continue;
            const jsonStr = line.slice(5).trim();
            if (!jsonStr) continue;
            try {
              const ev = JSON.parse(jsonStr) as {
                type: string;
                processId?: string;
                cwd?: string;
                chunk?: string;
                exitCode?: number | null;
                durationMs?: number;
                message?: string;
              };
              if (ev.type === 'start') {
                if (ev.cwd) cwdVal = ev.cwd;
                if (ev.processId) processIdVal = ev.processId;
                syncEntry(true);
              } else if (ev.type === 'stdout' && ev.chunk) {
                stdoutBuf += ev.chunk;
                syncEntry(true);
              } else if (ev.type === 'stderr' && ev.chunk) {
                stderrBuf += ev.chunk;
                syncEntry(true);
              } else if (ev.type === 'error' && ev.message) {
                stderrBuf = stderrBuf ? `${stderrBuf}\n${ev.message}` : ev.message;
                syncEntry(true);
              } else if (ev.type === 'exit') {
                finalExitCode = ev.exitCode ?? null;
                finalDurationMs = ev.durationMs || 0;
                syncEntry(false);
              }
            } catch {
              // Skip malformed SSE frame
            }
          }
        }
        syncEntry(false);
      } else {
        const data = (await res.json()) as {
          stdout?: string;
          stderr?: string;
          exitCode?: number | null;
          durationMs?: number;
          cwd?: string;
        };
        cwdVal = data.cwd || cwdVal;
        stdoutBuf = data.stdout || '';
        stderrBuf = data.stderr || '';
        finalExitCode = data.exitCode ?? null;
        finalDurationMs = data.durationMs || 0;
        syncEntry(false);
      }

      if (proposalId) {
        setTerminalProposals((prev) =>
          prev.map((p) =>
            p.id === proposalId
              ? {
                  ...p,
                  status: 'executed',
                  stdout: stdoutBuf,
                  stderr: stderrBuf,
                  exitCode: finalExitCode,
                }
              : p,
          ),
        );
      }

      setPreviewRevision((r) => r + 1);
      loadWorkspace();
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        if (!stderrBuf.includes('[Process stopped by user]')) {
          stderrBuf = stderrBuf
            ? `${stderrBuf}\n[Process stopped by user]`
            : '[Process stopped by user]';
        }
        finalExitCode = 130;
        syncEntry(false);
        if (proposalId) {
          setTerminalProposals((prev) =>
            prev.map((p) =>
              p.id === proposalId
                ? {
                    ...p,
                    status: 'executed',
                    stdout: stdoutBuf,
                    stderr: stderrBuf,
                    exitCode: 130,
                  }
                : p,
            ),
          );
        }
      } else {
        stderrBuf = stderrBuf || 'Failed to execute command in PC Terminal.';
        finalExitCode = 1;
        syncEntry(false);
        showToast('Failed to execute command in PC Terminal.');
      }
    } finally {
      terminalAbortRef.current = null;
      setIsRunningCommand(false);
    }
  };

  const handleRejectTerminalProposal = (id: string) => {
    setTerminalProposals((prev) =>
      prev.map((p) => (p.id === id ? { ...p, status: 'rejected' } : p)),
    );
  };

  const handleApproveTerminalProposal = (id: string) => {
    const proposal = terminalProposals.find((p) => p.id === id && p.status === 'pending');
    if (!proposal) return;
    handleRunTerminalCommand(proposal.command, proposal.id);
  };

  const handleAllowPrefixForProposal = (prefix: string, proposalId: string) => {
    const cleaned = prefix.trim();
    if (cleaned) {
      setPermissionRules((prev) => ({
        ...prev,
        mode: prev.mode === 'always' ? 'always' : 'rules',
        allowPrefixes: prev.allowPrefixes.includes(cleaned)
          ? prev.allowPrefixes
          : [...prev.allowPrefixes, cleaned],
      }));
      showToast(`Added "${cleaned}" to allowed command rules.`);
    }
    const target = terminalProposals.find((p) => p.id === proposalId && p.status === 'pending');
    if (target) {
      handleRunTerminalCommand(target.command, target.id);
    }
  };

  const handleAlwaysAllowTerminal = (proposalId?: string) => {
    setPermissionRules((prev) => ({ ...prev, mode: 'always' }));
    showToast('Terminal permission set to Always Allow.');
    if (proposalId) {
      const target = terminalProposals.find((p) => p.id === proposalId && p.status === 'pending');
      if (target) {
        handleRunTerminalCommand(target.command, target.id);
      }
    }
  };

  const handleSendPrompt = async (prompt: string, pinnedFiles: string[] = []) => {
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
        pinnedFiles: pinnedFiles.length > 0 ? pinnedFiles : undefined,
      },
      {
        id: assistantMsgId,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        streamStartedAt: Date.now(),
        toolTraces: [],
        ragHits: [],
        proposedTerminalIds: [],
      },
    ]);

    const abortController = new AbortController();
    streamAbortRef.current = abortController;
    setIsStreaming(true);

    const historyPayload = messages
      .filter((m) => m.content && m.content.trim())
      .slice(-14)
      .map((m) => ({ role: m.role, content: m.content }));

    const seenCommands = new Set<string>();
    const terminalFeedback: AgentGateFeedback['terminal'] = [];
    for (const p of terminalProposals.slice(0, 6)) {
      seenCommands.add(p.command);
      const combinedOut = [p.stdout, p.stderr].filter(Boolean).join('\n').trim();
      terminalFeedback.push({
        command: p.command,
        status: p.status,
        exitCode: p.exitCode ?? null,
        outputSummary: combinedOut ? combinedOut.slice(-400) : undefined,
      });
    }
    for (const entry of terminalHistory.slice(0, 4)) {
      if (entry.running || seenCommands.has(entry.command)) continue;
      seenCommands.add(entry.command);
      const combinedOut = [entry.stdout, entry.stderr].filter(Boolean).join('\n').trim();
      terminalFeedback.push({
        command: entry.command,
        status: 'executed',
        exitCode: entry.exitCode,
        outputSummary: combinedOut ? combinedOut.slice(-400) : undefined,
      });
    }
    const gateFeedback: AgentGateFeedback | undefined =
      terminalFeedback.length > 0
        ? {
            terminal: terminalFeedback.slice(0, 8),
          }
        : undefined;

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
          autoRunTerminal: permissionRules.mode === 'always',
          permissionRules,
          autoVerify,
          pinnedFiles,
          activeFilePath: activeTabPath,
          gateFeedback,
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
              filePath?: string;
              content?: string;
              hits?: VectorChunkHit[];
              trace?: NonNullable<AgentMessage['toolTraces']>[number];
              proposal?: TerminalCommandProposal;
              checkpoint?: TurnCheckpoint;
              result?: VerifyResult;
              usage?: ContextUsageInfo;
              beforeTokens?: number;
              afterTokens?: number;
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
            } else if (ev.type === 'file_applied' && ev.filePath) {
              const appliedPath = ev.filePath;
              const appliedContent = ev.content ?? '';
              setOpenTabs((prev) =>
                prev.map((t) =>
                  t.path === appliedPath
                    ? {
                        ...t,
                        content: appliedContent,
                        savedContent: appliedContent,
                      }
                    : t,
                ),
              );
              setPreviewRevision((r) => r + 1);
              loadWorkspace();
            } else if (ev.type === 'checkpoint_updated' && ev.checkpoint) {
              const cp = ev.checkpoint;
              const paths = cp.files.map((f) => f.path);
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? {
                        ...m,
                        checkpointId: cp.id,
                        checkpointFiles: paths,
                        checkpointRestored: Boolean(cp.restoredAt),
                      }
                    : m,
                ),
              );
            } else if (ev.type === 'verify_result' && ev.result) {
              const vr = ev.result;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId ? { ...m, verifyResult: vr } : m,
                ),
              );
            } else if (ev.type === 'context_usage' && ev.usage) {
              setServerContextUsage(ev.usage);
            } else if (ev.type === 'context_compacted') {
              showToast(
                `Auto-compacted older turns (${ev.beforeTokens ?? '?'} → ${ev.afterTokens ?? '?'} tokens).`,
              );
            } else if (ev.type === 'workspace_updated') {
              const info = (ev as unknown as { info?: WorkspaceInfo }).info;
              const tree = (ev as unknown as { tree?: FileNode[] }).tree;
              const prevRoot = workspaceInfoRef.current.rootPath;
              if (info) {
                setWorkspaceInfo(info);
                workspaceInfoRef.current = info;
                try {
                  localStorage.setItem(STORAGE_LAST_WORKSPACE_KEY, info.rootPath);
                } catch {
                  // ignore
                }
              }
              if (tree) setFileTree(tree);
              setPreviewRevision((r) => r + 1);
              if (info?.rootPath && info.rootPath !== prevRoot) {
                showToast(`Opened project: ${info.name}`);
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
                    cwd: workspaceInfoRef.current.rootPath,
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

  const handleClearSession = () => {
    if (isStreaming) return;
    setMessages([]);
    setServerContextUsage(null);
    try {
      localStorage.removeItem(STORAGE_SESSION_KEY);
    } catch {
      // Ignore
    }
    showToast('Cleared active conversation.');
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
              { id: 'git', label: 'Git' },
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

      {/* Non-blocking GitHub Release Update Prompt */}
      {updateInfo?.updateAvailable && !updatePromptDismissed && (
        <div className="shrink-0 px-5 py-2 border-b border-[var(--fc-border)] bg-[var(--fc-elevated)] flex items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <Download className="w-3.5 h-3.5 text-[var(--fc-accent)] shrink-0" />
            <span className="font-medium text-[var(--fc-text)] whitespace-nowrap shrink-0">
              New ForgeCode Local build available
            </span>
            <span className="font-mono tabular-nums text-[var(--fc-muted)] truncate">
              {[
                `v${updateInfo.latestVersion || updateInfo.currentVersion}`,
                updateInfo.assetName,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowUpdateModal(true)}
              className="px-2.5 py-1 rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:border-[var(--fc-accent)] transition-colors whitespace-nowrap shrink-0"
            >
              Details
            </button>
            {updateInfo.isDesktop && (
              <button
                type="button"
                onClick={handleInstallAppUpdate}
                disabled={isInstallingUpdate}
                className="px-3 py-1 rounded font-medium bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 disabled:opacity-50 transition-opacity whitespace-nowrap shrink-0"
              >
                {isInstallingUpdate ? 'Installing Update...' : 'Update & Restart'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setUpdatePromptDismissed(true)}
              title="Dismiss update notification"
              className="p-1 text-[var(--fc-muted)] hover:text-[var(--fc-text)] transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Main Three-Pane Desktop IDE */}
      <div className="flex-1 flex min-h-0">
        <FileSidebar
          workspaceName={workspaceInfo.name}
          workspaceRoot={workspaceInfo.rootPath}
          hasWorkspace={workspaceInfo.hasWorkspace}
          tree={fileTree}
          activeFilePath={activeTabPath}
          vectorStats={vectorStats}
          isIndexing={isIndexing}
          onSelectFile={(p) => openFile(p)}
          onCreateFile={handleCreateFile}
          onDeleteFile={handleDeleteFile}
          onOpenWorkspacePath={handleOpenWorkspacePath}
          onIndexWorkspace={handleIndexWorkspace}
          onSearchVectors={handleSearchVectors}
          onSearchWorkspace={handleSearchWorkspace}
          onReplaceWorkspace={handleReplaceWorkspace}
          onOpenFileAtLine={(p, line) => openFile(p, line)}
          appVersion={updateInfo?.currentVersion || '0.1.0'}
          updateInfo={updateInfo}
          isCheckingUpdates={isCheckingUpdates}
          onCheckUpdates={() => checkForUpdates(false)}
          onOpenUpdateModal={() => setShowUpdateModal(true)}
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

          {centerView === 'git' && (
            <GitPane
              hasWorkspace={workspaceInfo.hasWorkspace}
              ollamaUrl={ollamaUrl}
              selectedModel={selectedModel}
              onWorkspaceFilesChanged={() => {
                void loadWorkspace();
                for (const tab of openTabsRef.current) {
                  void reloadOpenFile(tab.path);
                }
                setPreviewRevision((r) => r + 1);
              }}
              onOpenFile={(p) => openFile(p)}
            />
          )}

          {centerView === 'terminal' && (
            <TerminalPane
              workspaceRoot={workspaceInfo.rootPath}
              proposals={terminalProposals}
              entries={terminalHistory}
              backgroundProcesses={backgroundProcesses}
              isRunning={isRunningCommand}
              onRunCommand={handleRunTerminalCommand}
              onStopCommand={handleStopTerminalCommand}
              onSendStdin={handleSendTerminalStdin}
              onRunBackgroundProcess={handleRunBackgroundProcess}
              onStopBackgroundProcess={handleStopBackgroundProcess}
              onClearBackgroundProcesses={handleClearBackgroundProcesses}
              onOpenPreviewUrl={(url) => {
                setExternalPreviewUrl(url);
                setCenterView('preview');
              }}
              onRejectProposal={handleRejectTerminalProposal}
              onClearHistory={() => setTerminalHistory([])}
            />
          )}

          {centerView === 'preview' && (
            <LivePreviewPane
              hasHtmlPreview={workspaceInfo.hasHtmlPreview}
              previewEntry={workspaceInfo.previewEntry}
              previewRevision={previewRevision}
              externalUrl={externalPreviewUrl}
              onClearExternalUrl={() => setExternalPreviewUrl(null)}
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
          useVectorRag={useVectorRag}
          onToggleVectorRag={() => setUseVectorRag((v) => !v)}
          permissionRules={permissionRules}
          onChangePermissionRules={setPermissionRules}
          autoVerify={autoVerify}
          onToggleAutoVerify={() => setAutoVerify((v) => !v)}
          verifyConfig={verifyConfig}
          onSaveCustomVerifyCommand={handleSaveCustomVerifyCommand}
          onRunManualVerify={handleRunManualVerify}
          isRunningVerify={isRunningVerify}
          projectRulesFile={workspaceInfo.projectRulesFile || null}
          fileTree={fileTree}
          activeFilePath={activeTabPath}
          messages={messages}
          isStreaming={isStreaming}
          sessions={sessions}
          activeSessionId={activeSessionId}
          onSelectSession={handleSelectSession}
          onCreateNewSession={handleCreateNewSession}
          onDeleteSession={handleDeleteSession}
          contextUsage={contextUsage}
          isCompacting={isCompacting}
          onCompactContext={handleCompactContext}
          onRestoreCheckpoint={handleRestoreCheckpoint}
          terminalProposals={terminalProposals}
          pendingTerminalCount={pendingTerminalCount}
          onApproveTerminalProposal={handleApproveTerminalProposal}
          onRejectTerminalProposal={handleRejectTerminalProposal}
          onAllowPrefixForProposal={handleAllowPrefixForProposal}
          onAlwaysAllowTerminal={handleAlwaysAllowTerminal}
          onRefreshOllama={() => refreshOllama(ollamaUrl)}
          onSendPrompt={handleSendPrompt}
          onStopStream={handleStopStream}
          onClearChat={handleClearSession}
          onOpenTerminalView={() => setCenterView('terminal')}
          onRunTerminalCommand={(cmd) => {
            handleRunTerminalCommand(cmd);
            setCenterView('terminal');
          }}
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

      {/* Update Confirmation Modal */}
      {showUpdateModal && updateInfo && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="update-dialog-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
        >
          <div className="w-full max-w-md rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <h2
                  id="update-dialog-title"
                  className="font-display text-base font-semibold text-[var(--fc-text)]"
                >
                  {updateInfo.releaseName || `ForgeCode Local v${updateInfo.latestVersion}`}
                </h2>
                <p className="text-xs font-mono tabular-nums text-[var(--fc-muted)]">
                  Installed v{updateInfo.currentVersion} · Available v{updateInfo.latestVersion}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowUpdateModal(false)}
                className="p-1 text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {updateInfo.assetName && (
              <p className="text-xs font-mono text-[var(--fc-muted)] break-all">
                Installer package: {updateInfo.assetName}
              </p>
            )}

            {updateInfo.releaseNotes && (
              <div className="max-h-40 overflow-y-auto p-3 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-canvas)] text-xs text-[var(--fc-text)] whitespace-pre-wrap">
                {updateInfo.releaseNotes}
              </div>
            )}

            {!updateInfo.isDesktop && (
              <p className="text-xs text-[var(--fc-muted)] leading-relaxed">
                You are currently viewing the web preview. Automatic silent installation runs inside the installed Windows ForgeCode Local application.
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  setShowUpdateModal(false);
                  setUpdatePromptDismissed(true);
                }}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] whitespace-nowrap"
              >
                Later
              </button>
              {updateInfo.isDesktop ? (
                <button
                  type="button"
                  onClick={handleInstallAppUpdate}
                  disabled={isInstallingUpdate || !updateInfo.downloadUrl}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 disabled:opacity-50 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  {isInstallingUpdate ? 'Downloading & Installing...' : 'Update & Restart Now'}
                </button>
              ) : (
                updateInfo.downloadUrl && (
                  <a
                    href={updateInfo.downloadUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] hover:opacity-90 whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download Setup (.exe)
                  </a>
                )
              )}
            </div>
          </div>
        </div>
      )}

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
