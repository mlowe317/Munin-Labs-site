// Public REST API (/v1) for connecting other systems to a use case.
// Authenticate with an API key created in the use case's "API & webhooks" tab.

import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { HttpError, must } from '../supabase.js';
import { isUuid, requireApiKey } from '../auth.js';
import { ALLOWED_MIME_TYPES, MAX_UPLOAD_BYTES } from '../config.js';
import { sniffMimeType } from '../filetype.js';
import { safeFilename } from '../validate.js';
import { DOCUMENT_COLUMNS, publicDocument } from '../pipeline.js';
import { createRateLimiter } from '../rate-limit.js';

const STATUSES = ['uploaded', 'processing', 'processed', 'needs_review', 'unmatched', 'reviewed', 'failed'];

export function publicApiRoutes(ctx) {
  const { admin, pipeline, config, logger } = ctx;
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10 } });

  router.use(requireApiKey(ctx));
  router.use(createRateLimiter({ windowMs: 60_000, max: Number(process.env.API_RATE_LIMIT_PER_MINUTE) || 120, key: (req) => req.apiKey.id }));

  async function typeNames(useCaseId) {
    const types = must(await admin.from('document_types').select('id, name').eq('use_case_id', useCaseId));
    return Object.fromEntries(types.map((t) => [t.id, t.name]));
  }

  async function getDoc(req) {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Document not found.');
    return must(
      await admin.from('documents').select(DOCUMENT_COLUMNS).eq('id', req.params.id).eq('use_case_id', req.useCase.id).single(),
      { notFound: 'Document not found.' },
    );
  }

  router.get('/use-case', async (req, res) => {
    const types = must(await admin.from('document_types').select('id, name, description, fields').eq('use_case_id', req.useCase.id).order('name'));
    res.json({
      use_case: { id: req.useCase.id, name: req.useCase.name, description: req.useCase.description, confidence_threshold: Number(req.useCase.confidence_threshold) },
      document_types: types,
    });
  });

  // Upload and process a document. multipart/form-data with a "file" part, plus
  // optional "external_ref" (your own ID) and "wait" ("false" returns 202 at once
  // on long-running hosts; serverless hosts always wait).
  router.post('/documents', upload.single('file'), async (req, res) => {
    if (!req.file) throw new HttpError(400, 'Send the document as a multipart "file" field.');
    const mimeType = sniffMimeType(req.file.buffer);
    if (!mimeType || !ALLOWED_MIME_TYPES.includes(mimeType)) throw new HttpError(415, 'The file must be a PDF or an image (PNG, JPEG, TIFF, GIF, WebP, BMP).');
    const externalRef = req.body?.external_ref ? String(req.body.external_ref).slice(0, 200) : null;
    const docId = crypto.randomUUID();
    const filename = (req.file.originalname || 'document').slice(0, 255);
    const path = `${req.useCase.company_id}/${req.useCase.id}/${docId}/${safeFilename(filename)}`;

    const { error: upErr } = await admin.storage.from(config.supabase.bucket).upload(path, req.file.buffer, { contentType: mimeType, upsert: false });
    if (upErr) throw new HttpError(500, 'Could not store the document.', upErr.message);
    must(
      await admin.from('documents').insert({
        id: docId,
        use_case_id: req.useCase.id,
        company_id: req.useCase.company_id,
        filename,
        mime_type: mimeType,
        size_bytes: req.file.size,
        storage_path: path,
        source: 'api',
        external_ref: externalRef,
        api_key_id: req.apiKey.id,
      }),
    );

    const wait = String(req.body?.wait ?? 'true') !== 'false' || config.serverless;
    if (!wait) {
      pipeline.process(docId).catch((err) => logger.error('[v1] background processing failed:', err));
      return res.status(202).json({ document: { id: docId, external_ref: externalRef, filename, status: 'processing' } });
    }
    const result = await pipeline.process(docId);
    res.status(201).json({ document: publicDocument(result.document, result.type?.name) });
  });

  router.get('/documents', async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    let q = admin.from('documents').select(DOCUMENT_COLUMNS).eq('use_case_id', req.useCase.id).order('created_at', { ascending: false }).limit(limit);
    const statuses = String(req.query.status || '').split(',').filter((s) => STATUSES.includes(s));
    if (statuses.length) q = q.in('status', statuses);
    if (req.query.external_ref) q = q.eq('external_ref', String(req.query.external_ref));
    if (req.query.created_before) {
      const d = new Date(String(req.query.created_before));
      if (Number.isNaN(d.getTime())) throw new HttpError(400, 'created_before must be an ISO 8601 timestamp.');
      q = q.lt('created_at', d.toISOString());
    }
    const docs = must(await q);
    const names = await typeNames(req.useCase.id);
    res.json({
      documents: docs.map((d) => publicDocument(d, names[d.document_type_id])),
      next_created_before: docs.length === limit ? docs[docs.length - 1].created_at : null,
    });
  });

  router.get('/documents/:id', async (req, res) => {
    const doc = await getDoc(req);
    const names = await typeNames(req.useCase.id);
    res.json({ document: publicDocument(doc, names[doc.document_type_id]) });
  });

  router.post('/documents/:id/reprocess', async (req, res) => {
    const doc = await getDoc(req);
    if (doc.status === 'processing') throw new HttpError(409, 'This document is already being processed.');
    const result = await pipeline.process(doc.id);
    res.json({ document: publicDocument(result.document, result.type?.name) });
  });

  router.get('/documents/:id/file', async (req, res) => {
    const doc = await getDoc(req);
    const { data } = await admin.storage.from(config.supabase.bucket).createSignedUrl(doc.storage_path, 300);
    if (!data?.signedUrl) throw new HttpError(404, 'File not found.');
    res.json({ url: data.signedUrl, expires_in: 300 });
  });

  router.delete('/documents/:id', async (req, res) => {
    const doc = await getDoc(req);
    await admin.storage.from(config.supabase.bucket).remove([doc.storage_path]);
    must(await admin.from('documents').delete().eq('id', doc.id));
    res.status(204).end();
  });

  return router;
}
