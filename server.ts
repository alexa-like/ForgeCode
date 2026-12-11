import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import {
  deleteFileSafe,
  getFileTree,
  getSampleWorkspaceRoot,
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
} from './server/agentService.js';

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

  // Workspace endpoints
  app.get('/api/workspace', (_req, res) => {
    const info = getWorkspaceInfo();
    const { tree } = getFileTree();
    res.json({ info, tree, sampleRoot: getSampleWorkspaceRoot() });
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

  // PC Terminal command runner confined to opened workspace directory
  app.post('/api/terminal/run', async (req, res) => {
    try {
      const { command } = req.body as { command?: string };
      if (!command || !command.trim()) {
        res.status(400).json({ error: 'Command cannot be empty.' });
        return;
      }
      const cwd = getWorkspaceRoot();
      const result = await runTerminalCommand(command.trim(), cwd);
      res.json({ ...result, cwd });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Terminal execution failed' });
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

  // Ollama connection status
  app.get('/api/ollama/status', async (req, res) => {
    const ollamaUrl = String(req.query.url || 'http://127.0.0.1:11434');
    const status = await checkOllamaStatus(ollamaUrl);
    res.json(status);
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
        ollamaUrl,
        model,
        embeddingModel,
        useVectorRag,
        autoApplyEdits,
        autoRunTerminal,
        activeFilePath,
      } = req.body as {
        prompt?: string;
        ollamaUrl?: string;
        model?: string;
        embeddingModel?: string;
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
          ollamaUrl: ollamaUrl || 'http://127.0.0.1:11434',
          model: model || 'qwen3-coder',
          embeddingModel: embeddingModel || 'nomic-embed-text',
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
      const rawParam = (req.params as Record<string, string>)[0] || 'index.html';
      const relPath = rawParam || 'index.html';
      const fullPath = resolveConfinedPath(relPath, getWorkspaceRoot());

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
