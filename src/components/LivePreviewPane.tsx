import { useEffect, useState } from 'react';
import { Eye, Monitor, RefreshCw, Smartphone, Tablet, Terminal } from 'lucide-react';
import { getApiBase, initApiBridge } from '../lib/api';

interface ConsoleEntry {
  id: string;
  level: 'log' | 'warn' | 'error';
  message: string;
  timestamp: string;
}

interface LivePreviewPaneProps {
  hasHtmlPreview: boolean;
  previewEntry: string | null;
  previewRevision: number;
  externalUrl?: string | null;
  onClearExternalUrl?: () => void;
  onRefresh: () => void;
}

export function LivePreviewPane({
  hasHtmlPreview,
  previewEntry,
  previewRevision,
  externalUrl,
  onClearExternalUrl,
  onRefresh,
}: LivePreviewPaneProps) {
  const [viewport, setViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [logs, setLogs] = useState<ConsoleEntry[]>([]);
  const [showConsole, setShowConsole] = useState(true);
  const [apiBase, setApiBase] = useState<string>(() => getApiBase());

  useEffect(() => {
    initApiBridge().then((base) => setApiBase(base));
  }, []);

  useEffect(() => {
    const handler = (ev: MessageEvent) => {
      if (ev.data && ev.data.source === 'forgecode-preview') {
        const now = new Date();
        const ts = now.toTimeString().slice(0, 8);
        setLogs((prev) => [
          ...prev.slice(-49),
          {
            id: `${Date.now()}-${Math.random()}`,
            level: ev.data.level || 'log',
            message: String(ev.data.message || ''),
            timestamp: ts,
          },
        ]);
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []);

  const safeExternalUrl =
    externalUrl && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(externalUrl)
      ? externalUrl
      : null;

  if (!safeExternalUrl && (!hasHtmlPreview || !previewEntry)) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[var(--fc-canvas)]">
        <Eye className="w-8 h-8 text-[var(--fc-muted)] mb-3" />
        <h2 className="text-base font-semibold text-[var(--fc-text)] mb-1">
          No HTML entry detected in this workspace
        </h2>
        <p className="text-xs text-[var(--fc-muted)] max-w-md">
          Add an <span className="font-mono text-[var(--fc-text)]">index.html</span> file at the project root (or in <span className="font-mono text-[var(--fc-text)]">public/</span> or <span className="font-mono text-[var(--fc-text)]">dist/</span>), or start a background dev server in PC Terminal.
        </p>
      </div>
    );
  }

  const frameWidth =
    viewport === 'desktop' ? '100%' : viewport === 'tablet' ? '768px' : '390px';
  const previewSrc =
    safeExternalUrl || `${apiBase}/api/preview/raw/${previewEntry}?rev=${previewRevision}`;

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[var(--fc-canvas)]">
      <div className="flex items-center justify-between gap-4 px-4 py-2 border-b border-[var(--fc-border)] bg-[var(--fc-surface)]">
        <div className="flex items-center gap-3 min-w-0">
          <span className="text-xs font-mono text-[var(--fc-muted)] truncate">
            {safeExternalUrl ? `Dev Server · ${safeExternalUrl}` : `Local Preview · ${previewEntry}`}
          </span>
          {safeExternalUrl && hasHtmlPreview && onClearExternalUrl && (
            <button
              type="button"
              onClick={onClearExternalUrl}
              className="text-[11px] text-[var(--fc-accent)] hover:underline whitespace-nowrap"
            >
              Use Static Entry
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 p-0.5 rounded-lg bg-[var(--fc-canvas)] border border-[var(--fc-border)]">
            <button
              type="button"
              onClick={() => setViewport('desktop')}
              title="Desktop width"
              className={`p-1.5 rounded ${
                viewport === 'desktop'
                  ? 'bg-[var(--fc-elevated)] text-[var(--fc-accent)]'
                  : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
              }`}
            >
              <Monitor className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewport('tablet')}
              title="Tablet width (768px)"
              className={`p-1.5 rounded ${
                viewport === 'tablet'
                  ? 'bg-[var(--fc-elevated)] text-[var(--fc-accent)]'
                  : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
              }`}
            >
              <Tablet className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewport('mobile')}
              title="Mobile width (390px)"
              className={`p-1.5 rounded ${
                viewport === 'mobile'
                  ? 'bg-[var(--fc-elevated)] text-[var(--fc-accent)]'
                  : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowConsole((v) => !v)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] whitespace-nowrap"
          >
            <Terminal className="w-3.5 h-3.5" />
            Console ({logs.length})
          </button>

          <button
            type="button"
            onClick={() => {
              setLogs([]);
              onRefresh();
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Reload
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 p-4 overflow-auto flex justify-center bg-[var(--fc-canvas)]">
        <iframe
          key={previewRevision}
          src={previewSrc}
          title="Local Workspace Live Preview"
          sandbox="allow-scripts allow-forms allow-modals"
          style={{ width: frameWidth }}
          className="h-full border border-[var(--fc-border)] rounded-lg bg-white transition-all"
        />
      </div>

      {showConsole && (
        <div className="h-36 shrink-0 border-t border-[var(--fc-border)] bg-[var(--fc-surface)] flex flex-col">
          <div className="flex items-center justify-between px-4 py-1.5 border-b border-[var(--fc-border)] text-xs text-[var(--fc-muted)]">
            <span>Preview Console Output</span>
            <button
              type="button"
              onClick={() => setLogs([])}
              className="hover:text-[var(--fc-text)]"
            >
              Clear
            </button>
          </div>
          <div className="flex-1 overflow-y-auto px-4 py-2 font-mono text-xs space-y-1">
            {logs.length === 0 ? (
              <p className="text-[var(--fc-muted)]">No console events logged yet.</p>
            ) : (
              logs.map((entry) => (
                <div
                  key={entry.id}
                  className={`flex items-start gap-2 ${
                    entry.level === 'error'
                      ? 'text-red-400'
                      : entry.level === 'warn'
                        ? 'text-amber-400'
                        : 'text-[var(--fc-text)]'
                  }`}
                >
                  <span className="text-[var(--fc-muted)] tabular-nums shrink-0">
                    {entry.timestamp}
                  </span>
                  <span className="break-all">{entry.message}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
