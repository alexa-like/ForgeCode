import type { TerminalPermissionMode, TerminalPermissionRules } from '../src/types/ide.ts';

export const DEFAULT_ALLOW_PREFIXES: string[] = [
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

export const DEFAULT_DENY_PREFIXES: string[] = [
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

export function createDefaultPermissionRules(autoRunTerminal = false): TerminalPermissionRules {
  return {
    mode: autoRunTerminal ? 'always' : 'rules',
    allowPrefixes: [...DEFAULT_ALLOW_PREFIXES],
    denyPrefixes: [...DEFAULT_DENY_PREFIXES],
  };
}

export function normalizePermissionRules(
  raw?: Partial<TerminalPermissionRules> | null,
  autoRunTerminalFallback = false,
): TerminalPermissionRules {
  const validMode: TerminalPermissionMode =
    raw?.mode === 'ask' || raw?.mode === 'rules' || raw?.mode === 'always'
      ? raw.mode
      : autoRunTerminalFallback
        ? 'always'
        : 'rules';

  const cleanList = (arr: unknown, fallback: string[]) => {
    if (!Array.isArray(arr)) return [...fallback];
    const normalized = arr
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim());
    return Array.from(new Set(normalized));
  };

  return {
    mode: validMode,
    allowPrefixes: cleanList(raw?.allowPrefixes, DEFAULT_ALLOW_PREFIXES),
    denyPrefixes: cleanList(raw?.denyPrefixes, DEFAULT_DENY_PREFIXES),
  };
}

function matchesPrefixRule(segmentLower: string, prefixRaw: string): boolean {
  const prefix = prefixRaw.trim().toLowerCase();
  if (!prefix) return false;
  if (segmentLower === prefix) return true;
  if (prefixRaw.endsWith(' ')) {
    return segmentLower.startsWith(prefix + ' ') || segmentLower === prefix;
  }
  return segmentLower.startsWith(prefix + ' ') || segmentLower.startsWith(prefix + '/') || segmentLower.startsWith(prefix + '=');
}

export interface CommandEvaluation {
  allowed: boolean;
  reason: string;
  matchedRule?: string;
}

export function evaluateTerminalCommandPermission(
  command: string,
  rules: TerminalPermissionRules,
): CommandEvaluation {
  const trimmed = command.trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Empty command.' };
  }

  if (rules.mode === 'always') {
    return { allowed: true, reason: 'Always Allow enabled.' };
  }

  if (rules.mode === 'ask') {
    return { allowed: false, reason: 'Ask Before Running is active.' };
  }

  // In Smart Rules mode, block command substitution / output redirections first
  if (/`|\$\(|>\s*[^>]|>>/.test(trimmed)) {
    return {
      allowed: false,
      reason: 'Contains shell redirection or command substitution; requires approval.',
      matchedRule: 'shell-redirection',
    };
  }

  const segments = trimmed
    .split(/&&|\|\||;|\|/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length === 0) {
    return { allowed: false, reason: 'No executable command segment found.' };
  }

  for (const segment of segments) {
    const segLower = segment.toLowerCase();

    const denied = rules.denyPrefixes.find((rule) => matchesPrefixRule(segLower, rule));
    if (denied) {
      return {
        allowed: false,
        reason: `Blocked by safety rule "${denied.trim()}".`,
        matchedRule: denied.trim(),
      };
    }

    const allowed = rules.allowPrefixes.find((rule) => matchesPrefixRule(segLower, rule));
    if (!allowed) {
      return {
        allowed: false,
        reason: `Command segment "${segment.split(/\s+/)[0]}" is not in allowlist.`,
      };
    }
  }

  return { allowed: true, reason: 'Matched allowlist rule.' };
}

export function suggestAllowPrefix(command: string): string {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length >= 2 && (parts[0] === 'npm' || parts[0] === 'npx' || parts[0] === 'git' || parts[0] === 'cargo' || parts[0] === 'pnpm' || parts[0] === 'yarn')) {
    if (parts[0] === 'npm' && parts[1] === 'run' && parts[2]) {
      return `npm run ${parts[2]}`;
    }
    return `${parts[0]} ${parts[1]}`;
  }
  return parts[0];
}
