// Express app: security headers, static UI, the signed-in app API (/api) and
// the API-key public API (/v1).

import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from './config.js';
import { createAdminClient, HttpError } from './supabase.js';
import { createDocAI } from './docai.js';
import { createLlm, LlmError } from './llm.js';
import { createPipeline } from './pipeline.js';
import { createWebhooks } from './webhooks.js';
import { requireUser } from './auth.js';
import { createRateLimiter } from './rate-limit.js';
import { accountRoutes } from './routes/account.js';
import { workspaceRoutes } from './routes/workspace.js';
import { publicApiRoutes } from './routes/public-api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// The UI lives in web/, not public/, so that on Vercel it is served through this
// app (with its Supabase-aware CSP) rather than straight from the CDN.
const publicDir = path.join(here, '..', 'web');

// deps lets tests swap in fakes for Supabase, Document AI and Claude.
export function createApp({ env = process.env, logger = console, deps = {} } = {}) {
  const config = loadConfig(env);
  const admin = deps.admin !== undefined ? deps.admin : createAdminClient(config);
  const docai = deps.docai || createDocAI(config);
  const llm = deps.llm || createLlm(config);
  const webhooks = deps.webhooks || (admin ? createWebhooks({ db: admin, logger }) : null);
  const pipeline = deps.pipeline || (admin ? createPipeline({ db: admin, bucket: config.supabase.bucket, docai, llm, webhooks, logger }) : null);
  const ctx = { config, admin, docai, llm, webhooks, pipeline, logger, userClient: deps.userClient };

  if (!admin) logger.error('[runa] SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY must be set; the API is disabled.');
  if (!docai.configured) logger.warn('[runa] Document AI is not configured; Claude will read PDFs and images directly (no OCR text for training).');

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', config.trustProxy === 'true' ? 1 : config.trustProxy);
  else if (config.serverless) app.set('trust proxy', 1);

  const supabaseOrigin = safeOrigin(config.supabase.url);
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        `img-src 'self' data: blob: ${supabaseOrigin}`.trim(),
        `frame-src 'self' blob: ${supabaseOrigin}`.trim(),
        `connect-src 'self' ${supabaseOrigin} ${supabaseOrigin.replace(/^https:/, 'wss:')}`.trim(),
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; '),
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
    });
    if (req.secure || req.get('x-forwarded-proto') === 'https') res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  app.get('/api/health', (req, res) =>
    res.json({ ok: true, service: 'runa', supabase: Boolean(admin), document_ai: docai.configured }),
  );

  // Public settings the browser needs to sign in. The anon key is public by design.
  app.get('/api/config', (req, res) =>
    res.json({ supabaseUrl: config.supabase.url, supabaseAnonKey: config.supabase.anonKey, documentAi: docai.configured }),
  );

  function requireConfigured(req, res, next) {
    if (!admin || !pipeline) throw new HttpError(503, 'Runa is not configured yet. Set the Supabase environment variables.');
    next();
  }

  const json = express.json({ limit: '1mb' });
  const apiLimiter = createRateLimiter({ windowMs: 60_000, max: 600 });

  app.use('/v1', requireConfigured, express.json({ limit: '64kb' }), publicApiRoutes(ctx));
  app.use('/api', requireConfigured, apiLimiter, json, requireUser(ctx), accountRoutes(ctx), workspaceRoutes(ctx));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use('/v1', (req, res) => res.status(404).json({ error: 'Not found' }));

  app.use(
    express.static(publicDir, {
      extensions: ['html'],
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-cache');
        else if (filePath.includes(`${path.sep}vendor${path.sep}`)) res.set('Cache-Control', 'public, max-age=86400');
        else res.set('Cache-Control', config.production ? 'public, max-age=300' : 'no-cache');
      },
    }),
  );
  // Single-page app: unknown non-API paths get the shell.
  app.get(/^\/(?!api\/|v1\/).*/, (req, res) => res.sendFile(path.join(publicDir, 'index.html')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) {
      if (err.status >= 500) logger.error(`[runa] ${req.method} ${req.path}:`, err.detail || err.message);
      return res.status(err.status).json({ error: err.message });
    }
    if (err instanceof LlmError) {
      logger.error(`[runa] Claude: ${err.code}: ${err.message}`);
      return res.status(err.code === 'rate_limited' ? 429 : 502).json({ error: err.message });
    }
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Files must be 20 MB or smaller.' });
    if (err.name === 'MulterError') return res.status(400).json({ error: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
    logger.error(`[runa] ${req.method} ${req.path}:`, err);
    return res.status(500).json({ error: 'Something went wrong.' });
  });

  return app;
}

function safeOrigin(url) {
  try {
    return url ? new URL(url).origin : '';
  } catch {
    return '';
  }
}
