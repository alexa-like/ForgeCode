import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import {
  deleteFileSafe,
  getFileTree,
  getWorkspaceInfo,
  getWorkspaceRoot,
  readFileSafe,
  replaceInWorkspace,
  resolveConfinedPath,
  searchWorkspaceFiles,
  setWorkspaceRoot,
  writeFileSafe,
} from './server/workspaceService.ts';
import {
  getVectorStats,
  indexWorkspaceToLanceDB,
  queryLanceDB,
} from './server/vectorService.ts';
import {
  checkOllamaStatus,
  compactConversationHistory,
  runTerminalCommand,
  streamAgentTurn,
  validateLocalOllamaUrl,
  warmupOllamaModel,
} from './server/agentService.ts';
import { listCheckpoints, restoreTurnCheckpoint } from './server/checkpointService.ts';
import { formatVerifyOutput, getVerifyConfig, setCustomVerifyCommand } from './server/verifyService.ts';
import {
  deleteWorkspaceSession,
  getWorkspaceSession,
  listWorkspaceSessions,
  saveWorkspaceSession,
} from './server/sessionService.ts';
import {
  clearStoppedBackgroundProcesses,
  listBackgroundProcesses,
  runInteractiveStreamCommand,
  startBackgroundProcess,
  stopBackgroundProcess,
  writeStdinToProcess,
} from './server/terminalManager.ts';
import {
  checkoutGitBranch,
  commitGitChanges,
  discardGitFile,
  generateCommitMessageWithOllama,
  getGitDiff,
  getGitStatus,
  initGitRepo,
  stageGitFiles,
  unstageGitFiles,
} from './server/gitService.ts';
import {
  configureWatcherVectorSettings,
  ensureWorkspaceWatcher,
  subscribeWorkspaceEvents,
} from './server/watcherService.ts';
import type {
  AgentGateFeedback,
  ChatSessionRecord,
  TerminalPermissionRules,
} from './src/types/ide.ts';

const PORT = 3000;

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const PREVIEW_CONSOLE_SHIM = `<script>
(function() {
  function send(level, args) {
    try {
      window.parent.postMessage({
        source: 'forgecode-preview',
        level: level,
        message: Array.prototype.slice.call(args).map(function(a) {
          if (typeof a === 'object') { try { return JSON.stringify(a); } catch (e) { return String(a); } }
          return String(a);
        }).join(' ')
      }, '*');
    } catch (e) {}
  }
  var origLog = console.log, origWarn = console.warn, origErr = console.error;
  console.log = function() { send('log', arguments); origLog.apply(console, arguments); };
  console.warn = function() { send('warn', arguments); origWarn.apply(console, arguments); };
  console.error = function() { send('error', arguments); origErr.apply(console, arguments); };
  window.addEventListener('error', function(ev) {
    send('error', [ev.message + ' (' + ev.filename + ':' + ev.lineno + ')']);
  });
})();
</script>`;

async function bootstrap() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, workspace: getWorkspaceInfo() });
  });

  // GitHub Releases update check endpoint (desktop Tauri binary performs native silent install)
  const DEFAULT_UPDATE_REPO = process.env.FORGECODE_UPDATE_REPO || 'alexa-like/ForgeCode';
  let currentAppVersion = '0.1.0';
  try {
    const pkgRaw = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8'),
    ) as { version?: string };
    if (pkgRaw.version) currentAppVersion = pkgRaw.version;
  } catch {
    // Fallback to package baseline
  }

  function parseSemverTuple(raw: string): [number, number, number] | null {
    const clean = raw.trim().replace(/^v/i, '').split(/[-+]/)[0] || '';
    const parts = clean.split('.').map((p) => Number(p));
    if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
      return null;
    }
    return [parts[0], parts[1], parts[2] ?? 0];
  }

  function isSemverGreater(latest: string, current: string): boolean {
    const a = parseSemverTuple(latest);
    const b = parseSemverTuple(current);
    if (!a || !b) return latest !== current;
    for (let i = 0; i < 3; i += 1) {
      if (a[i] > b[i]) return true;
      if (a[i] < b[i]) return false;
    }
    return false;
  }

  app.get('/api/app/update-check', async (req, res) => {
    const rawRepo = String(req.query.repo || DEFAULT_UPDATE_REPO).trim() || DEFAULT_UPDATE_REPO;
    const repoParts = rawRepo.split('/');
    const validRepo =
      repoParts.length === 2 &&
      repoParts.every(
        (p) =>
          p.length > 0 &&
          p.length <= 100 &&
          p !== '.' &&
          p !== '..' &&
          /^[A-Za-z0-9_.-]+$/.test(p),
      );

    if (!validRepo) {
      res.json({
        currentVersion: currentAppVersion,
        latestVersion: null,
        updateAvailable: false,
        repo: DEFAULT_UPDATE_REPO,
        isDesktop: false,
        error: 'Invalid GitHub repository format. Expected owner/repo.',
      });
      return;
    }

    try {
      const ghRes = await fetch(`https://api.github.com/repos/${rawRepo}/releases?per_page=5`, {
        headers: {
          'User-Agent': 'ForgeCode-Local-Updater',
          Accept: 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(8000),
      });

      if (!ghRes.ok) {
        res.json({
          currentVersion: currentAppVersion,
          latestVersion: null,
          updateAvailable: false,
          repo: rawRepo,
          isDesktop: false,
          error: `GitHub Releases returned HTTP ${ghRes.status}`,
        });
        return;
      }

      const releases = (await ghRes.json()) as Array<{
        tag_name?: string;
        name?: string;
        body?: string;
        published_at?: string;
        draft?: boolean;
        prerelease?: boolean;
        assets?: Array<{
          name?: string;
          browser_download_url?: string;
        }>;
      }>;

      const rel = Array.isArray(releases)
        ? releases.find((r) => !r.draft && !r.prerelease)
        : undefined;

      if (!rel) {
        res.json({
          currentVersion: currentAppVersion,
          latestVersion: currentAppVersion,
          updateAvailable: false,
          repo: rawRepo,
          isDesktop: false,
        });
        return;
      }

      const tagName = rel.tag_name || currentAppVersion;
      const latestVersion = tagName.replace(/^v/i, '');
      const assets = rel.assets || [];
      const exeAsset =
        assets.find((a) => (a.name || '').toLowerCase().endsWith('setup.exe')) ||
        assets.find((a) => (a.name || '').toLowerCase().endsWith('.exe'));

      res.json({
        currentVersion: currentAppVersion,
        latestVersion,
        updateAvailable: Boolean(exeAsset?.browser_download_url) && isSemverGreater(latestVersion, currentAppVersion),
        releaseName: rel.name || tagName,
        releaseNotes: rel.body || '',
        publishedAt: rel.published_at || '',
        downloadUrl: exeAsset?.browser_download_url,
        assetName: exeAsset?.name,
        repo: rawRepo,
        isDesktop: false,
      });
    } catch (err) {
      res.json({
        currentVersion: currentAppVersion,
        latestVersion: null,
        updateAvailable: false,
        repo: rawRepo,
        isDesktop: false,
        error: err instanceof Error ? err.message : 'Unable to reach GitHub Releases',
      });
    }
  });

  app.post('/api/app/update-install', (_req, res) => {
    res.status(400).json({
      error: 'Automatic silent updates run inside the installed Windows ForgeCode Local .exe app.',
    });
  });

  // Workspace endpoints
  app.get('/api/workspace', (_req, res) => {
    const info = getWorkspaceInfo();
    const { tree } = getFileTree();
    res.json({ info, tree });
  });

  app.post('/api/workspace/open', (req, res) => {
    try {
      const { rootPath } = req.body as { rootPath?: string };
      const info = setWorkspaceRoot(rootPath || '');
      ensureWorkspaceWatcher();
      const { tree } = getFileTree();
      res.json({ info, tree });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to open workspace' });
    }
  });

  app.get('/api/workspace/events', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    const unsubscribe = subscribeWorkspaceEvents((payload) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    });

    const keepAlive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 20000);

    res.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
  });

  app.post('/api/workspace/search', (req, res) => {
    try {
      const { query, caseSensitive, useRegex } = req.body as {
        query?: string;
        caseSensitive?: boolean;
        useRegex?: boolean;
      };
      const hits = searchWorkspaceFiles(String(query || ''), { caseSensitive, useRegex });
      res.json({ hits });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Workspace search failed' });
    }
  });

  app.post('/api/workspace/replace', (req, res) => {
    try {
      const { query, replacement, caseSensitive, useRegex, filePaths } = req.body as {
        query?: string;
        replacement?: string;
        caseSensitive?: boolean;
        useRegex?: boolean;
        filePaths?: string[];
      };
      const result = replaceInWorkspace(String(query || ''), String(replacement ?? ''), {
        caseSensitive,
        useRegex,
        filePaths,
      });
      const { tree } = getFileTree();
      res.json({ ...result, tree });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Workspace replace failed' });
    }
  });

  app.get('/api/workspace/file', (req, res) => {
    try {
      const relPath = String(req.query.path || '');
      const file = readFileSafe(relPath);
      res.json(file);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'File not found' });
    }
  });

  app.post('/api/workspace/file', (req, res) => {
    try {
      const { path: relPath, content } = req.body as { path?: string; content?: string };
      if (!relPath || typeof content !== 'string') {
        res.status(400).json({ error: 'Both path and content are required.' });
        return;
      }
      const saved = writeFileSafe(relPath, content);
      const { tree } = getFileTree();
      res.json({ saved, tree });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to write file' });
    }
  });

  app.delete('/api/workspace/file', (req, res) => {
    try {
      const relPath = String(req.query.path || '');
      deleteFileSafe(relPath);
      const { tree } = getFileTree();
      res.json({ ok: true, tree });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete file' });
    }
  });

  // PC Terminal command runner confined to opened workspace directory (or user home before folder open)
  app.post('/api/terminal/run', async (req, res) => {
    try {
      const { command } = req.body as { command?: string };
      if (!command || !command.trim()) {
        res.status(400).json({ error: 'Command cannot be empty.' });
        return;
      }
      const cwd = getWorkspaceRoot() || os.homedir();
      const result = await runTerminalCommand(command.trim(), cwd);
      res.json({ ...result, cwd });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Terminal execution failed' });
    }
  });

  // Live streaming PC Terminal runner with interactive stdin + abort-kill support
  app.post('/api/terminal/stream', async (req, res) => {
    const { command } = req.body as { command?: string };
    if (!command || !command.trim()) {
      res.status(400).json({ error: 'Command cannot be empty.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const sendEvent = (payload: unknown) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    try {
      const cwd = getWorkspaceRoot() || os.homedir();
      await runInteractiveStreamCommand(command.trim(), cwd, sendEvent, abortController.signal);
    } catch (err) {
      sendEvent({
        type: 'error',
        message: err instanceof Error ? err.message : 'Terminal execution failed',
      });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  app.post('/api/terminal/stdin', (req, res) => {
    const { processId, input } = req.body as { processId?: string; input?: string };
    if (!processId || typeof input !== 'string') {
      res.status(400).json({ error: 'processId and input are required.' });
      return;
    }
    const ok = writeStdinToProcess(processId, input);
    if (!ok) {
      res.status(404).json({ error: 'Interactive process is no longer active.' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/terminal/background', (_req, res) => {
    res.json({ processes: listBackgroundProcesses() });
  });

  app.post('/api/terminal/background/start', (req, res) => {
    try {
      const { command } = req.body as { command?: string };
      if (!command || !command.trim()) {
        res.status(400).json({ error: 'Command cannot be empty.' });
        return;
      }
      const cwd = getWorkspaceRoot() || os.homedir();
      const proc = startBackgroundProcess(command, cwd);
      res.json({ process: proc, processes: listBackgroundProcesses() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start process' });
    }
  });

  app.post('/api/terminal/background/stop', (req, res) => {
    try {
      const { id } = req.body as { id?: string };
      if (!id) {
        res.status(400).json({ error: 'Process id is required.' });
        return;
      }
      const proc = stopBackgroundProcess(id);
      res.json({ process: proc, processes: listBackgroundProcesses() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to stop process' });
    }
  });

  app.post('/api/terminal/background/clear', (_req, res) => {
    res.json({ processes: clearStoppedBackgroundProcesses() });
  });

  // LanceDB vector endpoints
  app.get('/api/vector/stats', (req, res) => {
    const embeddingModel = String(req.query.embeddingModel || 'nomic-embed-text');
    res.json(getVectorStats(embeddingModel));
  });

  app.post('/api/vector/index', async (req, res) => {
    try {
      const { ollamaUrl, embeddingModel } = req.body as {
        ollamaUrl?: string;
        embeddingModel?: string;
      };
      const cleanUrl = validateLocalOllamaUrl(ollamaUrl || 'http://127.0.0.1:11434');
      configureWatcherVectorSettings(cleanUrl, embeddingModel || 'nomic-embed-text');
      const stats = await indexWorkspaceToLanceDB(cleanUrl, embeddingModel || 'nomic-embed-text');
      res.json(stats);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Vector indexing failed' });
    }
  });

  app.post('/api/vector/query', async (req, res) => {
    try {
      const { query, ollamaUrl, embeddingModel, limit } = req.body as {
        query?: string;
        ollamaUrl?: string;
        embeddingModel?: string;
        limit?: number;
      };
      if (!query || !query.trim()) {
        res.json({ hits: [], stats: getVectorStats(embeddingModel) });
        return;
      }
      const cleanUrl = validateLocalOllamaUrl(ollamaUrl || 'http://127.0.0.1:11434');
      const result = await queryLanceDB(
        query,
        cleanUrl,
        embeddingModel || 'nomic-embed-text',
        Math.min(12, Math.max(1, Number(limit) || 6)),
      );
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Vector search failed' });
    }
  });

  // Ollama connection status & GPU/RAM pre-warm
  app.get('/api/ollama/status', async (req, res) => {
    const ollamaUrl = String(req.query.url || 'http://127.0.0.1:11434');
    const status = await checkOllamaStatus(ollamaUrl);
    res.json(status);
  });

  app.post('/api/ollama/warmup', async (req, res) => {
    const { ollamaUrl, model, contextLength, temperature, topP, repeatPenalty } = req.body as {
      ollamaUrl?: string;
      model?: string;
      contextLength?: number;
      temperature?: number;
      topP?: number;
      repeatPenalty?: number;
    };
    const result = await warmupOllamaModel(
      ollamaUrl || 'http://127.0.0.1:11434',
      model || 'qwen3-coder',
      Number(contextLength) || 16384,
      { temperature, topP, repeatPenalty },
    );
    res.json(result);
  });

  // Checkpoints, verification, sessions, and Git routes
  app.get('/api/checkpoints', (_req, res) => {
    res.json({ checkpoints: listCheckpoints() });
  });

  app.post('/api/checkpoints/restore', (req, res) => {
    try {
      const { checkpointId } = req.body as { checkpointId?: string };
      if (!checkpointId) {
        res.status(400).json({ error: 'checkpointId is required.' });
        return;
      }
      const result = restoreTurnCheckpoint(checkpointId);
      const { tree } = getFileTree();
      const info = getWorkspaceInfo();
      res.json({ ...result, info, tree });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Restore checkpoint failed' });
    }
  });

  app.get('/api/workspace/verify-config', (_req, res) => {
    res.json(getVerifyConfig());
  });

  app.post('/api/workspace/verify-config', (req, res) => {
    try {
      const { customCommand } = req.body as { customCommand?: string };
      res.json(setCustomVerifyCommand(String(customCommand || '')));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save verify command' });
    }
  });

  app.post('/api/workspace/verify', async (req, res) => {
    try {
      const root = getWorkspaceRoot();
      if (!root) {
        res.status(400).json({ error: 'Open a workspace folder first.' });
        return;
      }
      const { command } = req.body as { command?: string };
      const cfg = getVerifyConfig(root);
      const cmd = (command || cfg.effectiveCommand || '').trim();
      if (!cmd) {
        res.status(400).json({ error: 'No verification command detected or configured.' });
        return;
      }
      const execRes = await runTerminalCommand(cmd, root, 45000);
      res.json({ result: formatVerifyOutput(execRes, cmd, 1) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Verification failed' });
    }
  });

  app.get('/api/sessions', (_req, res) => {
    res.json({ sessions: listWorkspaceSessions() });
  });

  app.get('/api/sessions/:id', (req, res) => {
    const session = getWorkspaceSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Session not found.' });
      return;
    }
    res.json({ session });
  });

  app.post('/api/sessions', (req, res) => {
    try {
      const session = req.body as ChatSessionRecord;
      const sessions = saveWorkspaceSession(session);
      res.json({ sessions });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save session' });
    }
  });

  app.delete('/api/sessions/:id', (req, res) => {
    try {
      const sessions = deleteWorkspaceSession(req.params.id);
      res.json({ sessions });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete session' });
    }
  });

  app.get('/api/git/status', async (_req, res) => {
    try {
      res.json(await getGitStatus());
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Git status failed' });
    }
  });

  app.post('/api/git/init', async (_req, res) => {
    try {
      res.json(await initGitRepo());
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Git init failed' });
    }
  });

  app.get('/api/git/diff', async (req, res) => {
    try {
      const relPath = typeof req.query.path === 'string' ? req.query.path : undefined;
      const staged = req.query.staged === 'true';
      const diff = await getGitDiff(relPath, staged);
      res.json({ diff });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Git diff failed' });
    }
  });

  app.post('/api/git/stage', async (req, res) => {
    try {
      const { paths } = req.body as { paths?: string[] };
      res.json(await stageGitFiles(paths));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Git stage failed' });
    }
  });

  app.post('/api/git/unstage', async (req, res) => {
    try {
      const { paths } = req.body as { paths?: string[] };
      res.json(await unstageGitFiles(paths));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Git unstage failed' });
    }
  });

  app.post('/api/git/discard', async (req, res) => {
    try {
      const { path: relPath, untracked } = req.body as { path?: string; untracked?: boolean };
      if (!relPath) {
        res.status(400).json({ error: 'path is required.' });
        return;
      }
      const status = await discardGitFile(relPath, Boolean(untracked));
      const { tree } = getFileTree();
      res.json({ status, tree });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Git discard failed' });
    }
  });

  app.post('/api/git/checkout', async (req, res) => {
    try {
      const { branch, create } = req.body as { branch?: string; create?: boolean };
      if (!branch) {
        res.status(400).json({ error: 'branch is required.' });
        return;
      }
      const status = await checkoutGitBranch(branch, Boolean(create));
      const { tree } = getFileTree();
      res.json({ status, tree });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Git checkout failed' });
    }
  });

  app.post('/api/git/commit', async (req, res) => {
    try {
      const { message } = req.body as { message?: string };
      res.json(await commitGitChanges(String(message || '')));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Git commit failed' });
    }
  });

  app.post('/api/git/generate-commit-msg', async (req, res) => {
    try {
      const { ollamaUrl, model } = req.body as { ollamaUrl?: string; model?: string };
      const cleanUrl = validateLocalOllamaUrl(ollamaUrl || 'http://127.0.0.1:11434');
      const message = await generateCommitMessageWithOllama(cleanUrl, model || 'qwen3-coder');
      res.json({ message });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to generate commit message' });
    }
  });

  app.post('/api/agent/compact', async (req, res) => {
    try {
      const { history, ollamaUrl, model, contextLength } = req.body as {
        history?: Array<{ role: string; content: string }>;
        ollamaUrl?: string;
        model?: string;
        contextLength?: number;
      };
      const result = await compactConversationHistory({
        history: Array.isArray(history) ? history : [],
        ollamaUrl,
        model,
        contextLength,
        force: true,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Context compaction failed' });
    }
  });

  // Claude Agent SDK -> Ollama SSE stream
  app.post('/api/agent/stream', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const sendEvent = (payload: unknown) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    try {
      const {
        prompt,
        history,
        ollamaUrl,
        model,
        embeddingModel,
        contextLength,
        temperature,
        topP,
        repeatPenalty,
        useVectorRag,
        autoRunTerminal,
        permissionRules,
        autoVerify,
        pinnedFiles,
        activeFilePath,
        gateFeedback,
      } = req.body as {
        prompt?: string;
        history?: Array<{ role: string; content: string }>;
        ollamaUrl?: string;
        model?: string;
        embeddingModel?: string;
        contextLength?: number;
        temperature?: number;
        topP?: number;
        repeatPenalty?: number;
        useVectorRag?: boolean;
        autoRunTerminal?: boolean;
        permissionRules?: TerminalPermissionRules;
        autoVerify?: boolean;
        pinnedFiles?: string[];
        activeFilePath?: string;
        gateFeedback?: AgentGateFeedback;
      };

      if (!prompt || !prompt.trim()) {
        sendEvent({ type: 'error', message: 'Prompt cannot be empty.' });
        res.end();
        return;
      }

      configureWatcherVectorSettings(
        ollamaUrl || 'http://127.0.0.1:11434',
        embeddingModel || 'nomic-embed-text',
      );

      await streamAgentTurn(
        {
          prompt: prompt.trim(),
          history: Array.isArray(history) ? history : undefined,
          ollamaUrl: ollamaUrl || 'http://127.0.0.1:11434',
          model: model || 'qwen3-coder',
          embeddingModel: embeddingModel || 'nomic-embed-text',
          contextLength: Number(contextLength) || 16384,
          temperature,
          topP,
          repeatPenalty,
          useVectorRag: useVectorRag !== false,
          autoRunTerminal: Boolean(autoRunTerminal),
          permissionRules,
          autoVerify: Boolean(autoVerify),
          pinnedFiles: Array.isArray(pinnedFiles) ? pinnedFiles : undefined,
          activeFilePath,
          gateFeedback,
          abortSignal: abortController.signal,
        },
        sendEvent,
      );
    } catch (err) {
      sendEvent({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unexpected agent error',
      });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Sandboxed local preview server for active workspace files
  app.get('/api/preview/raw/*', (req, res) => {
    try {
      const root = getWorkspaceRoot();
      if (!root) {
        res.status(404).send('Open a project folder to preview local HTML assets.');
        return;
      }
      const rawParam = (req.params as Record<string, string>)[0] || 'index.html';
      const relPath = rawParam || 'index.html';
      const fullPath = resolveConfinedPath(relPath, root);

      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        res.status(404).send('Preview asset not found.');
        return;
      }

      const ext = path.extname(fullPath).toLowerCase();
      res.setHeader('Content-Type', MIME_MAP[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');

      if (ext === '.html') {
        let html = fs.readFileSync(fullPath, 'utf-8');
        if (html.includes('</head>')) {
          html = html.replace('</head>', `${PREVIEW_CONSOLE_SHIM}\n</head>`);
        } else {
          html = `${PREVIEW_CONSOLE_SHIM}\n${html}`;
        }
        res.send(html);
        return;
      }

      res.sendFile(fullPath);
    } catch {
      res.status(403).send('Forbidden preview path.');
    }
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ForgeCode Local running at http://localhost:${PORT}`);
  });
}

bootstrap();
