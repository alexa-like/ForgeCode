import { Check, FileDiff, X } from 'lucide-react';
import type { DiffProposal } from '../types/ide';

interface DiffReviewerPaneProps {
  proposals: DiffProposal[];
  onApplyProposal: (id: string) => void;
  onRejectProposal: (id: string) => void;
}

interface DiffLine {
  kind: 'context' | 'added' | 'removed';
  text: string;
}

function computeLineDiff(original: string, proposed: string): DiffLine[] {
  const a = original.split(/\r?\n/);
  const b = proposed.split(/\r?\n/);
  const m = a.length;
  const n = b.length;

  // Fallback simple diff if files are very large
  if (m * n > 250000) {
    return [
      ...a.map((text) => ({ kind: 'removed' as const, text })),
      ...b.map((text) => ({ kind: 'added' as const, text })),
    ];
  }

  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: 'context', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: 'removed', text: a[i] });
      i += 1;
    } else {
      out.push({ kind: 'added', text: b[j] });
      j += 1;
    }
  }
  while (i < m) {
    out.push({ kind: 'removed', text: a[i] });
    i += 1;
  }
  while (j < n) {
    out.push({ kind: 'added', text: b[j] });
    j += 1;
  }
  return out;
}

export function DiffReviewerPane({
  proposals,
  onApplyProposal,
  onRejectProposal,
}: DiffReviewerPaneProps) {
  if (proposals.length === 0) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[var(--fc-canvas)]">
        <FileDiff className="w-8 h-8 text-[var(--fc-muted)] mb-3" />
        <h2 className="text-base font-semibold text-[var(--fc-text)] mb-1">
          No pending file diffs
        </h2>
        <p className="text-xs text-[var(--fc-muted)] max-w-sm">
          When the Claude Code agent proposes edits with Auto-Apply turned off, each file diff appears here for your line-by-line review before touching disk.
        </p>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-[var(--fc-canvas)]">
      {proposals.map((proposal) => {
        const diffLines = computeLineDiff(proposal.originalContent, proposal.proposedContent);
        const addedCount = diffLines.filter((d) => d.kind === 'added').length;
        const removedCount = diffLines.filter((d) => d.kind === 'removed').length;

        return (
          <section
            key={proposal.id}
            className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] overflow-hidden"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-[var(--fc-border)] bg-[var(--fc-elevated)]">
              <div className="min-w-0">
                <p className="text-xs font-mono font-semibold text-[var(--fc-text)] truncate">
                  {proposal.filePath}
                </p>
                <p className="text-xs text-[var(--fc-muted)] mt-0.5">
                  {proposal.summary} ·{' '}
                  <span className="font-mono tabular-nums text-emerald-400">+{addedCount}</span> /{' '}
                  <span className="font-mono tabular-nums text-red-400">-{removedCount}</span>
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {proposal.status === 'pending' ? (
                  <>
                    <button
                      type="button"
                      onClick={() => onRejectProposal(proposal.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-[var(--fc-border)] text-[var(--fc-text)] hover:bg-[var(--fc-canvas)] transition-colors whitespace-nowrap"
                    >
                      <X className="w-3.5 h-3.5" />
                      Reject
                    </button>
                    <button
                      type="button"
                      onClick={() => onApplyProposal(proposal.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded bg-[var(--fc-accent)] text-[var(--fc-accent-fg)] whitespace-nowrap"
                    >
                      <Check className="w-3.5 h-3.5" />
                      Apply Edit
                    </button>
                  </>
                ) : (
                  <span
                    className={`text-xs font-medium ${
                      proposal.status === 'applied' ? 'text-emerald-400' : 'text-[var(--fc-muted)]'
                    }`}
                  >
                    {proposal.status === 'applied' ? 'Applied to Disk' : 'Rejected'}
                  </span>
                )}
              </div>
            </div>

            <div className="max-h-96 overflow-auto font-mono text-xs leading-5 py-2">
              {diffLines.map((line, idx) => (
                <div
                  key={idx}
                  className={`px-4 whitespace-pre-wrap break-all ${
                    line.kind === 'added'
                      ? 'bg-emerald-500/12 text-emerald-300'
                      : line.kind === 'removed'
                        ? 'bg-red-500/12 text-red-300'
                        : 'text-[var(--fc-muted)]'
                  }`}
                >
                  <span className="inline-block w-5 select-none opacity-75">
                    {line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}
                  </span>
                  {line.text || ' '}
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
