import { useState } from 'react';
import { ArrowUpRight, Database, RefreshCw, Search } from 'lucide-react';
import type { VectorChunkHit, VectorIndexStats } from '../types/ide';

interface VectorIndexPaneProps {
  stats: VectorIndexStats;
  isIndexing: boolean;
  onIndexWorkspace: () => void;
  onSearchVectors: (query: string) => Promise<VectorChunkHit[]>;
  onOpenFileAtLine: (filePath: string, line: number) => void;
}

export function VectorIndexPane({
  stats,
  isIndexing,
  onIndexWorkspace,
  onSearchVectors,
  onOpenFileAtLine,
}: VectorIndexPaneProps) {
  const [queryText, setQueryText] = useState('');
  const [hits, setHits] = useState<VectorChunkHit[]>([]);
  const [searching, setSearching] = useState(false);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!queryText.trim()) return;
    setSearching(true);
    try {
      const results = await onSearchVectors(queryText.trim());
      setHits(results);
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-6 space-y-6 bg-[var(--fc-canvas)]">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--fc-border)] pb-5">
        <div>
          <h1 className="text-xl font-semibold text-[var(--fc-text)]">
            Embedded LanceDB Vector Index
          </h1>
          <p className="text-xs text-[var(--fc-muted)] mt-1">
            Local semantic code retrieval stored on disk at{' '}
            <span className="font-mono text-[var(--fc-text)]">{stats.dbPath}</span>
          </p>
        </div>

        <button
          type="button"
          onClick={onIndexWorkspace}
          disabled={isIndexing}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isIndexing ? 'animate-spin' : ''}`} />
          {isIndexing ? 'Indexing Repository...' : 'Rebuild Vector Index'}
        </button>
      </div>

      {/* Metrics Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="p-4 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)]">
          <p className="text-xs text-[var(--fc-muted)]">Indexed Files</p>
          <p className="text-2xl font-semibold font-mono tabular-nums text-[var(--fc-text)] mt-1">
            {stats.fileCount}
          </p>
        </div>
        <div className="p-4 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)]">
          <p className="text-xs text-[var(--fc-muted)]">Code Chunks in LanceDB</p>
          <p className="text-2xl font-semibold font-mono tabular-nums text-[var(--fc-text)] mt-1">
            {stats.chunkCount}
          </p>
        </div>
        <div className="p-4 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)]">
          <p className="text-xs text-[var(--fc-muted)]">Embedding Mode</p>
          <p className="text-sm font-medium text-[var(--fc-text)] mt-2">
            {stats.embeddingMode === 'ollama'
              ? `Ollama (${stats.embeddingModel})`
              : 'Local Lexical Vector Fallback'}
          </p>
        </div>
      </div>

      {/* Semantic Search Bar */}
      <form onSubmit={handleSearch} className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-[var(--fc-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={queryText}
            onChange={(e) => setQueryText(e.target.value)}
            placeholder="Ask a semantic query (e.g. 'how is monthly runway calculated' or 'card layout styling')"
            className="w-full pl-9 pr-4 py-2.5 text-sm rounded-lg bg-[var(--fc-surface)] border border-[var(--fc-border)] text-[var(--fc-text)] focus:outline-none focus:border-[var(--fc-accent)]"
          />
        </div>
        <button
          type="submit"
          disabled={searching}
          className="px-4 py-2.5 text-xs font-medium rounded-lg border border-[var(--fc-border)] bg-[var(--fc-elevated)] text-[var(--fc-text)] hover:border-[var(--fc-accent)] transition-colors whitespace-nowrap shrink-0"
        >
          {searching ? 'Searching...' : 'Query LanceDB'}
        </button>
      </form>

      {/* Results */}
      {hits.length === 0 ? (
        <div className="p-8 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] text-center space-y-2">
          <Database className="w-7 h-7 text-[var(--fc-muted)] mx-auto" />
          <p className="text-sm font-medium text-[var(--fc-text)]">
            Query your local LanceDB code vectors
          </p>
          <p className="text-xs text-[var(--fc-muted)] max-w-md mx-auto">
            Rebuild the index and run a natural-language query above to inspect matching code chunks and similarity scores.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {hits.map((hit) => (
            <div
              key={hit.id}
              className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden"
            >
              <div className="flex items-center justify-between gap-4 px-4 py-2.5 border-b border-[var(--fc-border)] bg-[var(--fc-elevated)]">
                <div className="flex items-center gap-3 min-w-0 text-xs font-mono">
                  <span className="font-semibold text-[var(--fc-text)] truncate">
                    {hit.filePath}
                  </span>
                  <span className="text-[var(--fc-muted)] tabular-nums shrink-0">
                    Lines {hit.startLine}–{hit.endLine}
                  </span>
                  <span className="text-[var(--fc-accent)] tabular-nums shrink-0">
                    Similarity {hit.score.toFixed(3)}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenFileAtLine(hit.filePath, hit.startLine)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[var(--fc-accent)] hover:underline whitespace-nowrap shrink-0"
                >
                  Open in Editor
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
              </div>
              <pre className="p-4 text-xs font-mono text-[var(--fc-text)] overflow-x-auto leading-5">
                {hit.content}
              </pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
