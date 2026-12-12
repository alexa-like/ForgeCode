import { useEffect, useRef, useState } from 'react';
import {
  Cpu,
  Database,
  Download,
  ExternalLink,
  FolderOpen,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { apiFetch, isTauriDesktop, pickNativeWorkspaceFolder } from '../lib/api';
import {
  formatAssetSize,
  getDirectInstallerHref,
  getSafeReleasePageUrl,
} from '../lib/updates';
import type {
  AppUpdateInfo,
  OllamaSamplingConfig,
  OllamaStatus,
  TerminalPermissionMode,
  TerminalPermissionRules,
  ThemePreset,
  ThemeTokens,
  VectorIndexStats,
} from '../types/ide';

export type SettingsTab = 'models' | 'autonomy' | 'workspace' | 'appearance';

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  onClose: () => void;

  // Models & Ollama
  ollamaUrl: string;
  onChangeOllamaUrl: (url: string) => void;
  ollamaStatus: OllamaStatus;
  selectedModel: string;
  onChangeModel: (model: string) => void;
  embeddingModel: string;
  onChangeEmbeddingModel: (model: string) => void;
  contextLength: number;
  onChangeContextLength: (ctx: number) => void;
  sampling: OllamaSamplingConfig;
  onChangeSampling: (next: OllamaSamplingConfig) => void;
  onResetSampling: () => void;
  isWarmingModel: boolean;
  warmedModel: string | null;
  onWarmupModel: () => void;
  onRefreshOllama: () => void;

  // Autonomy & Permissions
  autoApplyEdits: boolean;
  onToggleAutoApplyEdits: () => void;
  autoRunTerminal: boolean;
  onToggleAutoRunTerminal: () => void;
  useVectorRag: boolean;
  onToggleVectorRag: () => void;

  // Workspace & RAG & Updates
  workspaceRoot: string;
  workspaceName: string;
  hasWorkspace: boolean;
  onOpenWorkspacePath: (path: string) => void;
  vectorStats: VectorIndexStats;
  isIndexing: boolean;
  onIndexWorkspace: () => void;
  updateInfo: AppUpdateInfo | null;
  isCheckingUpdates: boolean;
  isInstallingUpdate: boolean;
  onCheckUpdates: () => void;
  onInstallAppUpdate: () => void;

  // Appearance & Themes
  activeTheme: ThemePreset;
  presets: ThemePreset[];
  onSelectPreset: (preset: ThemePreset) => void;
  onUpdateToken: (key: keyof ThemeTokens, value: string) => void;
  onUpdateFontSize: (size: number) => void;
  onToggleDarkMode: (isDark: boolean) => void;
  onSaveCustomTheme: (name: string) => void;
  onImportTheme: (theme: ThemePreset) => void;
  onResetThemeDefault: () => void;
}

const TOKEN_LABELS: Array<{ key: keyof ThemeTokens; label: string }> = [
  { key: 'canvas', label: 'Primary Canvas' },
  { key: 'surface', label: 'Panel Surface' },
  { key: 'elevated', label: 'Elevated Surface' },
  { key: 'border', label: 'Hairline Border' },
  { key: 'text', label: 'Primary Text' },
  { key: 'muted', label: 'Muted Text' },
  { key: 'accent', label: 'Primary Accent' },
  { key: 'accentFg', label: 'Accent Contrast Text' },
  { key: 'synKeyword', label: 'Syntax Keyword' },
  { key: 'synString', label: 'Syntax String' },
  { key: 'synFunction', label: 'Syntax Function' },
];

export function SettingsModal({
  open,
  initialTab = 'models',
  onClose,
  ollamaUrl,
  onChangeOllamaUrl,
  ollamaStatus,
  selectedModel,
  onChangeModel,
  embeddingModel,
  onChangeEmbeddingModel,
  contextLength,
  onChangeContextLength,
  sampling,
  onChangeSampling,
  onResetSampling,
  isWarmingModel,
  warmedModel,
  onWarmupModel,
  onRefreshOllama,
  autoApplyEdits,
  onToggleAutoApplyEdits,
  autoRunTerminal,
  onToggleAutoRunTerminal,
  useVectorRag,
  onToggleVectorRag,
  workspaceRoot,
  workspaceName,
  hasWorkspace,
  onOpenWorkspacePath,
  vectorStats,
  isIndexing,
  onIndexWorkspace,
  updateInfo,
  isCheckingUpdates,
  isInstallingUpdate,
  onCheckUpdates,
  onInstallAppUpdate,
  activeTheme,
  presets,
  onSelectPreset,
  onUpdateToken,
  onUpdateFontSize,
  onToggleDarkMode,
  onSaveCustomTheme,
  onImportTheme,
  onResetThemeDefault,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [workspaceDraft, setWorkspaceDraft] = useState(workspaceRoot);
  const [customThemeName, setCustomThemeName] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [permRules, setPermRules] = useState<TerminalPermissionRules>({
    mode: autoRunTerminal ? 'always' : 'rules',
    allowPrefixes: [],
    denyPrefixes: [],
  });
  const [newAllowPrefix, setNewAllowPrefix] = useState('');
  const [newDenyPrefix, setNewDenyPrefix] = useState('');
  const [savingPerms, setSavingPerms] = useState(false);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, open]);

  useEffect(() => {
    setWorkspaceDraft(workspaceRoot);
  }, [workspaceRoot, open]);

  useEffect(() => {
    if (!open) return;
    apiFetch('/api/permissions')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { rules?: TerminalPermissionRules } | null) => {
        if (data?.rules) {
          setPermRules(data.rules);
        }
      })
      .catch(() => {});
  }, [open]);

  if (!open) return null;

  const savePermissions = async (nextRules: TerminalPermissionRules) => {
    setPermRules(nextRules);
    setSavingPerms(true);
    try {
      const res = await apiFetch('/api/permissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules: nextRules }),
      });
      if (res.ok) {
        const data = (await res.json()) as { rules?: TerminalPermissionRules };
        if (data.rules) setPermRules(data.rules);
      }
    } finally {
      setSavingPerms(false);
    }
  };

  const handlePermissionModeChange = (mode: TerminalPermissionMode) => {
    savePermissions({ ...permRules, mode });
  };

  const handleAddAllowPrefix = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newAllowPrefix.trim();
    if (!clean) return;
    const next = Array.from(new Set([...permRules.allowPrefixes, clean]));
    setNewAllowPrefix('');
    savePermissions({ ...permRules, allowPrefixes: next });
  };

  const handleAddDenyPrefix = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newDenyPrefix.trim();
    if (!clean) return;
    const next = Array.from(new Set([...permRules.denyPrefixes, clean]));
    setNewDenyPrefix('');
    savePermissions({ ...permRules, denyPrefixes: next });
  };

  const handlePickNativeFolder = async () => {
    if (isTauriDesktop()) {
      const chosen = await pickNativeWorkspaceFolder();
      if (chosen) {
        onOpenWorkspacePath(chosen);
        setWorkspaceDraft(chosen);
      }
    }
  };

  const handleExportTheme = () => {
    const blob = new Blob([JSON.stringify(activeTheme, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeTheme.id || 'forgecode-theme'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportThemeFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw) as ThemePreset;
      if (!parsed.tokens || !parsed.tokens.canvas || !parsed.tokens.accent) {
        throw new Error('Invalid ForgeCode theme JSON.');
      }
      onImportTheme({
        ...parsed,
        id: parsed.id || `imported-${Date.now()}`,
        name: parsed.name || 'Imported Theme',
      });
      setImportError(null);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to import theme JSON.');
    } finally {
      e.target.value = '';
    }
  };

  const categories: Array<{ id: SettingsTab; label: string; icon: typeof Cpu }> = [
    { id: 'models', label: 'Models & Ollama', icon: Cpu },
    { id: 'autonomy', label: 'Autonomy & Safety', icon: ShieldCheck },
    { id: 'workspace', label: 'Workspace & RAG', icon: Database },
    { id: 'appearance', label: 'Appearance', icon: Palette },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
    >
      <div className="w-full max-w-4xl h-[640px] max-h-[88vh] rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] flex overflow-hidden shadow-2xl">
        {/* Left Category Rail */}
        <nav className="w-52 shrink-0 border-r border-[var(--fc-border)] bg-[var(--fc-canvas)] p-3 flex flex-col justify-between">
          <div className="space-y-4">
            <div className="px-2 pt-1">
              <h2 className="font-display text-sm font-semibold text-[var(--fc-text)]">
                Settings
              </h2>
              <p className="text-[11px] text-[var(--fc-muted)]">
                Local runtime &amp; preferences
              </p>
            </div>

            <div className="space-y-1">
              {categories.map((cat) => {
                const Icon = cat.icon;
                const active = activeTab === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setActiveTab(cat.id)}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                        : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]/50'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5 shrink-0" />
                    <span>{cat.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="px-2 py-1 text-[11px] font-mono tabular-nums text-[var(--fc-muted)]">
            ForgeCode v{updateInfo?.currentVersion || '0.1.0'}
          </div>
        </nav>

        {/* Right Detail Panel */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <div className="flex items-center justify-between px-6 py-4 border-b border-[var(--fc-border)] shrink-0">
            <h3 className="font-display text-sm font-semibold text-[var(--fc-text)]">
              {categories.find((c) => c.id === activeTab)?.label}
            </h3>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Settings"
              className="p-1.5 rounded-lg border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-6 space-y-6">
            {/* TAB 1: MODELS & OLLAMA */}
            {activeTab === 'models' && (
              <>
                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                        Local Ollama Server
                      </h4>
                      <p className="text-xs text-[var(--fc-muted)]">
                        {ollamaStatus.connected
                          ? `Connected · ${ollamaStatus.models.length} local models available${
                              warmedModel === selectedModel ? ' · Model loaded in VRAM' : ''
                            }`
                          : 'Disconnected · Start Ollama daemon locally'}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={onRefreshOllama}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors whitespace-nowrap"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Refresh
                      </button>
                      <button
                        type="button"
                        onClick={onWarmupModel}
                        disabled={!ollamaStatus.connected || isWarmingModel}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-45 whitespace-nowrap"
                      >
                        <Zap className="w-3.5 h-3.5" />
                        {isWarmingModel ? 'Loading VRAM...' : 'Preload Model'}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="block text-xs text-[var(--fc-muted)]">
                      Endpoint URL (ANTHROPIC_BASE_URL)
                    </label>
                    <input
                      type="text"
                      value={ollamaUrl}
                      onChange={(e) => onChangeOllamaUrl(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-muted)]"
                    />
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div className="space-y-1.5">
                      <label className="block text-xs text-[var(--fc-muted)]">Coder Model</label>
                      {ollamaStatus.models.length > 0 ? (
                        <select
                          value={selectedModel}
                          onChange={(e) => onChangeModel(e.target.value)}
                          className="w-full px-3 py-2 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)]"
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
                          className="w-full px-3 py-2 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)]"
                        />
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <label className="block text-xs text-[var(--fc-muted)]">
                        Embedding Model
                      </label>
                      <input
                        type="text"
                        value={embeddingModel}
                        onChange={(e) => onChangeEmbeddingModel(e.target.value)}
                        className="w-full px-3 py-2 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)]"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label className="block text-xs text-[var(--fc-muted)]">
                        Context Window
                      </label>
                      <select
                        value={contextLength}
                        onChange={(e) => onChangeContextLength(Number(e.target.value))}
                        className="w-full px-3 py-2 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-text)]"
                      >
                        <option value={8192}>8k · Fastest</option>
                        <option value={16384}>16k · Balanced</option>
                        <option value={32768}>32k · Deep</option>
                        <option value={64000}>64k · Max</option>
                      </select>
                    </div>
                  </div>
                </section>

                <section className="pt-5 border-t border-[var(--fc-border)] space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                        Sampling Parameters
                      </h4>
                      <p className="text-xs text-[var(--fc-muted)]">
                        Controls determinism and token diversity during autonomous tool calls.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={onResetSampling}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Reset Defaults
                    </button>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-[var(--fc-muted)]">Temperature</span>
                        <span className="font-mono tabular-nums text-[var(--fc-text)]">
                          {sampling.temperature.toFixed(2)}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1.5}
                        step={0.05}
                        value={sampling.temperature}
                        onChange={(e) =>
                          onChangeSampling({ ...sampling, temperature: Number(e.target.value) })
                        }
                        className="w-full accent-[var(--fc-accent)] cursor-pointer"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-[var(--fc-muted)]">Top P</span>
                        <span className="font-mono tabular-nums text-[var(--fc-text)]">
                          {sampling.topP.toFixed(2)}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.1}
                        max={1.0}
                        step={0.05}
                        value={sampling.topP}
                        onChange={(e) =>
                          onChangeSampling({ ...sampling, topP: Number(e.target.value) })
                        }
                        className="w-full accent-[var(--fc-accent)] cursor-pointer"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-[var(--fc-muted)]">Repeat Penalty</span>
                        <span className="font-mono tabular-nums text-[var(--fc-text)]">
                          {sampling.repeatPenalty.toFixed(2)}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.8}
                        max={1.5}
                        step={0.05}
                        value={sampling.repeatPenalty}
                        onChange={(e) =>
                          onChangeSampling({ ...sampling, repeatPenalty: Number(e.target.value) })
                        }
                        className="w-full accent-[var(--fc-accent)] cursor-pointer"
                      />
                    </div>
                  </div>
                </section>

                <section className="pt-5 border-t border-[var(--fc-border)] space-y-1.5">
                  <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                    Windows Persistent 64k Context Environment
                  </h4>
                  <code className="block px-3 py-2 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-xs text-[var(--fc-muted)]">
                    setx OLLAMA_CONTEXT_LENGTH 64000
                  </code>
                </section>
              </>
            )}

            {/* TAB 2: AUTONOMY & SAFETY */}
            {activeTab === 'autonomy' && (
              <>
                <section className="space-y-3">
                  <div>
                    <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                      Autonomous Execution Gates
                    </h4>
                    <p className="text-xs text-[var(--fc-muted)]">
                      Choose whether the Claude Agent SDK executes disk edits and commands automatically or queues them for approval.
                    </p>
                  </div>

                  <div className="divide-y divide-[var(--fc-border)] rounded-lg border border-[var(--fc-border)] bg-[var(--fc-canvas)]">
                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <div>
                        <p className="text-xs font-medium text-[var(--fc-text)]">
                          File Mutations (Edits &amp; Creations)
                        </p>
                        <p className="text-[11px] text-[var(--fc-muted)]">
                          {autoApplyEdits
                            ? 'Writes created and modified files directly to your workspace.'
                            : 'Queues proposed edits inside the Diff Review tab.'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={onToggleAutoApplyEdits}
                        className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                          autoApplyEdits
                            ? 'bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] border-transparent'
                            : 'border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                        }`}
                      >
                        {autoApplyEdits ? 'Always Allow' : 'Diff Gate'}
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <div>
                        <p className="text-xs font-medium text-[var(--fc-text)]">
                          PC Terminal Execution
                        </p>
                        <p className="text-[11px] text-[var(--fc-muted)]">
                          {autoRunTerminal
                            ? 'Automatically runs agent build, install, and test commands.'
                            : 'Requires manual confirmation in PC Terminal before running.'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={onToggleAutoRunTerminal}
                        className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                          autoRunTerminal
                            ? 'bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] border-transparent'
                            : 'border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                        }`}
                      >
                        {autoRunTerminal ? 'Always Allow' : 'Manual Gate'}
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-4 px-4 py-3">
                      <div>
                        <p className="text-xs font-medium text-[var(--fc-text)]">
                          LanceDB Semantic Code Context (RAG)
                        </p>
                        <p className="text-[11px] text-[var(--fc-muted)]">
                          Injects relevant local file chunks into agent prompts automatically.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={onToggleVectorRag}
                        className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                          useVectorRag
                            ? 'bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] border-transparent'
                            : 'border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                        }`}
                      >
                        {useVectorRag ? 'Enabled' : 'Disabled'}
                      </button>
                    </div>
                  </div>
                </section>

                <section className="pt-5 border-t border-[var(--fc-border)] space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                        Terminal Command Policy
                      </h4>
                      <p className="text-xs text-[var(--fc-muted)]">
                        Workspace permission policy synced with backend rules{savingPerms ? ' · Saving...' : ''}.
                      </p>
                    </div>
                    <div className="flex items-center gap-1 p-1 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)]">
                      {(
                        [
                          { id: 'always', label: 'Always Allow' },
                          { id: 'rules', label: 'Smart Rules' },
                          { id: 'ask', label: 'Ask Every Time' },
                        ] as Array<{ id: TerminalPermissionMode; label: string }>
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => handlePermissionModeChange(opt.id)}
                          className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                            permRules.mode === opt.id
                              ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                              : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <label className="block text-xs font-medium text-[var(--fc-text)]">
                        Allowed Command Prefixes
                      </label>
                      <form onSubmit={handleAddAllowPrefix} className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={newAllowPrefix}
                          onChange={(e) => setNewAllowPrefix(e.target.value)}
                          placeholder="e.g. npm run dev"
                          className="flex-1 px-2.5 py-1.5 text-xs font-mono rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none"
                        />
                        <button
                          type="submit"
                          aria-label="Add allowed prefix"
                          className="p-1.5 rounded-lg border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </form>
                      <div className="max-h-36 overflow-y-auto space-y-1 pr-1">
                        {permRules.allowPrefixes.map((rule) => (
                          <div
                            key={rule}
                            className="flex items-center justify-between px-2.5 py-1 rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-[11px] text-[var(--fc-text)]"
                          >
                            <span className="truncate">{rule}</span>
                            <button
                              type="button"
                              onClick={() =>
                                savePermissions({
                                  ...permRules,
                                  allowPrefixes: permRules.allowPrefixes.filter((r) => r !== rule),
                                })
                              }
                              className="text-[var(--fc-muted)] hover:text-red-400"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <label className="block text-xs font-medium text-[var(--fc-text)]">
                        Blocked Command Prefixes
                      </label>
                      <form onSubmit={handleAddDenyPrefix} className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={newDenyPrefix}
                          onChange={(e) => setNewDenyPrefix(e.target.value)}
                          placeholder="e.g. rm -rf"
                          className="flex-1 px-2.5 py-1.5 text-xs font-mono rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none"
                        />
                        <button
                          type="submit"
                          aria-label="Add blocked prefix"
                          className="p-1.5 rounded-lg border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                      </form>
                      <div className="max-h-36 overflow-y-auto space-y-1 pr-1">
                        {permRules.denyPrefixes.map((rule) => (
                          <div
                            key={rule}
                            className="flex items-center justify-between px-2.5 py-1 rounded bg-[var(--fc-canvas)] border border-[var(--fc-border)] font-mono text-[11px] text-[var(--fc-text)]"
                          >
                            <span className="truncate">{rule}</span>
                            <button
                              type="button"
                              onClick={() =>
                                savePermissions({
                                  ...permRules,
                                  denyPrefixes: permRules.denyPrefixes.filter((r) => r !== rule),
                                })
                              }
                              className="text-[var(--fc-muted)] hover:text-red-400"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>
              </>
            )}

            {/* TAB 3: WORKSPACE & RAG */}
            {activeTab === 'workspace' && (
              <>
                <section className="space-y-3">
                  <div>
                    <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                      Active Project Directory
                    </h4>
                    <p className="text-xs text-[var(--fc-muted)]">
                      Current workspace: {hasWorkspace ? workspaceName : 'No folder open'}
                    </p>
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (workspaceDraft.trim()) onOpenWorkspacePath(workspaceDraft.trim());
                    }}
                    className="flex items-center gap-2"
                  >
                    <input
                      type="text"
                      value={workspaceDraft}
                      onChange={(e) => setWorkspaceDraft(e.target.value)}
                      placeholder="C:\\Projects\\my-app"
                      className="flex-1 px-3 py-2 text-xs font-mono rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none"
                    />
                    {isTauriDesktop() && (
                      <button
                        type="button"
                        onClick={handlePickNativeFolder}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] whitespace-nowrap"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                        Browse
                      </button>
                    )}
                    <button
                      type="submit"
                      className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] whitespace-nowrap"
                    >
                      Open Path
                    </button>
                  </form>
                </section>

                <section className="pt-5 border-t border-[var(--fc-border)] space-y-3">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                        Embedded LanceDB Vector Store
                      </h4>
                      <p className="text-xs font-mono tabular-nums text-[var(--fc-muted)]">
                        {vectorStats.indexed
                          ? `${vectorStats.fileCount} files · ${vectorStats.chunkCount} chunks · ${
                              vectorStats.embeddingMode === 'ollama'
                                ? vectorStats.embeddingModel
                                : 'local lexical vectors'
                            }`
                          : 'Workspace not indexed yet'}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={onIndexWorkspace}
                      disabled={isIndexing || !hasWorkspace}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-45 whitespace-nowrap"
                    >
                      <Database className="w-3.5 h-3.5" />
                      {isIndexing ? 'Indexing...' : 'Rebuild Index'}
                    </button>
                  </div>
                </section>

                <section className="pt-5 border-t border-[var(--fc-border)] space-y-3">
                  {(() => {
                    const directInstallerHref = getDirectInstallerHref(updateInfo);
                    const releasePageUrl = getSafeReleasePageUrl(updateInfo);
                    const assetSizeLabel = formatAssetSize(updateInfo?.assetSize);
                    return (
                      <>
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 space-y-0.5">
                            <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                              Application Updates &amp; Downloads
                            </h4>
                            <p className="text-xs font-mono tabular-nums text-[var(--fc-muted)]">
                              Installed v{updateInfo?.currentVersion || '0.1.0'}
                              {updateInfo?.latestVersion
                                ? ` · Latest v${updateInfo.latestVersion}`
                                : ''}
                              {updateInfo?.assetName ? ` · ${updateInfo.assetName}` : ''}
                              {assetSizeLabel ? ` (${assetSizeLabel})` : ''}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={onCheckUpdates}
                              disabled={isCheckingUpdates}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] disabled:opacity-50 whitespace-nowrap shrink-0"
                            >
                              <RefreshCw
                                className={`w-3.5 h-3.5 ${isCheckingUpdates ? 'animate-spin' : ''}`}
                              />
                              <span>{isCheckingUpdates ? 'Checking...' : 'Check Updates'}</span>
                            </button>

                            {updateInfo?.updateAvailable && updateInfo.isDesktop && (
                              <button
                                type="button"
                                onClick={onInstallAppUpdate}
                                disabled={isInstallingUpdate}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-50 whitespace-nowrap shrink-0"
                              >
                                <Download className="w-3.5 h-3.5" />
                                <span>
                                  {isInstallingUpdate ? 'Installing...' : 'Update & Restart'}
                                </span>
                              </button>
                            )}

                            {directInstallerHref && (
                              <a
                                href={directInstallerHref}
                                download={updateInfo?.assetName || 'ForgeCode-Setup.exe'}
                                rel="noopener noreferrer"
                                target={updateInfo?.isDesktop ? '_blank' : undefined}
                                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                                  updateInfo?.updateAvailable && !updateInfo.isDesktop
                                    ? 'bg-[var(--fc-accent)] text-[var(--fc-accent-fg)]'
                                    : 'border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]'
                                }`}
                              >
                                <Download className="w-3.5 h-3.5" />
                                <span>
                                  {updateInfo?.updateAvailable && updateInfo.latestVersion
                                    ? `Download v${updateInfo.latestVersion}`
                                    : 'Download Installer'}
                                </span>
                              </a>
                            )}

                            <a
                              href={releasePageUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors whitespace-nowrap shrink-0"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                              <span>GitHub Releases</span>
                            </a>
                          </div>
                        </div>

                        {updateInfo?.error && (
                          <div className="p-2.5 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-xs text-[var(--fc-muted)]">
                            {updateInfo.error}
                          </div>
                        )}

                        {updateInfo?.releaseNotes && (
                          <div className="max-h-32 overflow-y-auto p-3 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-xs text-[var(--fc-muted)] whitespace-pre-wrap">
                            {updateInfo.releaseNotes}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </section>
              </>
            )}

            {/* TAB 4: APPEARANCE */}
            {activeTab === 'appearance' && (
              <>
                <section className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h4 className="text-xs font-semibold text-[var(--fc-text)]">Theme Presets</h4>
                    <button
                      type="button"
                      onClick={onResetThemeDefault}
                      className="inline-flex items-center gap-1 text-xs text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Reset Default
                    </button>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    {presets.map((preset) => {
                      const selected = preset.id === activeTheme.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => onSelectPreset(preset)}
                          className={`p-3 rounded-lg border text-left transition-colors ${
                            selected
                              ? 'border-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                              : 'border-[var(--fc-border)] bg-[var(--fc-canvas)] hover:border-[var(--fc-muted)]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 mb-2">
                            <span className="text-xs font-medium text-[var(--fc-text)] truncate">
                              {preset.name}
                            </span>
                            <span
                              className="w-3 h-3 rounded border border-white/20 shrink-0"
                              style={{ backgroundColor: preset.tokens.accent }}
                            />
                          </div>
                          <div className="flex items-center gap-1">
                            {[preset.tokens.canvas, preset.tokens.surface, preset.tokens.border].map(
                              (swatch, i) => (
                                <span
                                  key={i}
                                  className="h-1.5 flex-1 rounded-sm"
                                  style={{ backgroundColor: swatch }}
                                />
                              ),
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>

                <section className="pt-5 border-t border-[var(--fc-border)] space-y-4">
                  <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                    Color Polarity &amp; Editor Font
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
                    <div className="flex items-center justify-between gap-4">
                      <span className="text-xs text-[var(--fc-muted)]">Polarity</span>
                      <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)]">
                        <button
                          type="button"
                          onClick={() => onToggleDarkMode(true)}
                          className={`px-3 py-1 text-xs rounded ${
                            activeTheme.isDark
                              ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                              : 'text-[var(--fc-muted)]'
                          }`}
                        >
                          Dark
                        </button>
                        <button
                          type="button"
                          onClick={() => onToggleDarkMode(false)}
                          className={`px-3 py-1 text-xs rounded ${
                            !activeTheme.isDark
                              ? 'bg-[var(--fc-elevated)] text-[var(--fc-text)]'
                              : 'text-[var(--fc-muted)]'
                          }`}
                        >
                          Light
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-[var(--fc-muted)]">Code Font Size</span>
                        <span className="font-mono tabular-nums text-[var(--fc-text)]">
                          {activeTheme.editorFontSize}px
                        </span>
                      </div>
                      <input
                        type="range"
                        min={11}
                        max={18}
                        step={1}
                        value={activeTheme.editorFontSize}
                        onChange={(e) => onUpdateFontSize(Number(e.target.value))}
                        className="w-full accent-[var(--fc-accent)] cursor-pointer"
                      />
                    </div>
                  </div>
                </section>

                <section className="pt-5 border-t border-[var(--fc-border)] space-y-3">
                  <h4 className="text-xs font-semibold text-[var(--fc-text)]">Color Tokens</h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {TOKEN_LABELS.map(({ key, label }) => (
                      <label
                        key={key}
                        className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] cursor-pointer"
                      >
                        <span className="text-xs text-[var(--fc-text)]">{label}</span>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-mono text-[var(--fc-muted)]">
                            {activeTheme.tokens[key]}
                          </span>
                          <input
                            type="color"
                            value={activeTheme.tokens[key]}
                            onChange={(e) => onUpdateToken(key, e.target.value)}
                            className="w-5 h-5 rounded border-0 bg-transparent cursor-pointer"
                          />
                        </div>
                      </label>
                    ))}
                  </div>
                </section>

                <section className="pt-5 border-t border-[var(--fc-border)] space-y-3">
                  <h4 className="text-xs font-semibold text-[var(--fc-text)]">
                    Save &amp; Import Themes
                  </h4>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!customThemeName.trim()) return;
                      onSaveCustomTheme(customThemeName.trim());
                      setCustomThemeName('');
                    }}
                    className="flex items-center gap-2"
                  >
                    <input
                      type="text"
                      value={customThemeName}
                      onChange={(e) => setCustomThemeName(e.target.value)}
                      placeholder="Custom preset name"
                      className="flex-1 px-3 py-2 text-xs rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={!customThemeName.trim()}
                      className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-40 whitespace-nowrap"
                    >
                      Save Preset
                    </button>
                  </form>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleExportTheme}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Export JSON
                    </button>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      Import JSON
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="application/json,.json"
                      onChange={handleImportThemeFile}
                      className="hidden"
                    />
                  </div>
                  {importError && <p className="text-xs text-red-400">{importError}</p>}
                </section>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
