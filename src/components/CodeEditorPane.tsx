import { useEffect, useRef } from 'react';
import { FileCode2, Save, X } from 'lucide-react';
import type { OpenTab } from '../types/ide';

interface CodeEditorPaneProps {
  tabs: OpenTab[];
  activeTabPath: string | null;
  highlightLine: number | null;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onChangeContent: (path: string, content: string) => void;
  onSaveFile: (path: string) => void;
}

export function CodeEditorPane({
  tabs,
  activeTabPath,
  highlightLine,
  onSelectTab,
  onCloseTab,
  onChangeContent,
  onSaveFile,
}: CodeEditorPaneProps) {
  const activeTab = tabs.find((t) => t.path === activeTabPath) || null;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!highlightLine || !textareaRef.current || !activeTab) return;
    const lines = activeTab.content.split(/\r?\n/);
    let charOffset = 0;
    for (let i = 0; i < Math.min(highlightLine - 1, lines.length); i += 1) {
      charOffset += lines[i].length + 1;
    }
    textareaRef.current.focus();
    textareaRef.current.setSelectionRange(charOffset, charOffset);
    const lineHeight = 21;
    textareaRef.current.scrollTop = Math.max(0, (highlightLine - 4) * lineHeight);
  }, [highlightLine, activeTabPath]);

  const handleScroll = () => {
    if (textareaRef.current && gutterRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (activeTab) {
        onSaveFile(activeTab.path);
      }
    }
    if (e.key === 'Tab' && activeTab) {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next =
        activeTab.content.slice(0, start) + '  ' + activeTab.content.slice(end);
      onChangeContent(activeTab.path, next);
      requestAnimationFrame(() => {
        target.selectionStart = target.selectionEnd = start + 2;
      });
    }
  };

  if (tabs.length === 0 || !activeTab) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[var(--fc-canvas)]">
        <FileCode2 className="w-8 h-8 text-[var(--fc-muted)] mb-3" />
        <h2 className="text-base font-semibold text-[var(--fc-text)] mb-1">
          Select a file to edit offline
        </h2>
        <p className="text-xs text-[var(--fc-muted)] max-w-sm">
          Choose any file from the project sidebar, or ask the Claude Code agent on the right to inspect and refactor your workspace.
        </p>
      </div>
    );
  }

  const isDirty = activeTab.content !== activeTab.savedContent;
  const lineCount = activeTab.content.split(/\r?\n/).length;

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[var(--fc-canvas)]">
      {/* Open Tabs Bar */}
      <div className="flex items-center justify-between border-b border-[var(--fc-border)] bg-[var(--fc-surface)] px-2 overflow-x-auto">
        <div className="flex items-center min-w-0">
          {tabs.map((tab) => {
            const tabDirty = tab.content !== tab.savedContent;
            const selected = tab.path === activeTab.path;
            return (
              <div
                key={tab.path}
                className={`flex items-center gap-2 px-3 py-2 text-xs font-mono border-r border-[var(--fc-border)] shrink-0 ${
                  selected
                    ? 'bg-[var(--fc-canvas)] text-[var(--fc-text)]'
                    : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectTab(tab.path)}
                  className="flex items-center gap-1.5 whitespace-nowrap"
                >
                  <span>{tab.name}</span>
                  {tabDirty && (
                    <span className="text-[var(--fc-accent)]" title="Unsaved changes">
                      *
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onCloseTab(tab.path)}
                  aria-label={`Close ${tab.name}`}
                  className="text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex items-center gap-3 px-2 shrink-0">
          <span className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)]">
            {activeTab.path} · {lineCount} lines
          </span>
          <button
            type="button"
            onClick={() => onSaveFile(activeTab.path)}
            disabled={!isDirty}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-35 transition-opacity whitespace-nowrap shrink-0"
          >
            <Save className="w-3 h-3" />
            Save
          </button>
        </div>
      </div>

      {/* Line Gutter + Editor Area */}
      <div className="flex-1 flex min-h-0 relative overflow-hidden">
        <div
          ref={gutterRef}
          aria-hidden="true"
          style={{ fontSize: 'var(--fc-editor-font-size)', lineHeight: '21px' }}
          className="w-12 shrink-0 py-3 pr-2.5 text-right font-mono tabular-nums text-[var(--fc-muted)] bg-[var(--fc-surface)]/50 border-r border-[var(--fc-border)] select-none overflow-hidden"
        >
          {Array.from({ length: lineCount }, (_, idx) => {
            const ln = idx + 1;
            const highlighted = highlightLine === ln;
            return (
              <div
                key={ln}
                className={highlighted ? 'text-[var(--fc-accent)] font-semibold' : ''}
              >
                {ln}
              </div>
            );
          })}
        </div>

        <textarea
          ref={textareaRef}
          value={activeTab.content}
          onChange={(e) => onChangeContent(activeTab.path, e.target.value)}
          onScroll={handleScroll}
          onKeyDown={handleKeyDown}
          spellCheck={false}
          style={{ fontSize: 'var(--fc-editor-font-size)', lineHeight: '21px' }}
          className="code-input flex-1 w-full h-full p-3 bg-[var(--fc-canvas)] text-[var(--fc-text)] font-mono resize-none focus:outline-none overflow-auto whitespace-pre"
        />
      </div>
    </div>
  );
}
