import { useRef, useState } from 'react';
import { Download, Palette, RotateCcw, Upload, X } from 'lucide-react';
import type { ThemePreset, ThemeTokens } from '../types/ide';

interface ThemeCustomizerDrawerProps {
  open: boolean;
  activeTheme: ThemePreset;
  presets: ThemePreset[];
  onClose: () => void;
  onSelectPreset: (preset: ThemePreset) => void;
  onUpdateToken: (key: keyof ThemeTokens, value: string) => void;
  onUpdateFontSize: (size: number) => void;
  onToggleDarkMode: (isDark: boolean) => void;
  onSaveCustomTheme: (name: string) => void;
  onImportTheme: (theme: ThemePreset) => void;
  onResetDefault: () => void;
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

export function ThemeCustomizerDrawer({
  open,
  activeTheme,
  presets,
  onClose,
  onSelectPreset,
  onUpdateToken,
  onUpdateFontSize,
  onToggleDarkMode,
  onSaveCustomTheme,
  onImportTheme,
  onResetDefault,
}: ThemeCustomizerDrawerProps) {
  const [customName, setCustomName] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  if (!open) return null;

  const handleExport = () => {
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

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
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

  const handleSaveSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customName.trim()) return;
    onSaveCustomTheme(customName.trim());
    setCustomName('');
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50">
      <div className="w-full max-w-md h-full bg-[var(--fc-surface)] border-l border-[var(--fc-border)] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--fc-border)]">
          <div className="flex items-center gap-2">
            <Palette className="w-4 h-4 text-[var(--fc-accent)]" />
            <h2 className="text-sm font-semibold text-[var(--fc-text)]">
              Theme Studio
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Theme Studio"
            className="p-1.5 rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {/* Built-in & Custom Presets */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[var(--fc-text)]">Theme Presets</h3>
              <button
                type="button"
                onClick={onResetDefault}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
              >
                <RotateCcw className="w-3 h-3" />
                Reset Default
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {presets.map((preset) => {
                const selected = preset.id === activeTheme.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => onSelectPreset(preset)}
                    className={`p-2.5 rounded-lg border text-left transition-colors ${
                      selected
                        ? 'border-[var(--fc-accent)] bg-[var(--fc-elevated)]'
                        : 'border-[var(--fc-border)] bg-[var(--fc-canvas)] hover:border-[var(--fc-muted)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="text-xs font-medium text-[var(--fc-text)] truncate">
                        {preset.name}
                      </span>
                      <span
                        className="w-3.5 h-3.5 rounded border border-white/20 shrink-0"
                        style={{ backgroundColor: preset.tokens.accent }}
                      />
                    </div>
                    <div className="flex items-center gap-1">
                      {[preset.tokens.canvas, preset.tokens.surface, preset.tokens.border].map(
                        (swatch, i) => (
                          <span
                            key={i}
                            className="h-2 flex-1 rounded-sm"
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

          {/* Typography & Polarity */}
          <section className="space-y-3 pt-4 border-t border-[var(--fc-border)]">
            <h3 className="text-xs font-semibold text-[var(--fc-text)]">Editor Typography & Mode</h3>
            <div className="flex items-center justify-between gap-4">
              <span className="text-xs text-[var(--fc-muted)]">Color Polarity</span>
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
                className="w-full accent-[var(--fc-accent)]"
              />
            </div>
          </section>

          {/* Live Color Token Pickers */}
          <section className="space-y-2.5 pt-4 border-t border-[var(--fc-border)]">
            <h3 className="text-xs font-semibold text-[var(--fc-text)]">Live Color Tokens</h3>
            <div className="grid grid-cols-1 gap-2">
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
                      className="w-6 h-6 rounded border-0 bg-transparent cursor-pointer"
                    />
                  </div>
                </label>
              ))}
            </div>
          </section>

          {/* Save & JSON Import/Export */}
          <section className="space-y-3 pt-4 border-t border-[var(--fc-border)]">
            <h3 className="text-xs font-semibold text-[var(--fc-text)]">Save & Share Themes Locally</h3>
            <form onSubmit={handleSaveSubmit} className="flex items-center gap-2">
              <input
                type="text"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="My Custom Theme"
                className="flex-1 px-3 py-2 text-xs rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
              />
              <button
                type="submit"
                disabled={!customName.trim()}
                className="px-3 py-2 text-xs font-medium rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-40 whitespace-nowrap"
              >
                Save Preset
              </button>
            </form>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={handleExport}
                className="inline-flex items-center justify-center gap-1.5 py-2 px-3 text-xs font-medium rounded-lg border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
              >
                <Download className="w-3.5 h-3.5" />
                Export JSON
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-1.5 py-2 px-3 text-xs font-medium rounded-lg border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-elevated)]"
              >
                <Upload className="w-3.5 h-3.5" />
                Import JSON
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                onChange={handleImportFile}
                className="hidden"
              />
            </div>

            {importError && <p className="text-xs text-red-400">{importError}</p>}
          </section>
        </div>
      </div>
    </div>
  );
}
