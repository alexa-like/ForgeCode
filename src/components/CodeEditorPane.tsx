import { useEffect, useRef } from 'react';
import { EditorState, Compartment } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import {
  HighlightStyle,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { tags } from '@lezer/highlight';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { python } from '@codemirror/lang-python';
import { rust } from '@codemirror/lang-rust';
import { markdown } from '@codemirror/lang-markdown';
import { FileCode2, Save, Search, X } from 'lucide-react';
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

function getLanguageExtension(filePath: string) {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'ts':
      return javascript({ typescript: true, jsx: false });
    case 'tsx':
      return javascript({ typescript: true, jsx: true });
    case 'js':
    case 'mjs':
    case 'cjs':
      return javascript({ typescript: false, jsx: false });
    case 'jsx':
      return javascript({ typescript: false, jsx: true });
    case 'html':
    case 'htm':
    case 'svg':
      return html();
    case 'css':
    case 'scss':
      return css();
    case 'json':
    case 'jsonc':
      return json();
    case 'py':
      return python();
    case 'rs':
      return rust();
    case 'md':
    case 'mdx':
    case 'markdown':
      return markdown();
    default:
      return [];
  }
}

const forgeCodeEditorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--fc-canvas)',
    color: 'var(--fc-text)',
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: 'var(--fc-editor-font-size)',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    lineHeight: '1.6',
  },
  '.cm-content': {
    paddingTop: '10px',
    paddingBottom: '24px',
    caretColor: 'var(--fc-accent)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--fc-accent)',
    borderLeftWidth: '2px',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--fc-accent) 26%, transparent)',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--fc-elevated) 65%, transparent)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--fc-surface)',
    color: 'var(--fc-muted)',
    borderRight: '1px solid var(--fc-border)',
    fontVariantNumeric: 'tabular-nums',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    paddingLeft: '10px',
    paddingRight: '10px',
    minWidth: '42px',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--fc-elevated)',
    color: 'var(--fc-accent)',
    fontWeight: '600',
  },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--fc-accent) 22%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--fc-accent) 55%, transparent)',
  },
  '.cm-panels': {
    backgroundColor: 'var(--fc-surface)',
    color: 'var(--fc-text)',
    borderBottom: '1px solid var(--fc-border)',
  },
  '.cm-panels.cm-panels-top': {
    borderBottom: '1px solid var(--fc-border)',
  },
  '.cm-panel.cm-search': {
    padding: '8px 12px',
    display: 'flex',
    flexWrap: 'wrap',
    gap: '6px',
    alignItems: 'center',
    fontSize: '12px',
  },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': {
    fontFamily: '"DM Sans", sans-serif',
    fontSize: '12px',
    borderRadius: '6px',
    border: '1px solid var(--fc-border)',
    padding: '3px 8px',
  },
  '.cm-panel.cm-search input': {
    backgroundColor: 'var(--fc-canvas)',
    color: 'var(--fc-text)',
    outline: 'none',
  },
  '.cm-panel.cm-search input:focus': {
    borderColor: 'var(--fc-accent)',
  },
  '.cm-panel.cm-search button': {
    backgroundColor: 'var(--fc-elevated)',
    color: 'var(--fc-text)',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search button[name="close"]': {
    backgroundColor: 'transparent',
    border: 'none',
    color: 'var(--fc-muted)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--fc-accent) 28%, transparent)',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--fc-accent) 52%, transparent)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
});

const forgeCodeHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.moduleKeyword], color: 'var(--fc-syn-keyword)', fontWeight: '500' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--fc-syn-string)' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.labelName], color: 'var(--fc-syn-function)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: 'var(--fc-syn-comment)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName, tags.definition(tags.typeName)], color: 'var(--fc-syn-type)' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--fc-syn-keyword)' },
  { tag: [tags.attributeName, tags.propertyName], color: 'var(--fc-syn-function)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--fc-muted)' },
  { tag: [tags.heading], color: 'var(--fc-accent)', fontWeight: '600' },
  { tag: [tags.link, tags.url], color: 'var(--fc-syn-function)', textDecoration: 'underline' },
]);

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
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const stateCacheRef = useRef<Map<string, EditorState>>(new Map());
  const languageCompartmentRef = useRef(new Compartment());

  const activePathRef = useRef<string | null>(activeTabPath);
  const onChangeContentRef = useRef(onChangeContent);
  const onSaveFileRef = useRef(onSaveFile);
  const isApplyingExternalRef = useRef(false);

  activePathRef.current = activeTabPath;
  onChangeContentRef.current = onChangeContent;
  onSaveFileRef.current = onSaveFile;

  const createStateForTab = (tab: OpenTab): EditorState => {
    return EditorState.create({
      doc: tab.content,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        history(),
        indentOnInput(),
        bracketMatching(),
        search({ top: true }),
        syntaxHighlighting(forgeCodeHighlightStyle),
        forgeCodeEditorTheme,
        languageCompartmentRef.current.of(getLanguageExtension(tab.path)),
        keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              if (activePathRef.current) {
                onSaveFileRef.current(activePathRef.current);
              }
              return true;
            },
          },
          indentWithTab,
          ...searchKeymap,
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !isApplyingExternalRef.current && activePathRef.current) {
            onChangeContentRef.current(activePathRef.current, update.state.doc.toString());
          }
          if (activePathRef.current) {
            stateCacheRef.current.set(activePathRef.current, update.state);
          }
        }),
      ],
    });
  };

  // Prune closed tabs from per-file undo history cache
  useEffect(() => {
    const openSet = new Set(tabs.map((t) => t.path));
    for (const cachedPath of stateCacheRef.current.keys()) {
      if (!openSet.has(cachedPath)) {
        stateCacheRef.current.delete(cachedPath);
      }
    }
  }, [tabs]);

  // Mount / destroy / swap EditorView when activeTabPath changes
  useEffect(() => {
    if (!activeTab || !hostRef.current) {
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
      return;
    }

    let nextState = stateCacheRef.current.get(activeTab.path);
    if (!nextState) {
      nextState = createStateForTab(activeTab);
      stateCacheRef.current.set(activeTab.path, nextState);
    } else if (nextState.doc.toString() !== activeTab.content) {
      nextState = nextState.update({
        changes: { from: 0, to: nextState.doc.length, insert: activeTab.content },
      }).state;
      stateCacheRef.current.set(activeTab.path, nextState);
    }

    if (!viewRef.current) {
      viewRef.current = new EditorView({
        state: nextState,
        parent: hostRef.current,
      });
    } else {
      viewRef.current.setState(nextState);
    }
  }, [activeTabPath]);

  // Clean up EditorView on component unmount
  useEffect(() => {
    return () => {
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
    };
  }, []);

  // Sync external document updates (agent edits, checkpoint restore, watcher reload)
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !activeTab) return;
    const currentDoc = view.state.doc.toString();
    if (currentDoc !== activeTab.content) {
      isApplyingExternalRef.current = true;
      try {
        view.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: activeTab.content },
        });
      } finally {
        isApplyingExternalRef.current = false;
      }
    }
  }, [activeTab?.content, activeTabPath]);

  // Scroll & place cursor at highlightLine when requested
  useEffect(() => {
    const view = viewRef.current;
    if (!highlightLine || !view || !activeTab) return;
    const clampedLine = Math.max(1, Math.min(highlightLine, view.state.doc.lines));
    const lineInfo = view.state.doc.line(clampedLine);
    view.dispatch({
      selection: { anchor: lineInfo.from, head: lineInfo.from },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    });
    view.focus();
  }, [highlightLine, activeTabPath]);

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

        <div className="flex items-center gap-2.5 px-2 shrink-0">
          <span className="text-[11px] font-mono tabular-nums text-[var(--fc-muted)] hidden xl:inline">
            {activeTab.path} · {lineCount} lines
          </span>
          <button
            type="button"
            onClick={() => {
              if (viewRef.current) {
                openSearchPanel(viewRef.current);
                viewRef.current.focus();
              }
            }}
            title="Find and replace (Ctrl/Cmd+F)"
            className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-[var(--fc-border)] text-[var(--fc-muted)] hover:text-[var(--fc-text)] hover:bg-[var(--fc-elevated)] transition-colors whitespace-nowrap shrink-0"
          >
            <Search className="w-3 h-3" />
            Find
          </button>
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

      {/* CodeMirror 6 Host */}
      <div ref={hostRef} className="flex-1 min-h-0 overflow-hidden" />
    </div>
  );
}
