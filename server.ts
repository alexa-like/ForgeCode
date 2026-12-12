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
  resolveConfinedPath,
  setWorkspaceRoot,
  writeFileSafe,
} from './server/workspaceService.js';
import {
  getVectorStats,
  indexWorkspaceToLanceDB,
  queryLanceDB,
} from './server/vectorService.js';
import {
  checkOllamaStatus,
  runTerminalCommand,
  streamAgentTurn,
  validateLocalOllamaUrl,
  warmupOllamaModel,
} from './server/agentService.js';
import {
  deleteWorkspaceSession,
  getWorkspaceSession,
  listWorkspaceSessions,
  saveWorkspaceSession,
} from './server/sessionService.js';
import {
  createDefaultPermissionRules,
  normalizePermissionRules,
} from './server/permissionService.js';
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
} from './server/gitService.js';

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

  const ALLOWED_GITHUB_DOWNLOAD_HOSTS = new Set([
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'github-releases.githubusercontent.com',
  ]);

  function validateGitHubDownloadUrl(rawUrl: string): URL | null {
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== 'https:') return null;
      if (parsed.username || parsed.password) return null;
      if (!ALLOWED_GITHUB_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function pickInstallerAsset(
    assets: Array<{ name?: string; browser_download_url?: string; size?: number }>,
  ) {
    const byExt = (ext: string) =>
      assets.find((a) => (a.name || '').toLowerCase().endsWith(ext));
    return (
      byExt('-setup.exe') ||
      byExt('setup.exe') ||
      byExt('.exe') ||
      byExt('.msi') ||
      byExt('.dmg') ||
      byExt('.appimage') ||
      byExt('.deb') ||
      byExt('.zip')
    );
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

    const safeRepo = validRepo ? rawRepo : DEFAULT_UPDATE_REPO;
    const fallbackReleaseUrl = `https://github.com/${safeRepo}/releases`;

    if (!validRepo) {
      res.json({
        currentVersion: currentAppVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: fallbackReleaseUrl,
        repo: DEFAULT_UPDATE_REPO,
        isDesktop: false,
        error: 'Invalid GitHub repository format. Expected owner/repo.',
      });
      return;
    }

    try {
      const ghRes = await fetch(`https://api.github.com/repos/${rawRepo}/releases?per_page=8`, {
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
          releaseUrl: fallbackReleaseUrl,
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
        html_url?: string;
        published_at?: string;
        draft?: boolean;
        prerelease?: boolean;
        assets?: Array<{
          name?: string;
          browser_download_url?: string;
          size?: number;
        }>;
      }>;

      const rel = Array.isArray(releases)
        ? releases.find((r) => !r.draft && !r.prerelease) || releases.find((r) => !r.draft)
        : undefined;

      if (!rel) {
        res.json({
          currentVersion: currentAppVersion,
          latestVersion: currentAppVersion,
          updateAvailable: false,
          releaseUrl: fallbackReleaseUrl,
          repo: rawRepo,
          isDesktop: false,
        });
        return;
      }

      const tagName = rel.tag_name || currentAppVersion;
      const latestVersion = tagName.replace(/^v/i, '');
      const assets = rel.assets || [];
      const installerAsset = pickInstallerAsset(assets);
      const releaseUrl =
        rel.html_url && validateGitHubDownloadUrl(rel.html_url)
          ? rel.html_url
          : fallbackReleaseUrl;

      res.json({
        currentVersion: currentAppVersion,
        latestVersion,
        updateAvailable:
          Boolean(installerAsset?.browser_download_url) &&
          isSemverGreater(latestVersion, currentAppVersion),
        releaseName: rel.name || tagName,
        releaseNotes: rel.body || '',
        publishedAt: rel.published_at || '',
        downloadUrl: installerAsset?.browser_download_url,
        releaseUrl,
        assetName: installerAsset?.name,
        assetSize: typeof installerAsset?.size === 'number' ? installerAsset.size : undefined,
        repo: rawRepo,
        isDesktop: false,
      });
    } catch (err) {
      res.json({
        currentVersion: currentAppVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: fallbackReleaseUrl,
        repo: rawRepo,
        isDesktop: false,
        error: err instanceof Error ? err.message : 'Unable to reach GitHub Releases',
      });
    }
  });

  app.get('/api/app/update-download', async (req, res) => {
    const rawUrl = String(req.query.url || '');
    const parsedUrl = validateGitHubDownloadUrl(rawUrl);
    if (!parsedUrl) {
      res.status(400).json({ error: 'Invalid or non-GitHub release download URL.' });
      return;
    }

    try {
      const upstream = await fetch(parsedUrl.toString(), {
        headers: {
          'User-Agent': 'ForgeCode-Local-Updater',
          Accept: 'application/octet-stream',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(120_000),
      });

      const finalUrl = validateGitHubDownloadUrl(upstream.url || parsedUrl.toString());
      if (!finalUrl) {
        res.status(400).json({ error: 'Blocked redirect outside GitHub Releases.' });
        return;
      }

      if (!upstream.ok || !upstream.body) {
        res.status(upstream.status || 502).json({
          error: `Failed to download release asset (HTTP ${upstream.status}).`,
        });
        return;
      }

      const rawName = String(req.query.name || '').trim() ||
        decodeURIComponent(parsedUrl.pathname.split('/').pop() || 'ForgeCode-Setup.exe');
      const safeFilename = rawName.replace(/[^A-Za-z0-9._-]/g, '_') || 'ForgeCode-Setup.exe';

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }

      const { Readable } = await import('node:stream');
      const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      nodeStream.on('error', () => {
        if (!res.headersSent) {
          res.status(502).end('Stream error while downloading update.');
        } else {
          res.end();
        }
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Unable to download release asset.',
        });
      }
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
      const { tree } = getFileTree();
      res.json({ info, tree });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to open workspace' });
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

  // Workspace session endpoints
  app.get('/api/sessions', (_req, res) => {
    try {
      res.json({ sessions: listWorkspaceSessions() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to list sessions' });
    }
  });

  app.get('/api/sessions/:id', (req, res) => {
    try {
      const session = getWorkspaceSession(req.params.id);
      if (!session) {
        res.status(404).json({ error: 'Session not found.' });
        return;
      }
      res.json({ session });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load session' });
    }
  });

  app.post('/api/sessions', (req, res) => {
    try {
      const sessions = saveWorkspaceSession(req.body);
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
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to delete session' });
    }
  });

  // Terminal permission rules endpoints (stored per workspace or default)
  let runtimePermissionRules = createDefaultPermissionRules(true);

  app.get('/api/permissions', (_req, res) => {
    const root = getWorkspaceRoot();
    if (root) {
      const cfgPath = path.join(root, '.forgecode', 'permissions.json');
      if (fs.existsSync(cfgPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
          runtimePermissionRules = normalizePermissionRules(parsed, true);
        } catch {
          // Keep current runtime rules
        }
      }
    }
    res.json({ rules: runtimePermissionRules });
  });

  app.post('/api/permissions', (req, res) => {
    try {
      runtimePermissionRules = normalizePermissionRules(req.body?.rules ?? req.body, true);
      const root = getWorkspaceRoot();
      if (root) {
        const cfgPath = path.join(root, '.forgecode', 'permissions.json');
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        fs.writeFileSync(cfgPath, JSON.stringify(runtimePermissionRules, null, 2), 'utf-8');
      }
      res.json({ rules: runtimePermissionRules });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to update permissions' });
    }
  });

  // Git endpoints for GitPane inside Workbench Drawer
  app.get('/api/git/status', async (_req, res) => {
    try {
      res.json(await getGitStatus());
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to read Git status' });
    }
  });

  app.post('/api/git/init', async (_req, res) => {
    try {
      res.json(await initGitRepo());
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to initialize Git repository' });
    }
  });

  app.get('/api/git/diff', async (req, res) => {
    try {
      const relPath = typeof req.query.path === 'string' ? req.query.path : undefined;
      const staged = req.query.staged === 'true';
      const diff = await getGitDiff(relPath, staged);
      res.json({ diff });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to read diff' });
    }
  });

  app.post('/api/git/stage', async (req, res) => {
    try {
      const paths = Array.isArray(req.body?.paths) ? req.body.paths : undefined;
      res.json(await stageGitFiles(paths));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to stage files' });
    }
  });

  app.post('/api/git/unstage', async (req, res) => {
    try {
      const paths = Array.isArray(req.body?.paths) ? req.body.paths : undefined;
      res.json(await unstageGitFiles(paths));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to unstage files' });
    }
  });

  app.post('/api/git/discard', async (req, res) => {
    try {
      const relPath = String(req.body?.path || '');
      const untracked = Boolean(req.body?.untracked);
      const status = await discardGitFile(relPath, untracked);
      res.json({ status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to discard changes' });
    }
  });

  app.post('/api/git/checkout', async (req, res) => {
    try {
      const branch = String(req.body?.branch || '');
      const create = Boolean(req.body?.create);
      const status = await checkoutGitBranch(branch, create);
      res.json({ status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to checkout branch' });
    }
  });

  app.post('/api/git/commit', async (req, res) => {
    try {
      const message = String(req.body?.message || '');
      const result = await commitGitChanges(message);
      res.json(result.status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to commit changes' });
    }
  });

  app.post('/api/git/generate-commit-msg', async (req, res) => {
    try {
      const ollamaUrl = validateLocalOllamaUrl(String(req.body?.ollamaUrl || 'http://127.0.0.1:11434'));
      const model = String(req.body?.model || 'qwen3-coder');
      const message = await generateCommitMessageWithOllama(ollamaUrl, model);
      res.json({ message });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to generate commit message' });
    }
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

  // Claude Agent SDK -> Ollama SSE stream
  app.post('/api/agent/stream', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    const abortController = new AbortController();
    req.on('close', () => abortController.abort());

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
        autoApplyEdits,
        autoRunTerminal,
        activeFilePath,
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
        autoApplyEdits?: boolean;
        autoRunTerminal?: boolean;
        activeFilePath?: string;
      };

      if (!prompt || !prompt.trim()) {
        sendEvent({ type: 'error', message: 'Prompt cannot be empty.' });
        res.end();
        return;
      }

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
          autoApplyEdits: Boolean(autoApplyEdits),
          autoRunTerminal: Boolean(autoRunTerminal),
          activeFilePath,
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
