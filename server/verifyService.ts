import fs from 'fs';
import path from 'path';
import type { VerifyConfig, VerifyResult } from '../src/types/ide.ts';
import { getWorkspaceRoot, resolveConfinedPath } from './workspaceService.ts';

function getCustomVerifyFile(root: string): string {
  return path.join(root, '.forgecode', 'verify.json');
}

export function getVerifyConfig(workspaceRoot?: string | null): VerifyConfig {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root || !fs.existsSync(root)) {
    return {
      detectedCommand: null,
      customCommand: '',
      effectiveCommand: null,
      source: 'none',
    };
  }

  let customCommand = '';
  try {
    const customPath = getCustomVerifyFile(root);
    if (fs.existsSync(customPath)) {
      const parsed = JSON.parse(fs.readFileSync(customPath, 'utf-8')) as { customCommand?: string };
      if (typeof parsed.customCommand === 'string') {
        customCommand = parsed.customCommand.trim();
      }
    }
  } catch {
    // Ignore malformed verify config
  }

  let detectedCommand: string | null = null;
  let source: VerifyConfig['source'] = 'none';

  try {
    const pkgPath = resolveConfinedPath('package.json', root);
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts || {};
      if (scripts.typecheck) {
        detectedCommand = 'npm run typecheck';
      } else if (scripts.lint && scripts.build) {
        detectedCommand = 'npm run lint && npm run build';
      } else if (scripts.test && !scripts.test.includes('no test specified')) {
        detectedCommand = 'npm test';
      } else if (scripts.lint) {
        detectedCommand = 'npm run lint';
      } else if (scripts.build) {
        detectedCommand = 'npm run build';
      }
      if (detectedCommand) {
        source = 'package.json';
      }
    }
  } catch {
    // Ignore invalid package.json
  }

  if (!detectedCommand) {
    try {
      const cargoPath = resolveConfinedPath('Cargo.toml', root);
      if (fs.existsSync(cargoPath)) {
        detectedCommand = 'cargo check';
        source = 'cargo';
      }
    } catch {
      // Ignore
    }
  }

  if (!detectedCommand) {
    try {
      const hasPytest =
        fs.existsSync(resolveConfinedPath('pyproject.toml', root)) ||
        fs.existsSync(resolveConfinedPath('pytest.ini', root));
      if (hasPytest) {
        detectedCommand = 'pytest -q';
        source = 'python';
      }
    } catch {
      // Ignore
    }
  }

  const effectiveCommand = customCommand || detectedCommand;
  return {
    detectedCommand,
    customCommand,
    effectiveCommand,
    source: customCommand ? 'custom' : source,
  };
}

export function setCustomVerifyCommand(customCommand: string, workspaceRoot?: string | null): VerifyConfig {
  const root = workspaceRoot ?? getWorkspaceRoot();
  if (!root) {
    throw new Error('Open a project folder before saving a verification command.');
  }
  const file = getCustomVerifyFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ customCommand: customCommand.trim() }, null, 2), 'utf-8');
  return getVerifyConfig(root);
}

export function formatVerifyOutput(result: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
}, command: string, attempt?: number): VerifyResult {
  const combined = [result.stdout, result.stderr]
    .filter(Boolean)
    .join('\n')
    .trim();
  const tail = combined.length > 4000 ? `...\n${combined.slice(-4000)}` : combined;
  return {
    command,
    passed: result.exitCode === 0,
    exitCode: result.exitCode,
    output: tail,
    durationMs: result.durationMs,
    attempt,
  };
}
