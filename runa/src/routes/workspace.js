// Use cases and everything inside them: document types, documents, review,
// training examples, API keys, webhooks, stats and export. All routes need a
// signed-in user and an active company (X-Company-Id).

import crypto from 'node:crypto';
import express from 'express';
import { HttpError, must } from '../supabase.js';
import { documentTypeInput, safeFilename, useCaseInput } from '../validate.js';
import { isUuid, requireCompany, requireRole } from '../auth.js';
import { generateApiKey } from '../apikeys.js';
import { ALLOWED_MIME_TYPES, MAX_UPLOAD_BYTES } from '../config.js';
import { DOCUMENT_COLUMNS, publicDocument } from '../pipeline.js';
import { assertPublicHttpsUrl } from '../webhooks.js';

const STATUSES = ['uploaded', 'processing', 'processed', 'needs_review', 'unmatched', 'reviewed', 'failed'];
const USE_CASE_COLUMNS =
  'id, company_id, name, description, instructions, llm_model, confidence_threshold, docai_processor_id, webhook_url, archived, created_at, updated_at';

export function workspaceRoutes(ctx) {
  const { admin, pipeline, llm, webhooks, config } = ctx;
  const router = express.Router();
  router.use(requireCompany(ctx));
  const adminOnly = requireRole('owner', 'admin');

  function id(v, what = 'Item') {
    if (!isUuid(v)) throw new HttpError(404, `${what} not found.`);
    return v;
  }

  async function getUseCase(req, useCaseId = req.params.useCaseId) {
    return must(
      await req.db.from('use_cases').select(USE_CASE_COLUMNS).eq('id', id(useCaseId, 'Use case')).eq('company_id', req.company.id).single(),
      { notFound: 'Use case not found.' },
    );
  }

  async function getDocument(req, columns = DOCUMENT_COLUMNS) {
    return must(
      await req.db.from('documents').select(columns).eq('id', id(req.params.documentId, 'Document')).eq('company_id', req.company.id).single(),
      { notFound: 'Document not found.' },
    );
  }

  // --- Use cases -----------------------------------------------------------

  router.get('/use-cases', async (req, res) => {
    const useCases = must(
      await req.db.from('use_cases').select(USE_CASE_COLUMNS).eq('company_id', req.company.id).order('archived').order('created_at', { ascending: false }),
    );
    // Review-queue size per use case, for the overview cards.
    const counts = await Promise.all(
      useCases.map(async (u) => {
        const [total, queue] = await Promise.all([
          req.db.from('documents').select('id', { count: 'exact', head: true }).eq('use_case_id', u.id),
          req.db.from('documents').select('id', { count: 'exact', head: true }).eq('use_case_id', u.id).in('status', ['needs_review', 'unmatched']),
        ]);
        return { documents: total.count ?? 0, review: queue.count ?? 0 };
      }),
    );
    res.json({ use_cases: useCases.map((u, i) => ({ ...u, counts: counts[i] })) });
  });

  router.post('/use-cases', async (req, res) => {
    const input = useCaseInput(req.body);
    if (input.webhook_url && !['owner', 'admin'].includes(req.company.role)) throw new HttpError(403, 'Only a company owner or admin can set a webhook.');
    if (input.webhook_url) await checkWebhook(input.webhook_url);
    const useCase = must(
      await req.db.from('use_cases').insert({ ...input, company_id: req.company.id, created_by: req.user.id }).select(USE_CASE_COLUMNS).single(),
    );
    res.status(201).json({ use_case: useCase });
  });

  router.get('/use-cases/:useCaseId', async (req, res) => {
    const useCase = await getUseCase(req);
    const types = must(await req.db.from('document_types').select('*').eq('use_case_id', useCase.id).order('name'));
    res.json({ use_case: useCase, document_types: types });
  });

  router.patch('/use-cases/:useCaseId', async (req, res) => {
    await getUseCase(req);
    const input = useCaseInput(req.body, { partial: true });
    if ('webhook_url' in input && !['owner', 'admin'].includes(req.company.role)) throw new HttpError(403, 'Only a company owner or admin can change the webhook.');
    if (input.webhook_url) await checkWebhook(input.webhook_url);
    const useCase = must(await req.db.from('use_cases').update(input).eq('id', req.params.useCaseId).select(USE_CASE_COLUMNS).single());
    res.json({ use_case: useCase });
  });

  router.delete('/use-cases/:useCaseId', adminOnly, async (req, res) => {
    const useCase = await getUseCase(req);
    await removeStoredFiles(`${useCase.company_id}/${useCase.id}`);
    must(await admin.from('use_cases').delete().eq('id', useCase.id));
    res.status(204).end();
  });

  router.get('/use-cases/:useCaseId/stats', async (req, res) => {
    const useCase = await getUseCase(req);
    const results = await Promise.all(
      STATUSES.map((s) => req.db.from('documents').select('id', { count: 'exact', head: true }).eq('use_case_id', useCase.id).eq('status', s)),
    );
    const byStatus = Object.fromEntries(STATUSES.map((s, i) => [s, results[i].count ?? 0]));
    const { count: examples } = await req.db.from('training_examples').select('id', { count: 'exact', head: true }).eq('use_case_id', useCase.id);
    res.json({ by_status: byStatus, total: Object.values(byStatus).reduce((a, b) => a + b, 0), training_examples: examples ?? 0 });
  });

  // --- Document types ------------------------------------------------------

  router.post('/use-cases/:useCaseId/document-types', async (req, res) => {
    const useCase = await getUseCase(req);
    const input = documentTypeInput(req.body);
    const type = must(
      await req.db.from('document_types').insert({ ...input, use_case_id: useCase.id, company_id: req.company.id }).select('*').single(),
    );
    res.status(201).json({ document_type: type });
  });

  router.patch('/document-types/:typeId', async (req, res) => {
    const input = documentTypeInput(req.body, { partial: true });
    const type = must(
      await req.db.from('document_types').update(input).eq('id', id(req.params.typeId, 'Document type')).eq('company_id', req.company.id).select('*').single(),
      { notFound: 'Document type not found.' },
    );
    res.json({ document_type: type });
  });

  router.delete('/document-types/:typeId', async (req, res) => {
    must(await req.db.from('document_types').delete().eq('id', id(req.params.typeId, 'Document type')).eq('company_id', req.company.id));
    res.status(204).end();
  });

  // --- Documents -----------------------------------------------------------

  router.get('/use-cases/:useCaseId/documents', async (req, res) => {
    const useCase = await getUseCase(req);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    let q = req.db
      .from('documents')
      .select(`${DOCUMENT_COLUMNS}, document_types(name)`, { count: 'exact' })
      .eq('use_case_id', useCase.id)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);
    const statuses = String(req.query.status || '').split(',').filter((s) => STATUSES.includes(s));
    if (statuses.length) q = q.in('status', statuses);
    if (isUuid(req.query.type)) q = q.eq('document_type_id', req.query.type);
    if (req.query.q) q = q.ilike('filename', `%${String(req.query.q).replace(/[%_\\]/g, '\\$&').slice(0, 100)}%`);
    const { data, count, error } = await q;
    must({ data, error });
    res.json({ documents: data.map(flattenType), total: count ?? data.length, limit, offset });
  });

  // Step 1 of an upload: create the row and a one-time signed upload URL. The
  // browser sends the file straight to Supabase Storage, so large files never
  // pass through this server (or a serverless body limit).
  router.post('/use-cases/:useCaseId/documents', async (req, res) => {
    const useCase = await getUseCase(req);
    if (useCase.archived) throw new HttpError(400, 'This use case is archived.');
    const mimeType = String(req.body?.mime_type || '');
    const size = Number(req.body?.size_bytes || 0);
    if (!ALLOWED_MIME_TYPES.includes(mimeType)) throw new HttpError(400, `Unsupported file type. Upload a PDF or an image (${ALLOWED_MIME_TYPES.join(', ')}).`);
    if (!size || size > MAX_UPLOAD_BYTES) throw new HttpError(400, 'Files must be between 1 byte and 20 MB.');
    const docId = crypto.randomUUID();
    const filename = String(req.body?.filename || 'document').slice(0, 255);
    const path = `${req.company.id}/${useCase.id}/${docId}/${safeFilename(filename)}`;
    const doc = must(
      await req.db
        .from('documents')
        .insert({
          id: docId,
          use_case_id: useCase.id,
          company_id: req.company.id,
          filename,
          mime_type: mimeType,
          size_bytes: size,
          storage_path: path,
          source: 'upload',
          uploaded_by: req.user.id,
        })
        .select(DOCUMENT_COLUMNS)
        .single(),
    );
    const { data: upload, error } = await admin.storage.from(config.supabase.bucket).createSignedUploadUrl(path);
    if (error) {
      await admin.from('documents').delete().eq('id', docId);
      throw new HttpError(500, 'Could not prepare the upload.', error.message);
    }
    res.status(201).json({ document: doc, upload: { bucket: config.supabase.bucket, path: upload.path, token: upload.token } });
  });

  router.get('/documents/:documentId', async (req, res) => {
    const doc = await getDocument(req, `${DOCUMENT_COLUMNS}, ocr_text`);
    const [types, runs, signed, example] = await Promise.all([
      req.db.from('document_types').select('*').eq('use_case_id', doc.use_case_id).order('name'),
      req.db.from('extraction_runs').select('id, kind, model, confidence, data, detail, document_type_id, created_by, created_at').eq('document_id', doc.id).order('created_at', { ascending: false }).limit(20),
      admin.storage.from(config.supabase.bucket).createSignedUrl(doc.storage_path, 600),
      req.db.from('training_examples').select('id, document_type_id').eq('document_id', doc.id).maybeSingle(),
    ]);
    res.json({
      document: doc,
      document_types: must(types),
      runs: must(runs),
      file_url: signed.data?.signedUrl ?? null,
      training_example: example.data ?? null,
    });
  });

  // Step 2 of an upload, and "re-run" afterwards. Optionally forces a type.
  router.post('/documents/:documentId/process', async (req, res) => {
    const doc = await getDocument(req, 'id, status, use_case_id');
    if (doc.status === 'processing' && !req.body?.force) throw new HttpError(409, 'This document is already being processed.');
    const forceTypeId = req.body?.document_type_id ? id(req.body.document_type_id, 'Document type') : null;
    const result = await pipeline.process(doc.id, { forceTypeId, userId: req.user.id, rerunOcr: Boolean(req.body?.rerun_ocr) });
    res.json({ document: { ...result.document, document_type_name: result.type?.name ?? null }, error: result.error ?? null });
  });

  router.post('/documents/:documentId/review', async (req, res) => {
    const doc = await getDocument(req, 'id');
    const typeId = req.body?.document_type_id ? id(req.body.document_type_id, 'Document type') : null;
    const data = req.body?.data && typeof req.body.data === 'object' ? req.body.data : {};
    const result = await pipeline.review(doc.id, {
      documentTypeId: typeId,
      data,
      addToTraining: req.body?.add_to_training !== false,
      notes: req.body?.notes,
      userId: req.user.id,
    });
    res.json({ document: result.document, missing: result.missing, training_example: result.trainingExample });
  });

  // Asks Claude to propose a new document type from an unmatched document.
  router.post('/documents/:documentId/suggest-type', async (req, res) => {
    const doc = await getDocument(req, 'id, use_case_id, storage_path, mime_type, ocr_text');
    const { useCase, types } = await pipeline.loadUseCase(doc.use_case_id);
    const document = doc.ocr_text
      ? { text: doc.ocr_text }
      : { file: { content: await pipeline.download(doc.storage_path), mimeType: doc.mime_type } };
    const suggestion = await llm.suggestType({ useCase, types, document });
    const { fields } = documentTypeInput({ name: suggestion.name || 'New type', fields: suggestion.fields || [] });
    res.json({ suggestion: { name: suggestion.name, description: suggestion.description, fields } });
  });

  router.delete('/documents/:documentId', async (req, res) => {
    const doc = await getDocument(req, 'id, storage_path');
    await admin.storage.from(config.supabase.bucket).remove([doc.storage_path]);
    must(await admin.from('documents').delete().eq('id', doc.id));
    res.status(204).end();
  });

  // CSV of results, one column per field of the chosen type (or all types).
  router.get('/use-cases/:useCaseId/export.csv', async (req, res) => {
    const useCase = await getUseCase(req);
    const types = must(await req.db.from('document_types').select('id, name, fields').eq('use_case_id', useCase.id));
    let q = req.db
      .from('documents')
      .select('id, external_ref, filename, status, document_type_id, confidence, extracted_data, created_at, reviewed_at')
      .eq('use_case_id', useCase.id)
      .order('created_at', { ascending: false })
      .limit(10_000);
    const statuses = String(req.query.status || '').split(',').filter((s) => STATUSES.includes(s));
    if (statuses.length) q = q.in('status', statuses);
    if (isUuid(req.query.type)) q = q.eq('document_type_id', req.query.type);
    const docs = must(await q);
    const typeName = Object.fromEntries(types.map((t) => [t.id, t.name]));
    const relevant = isUuid(req.query.type) ? types.filter((t) => t.id === req.query.type) : types;
    const fieldKeys = [...new Set(relevant.flatMap((t) => t.fields.map((f) => f.key)))];
    const header = ['id', 'external_ref', 'filename', 'status', 'document_type', 'confidence', 'created_at', 'reviewed_at', ...fieldKeys];
    const rows = docs.map((d) => [
      d.id, d.external_ref, d.filename, d.status, typeName[d.document_type_id] ?? '', d.confidence, d.created_at, d.reviewed_at,
      ...fieldKeys.map((k) => d.extracted_data?.[k]),
    ]);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${safeFilename(useCase.name)}-results.csv"`);
    res.send([header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n'));
  });

  // --- Training examples ---------------------------------------------------

  router.get('/use-cases/:useCaseId/training-examples', async (req, res) => {
    const useCase = await getUseCase(req);
    const examples = must(
      await req.db
        .from('training_examples')
        .select('id, document_type_id, document_id, expected_fields, notes, created_at, text_excerpt, document_types(name), documents(filename)')
        .eq('use_case_id', useCase.id)
        .order('created_at', { ascending: false }),
    );
    res.json({
      training_examples: examples.map(({ document_types: t, documents: d, text_excerpt: text, ...e }) => ({
        ...e,
        document_type_name: t?.name ?? null,
        filename: d?.filename ?? null,
        excerpt: (text || '').slice(0, 400),
        has_text: Boolean(text),
      })),
    });
  });

  router.patch('/training-examples/:exampleId', async (req, res) => {
    const update = {};
    if (req.body?.expected_fields && typeof req.body.expected_fields === 'object') update.expected_fields = req.body.expected_fields;
    if (typeof req.body?.notes === 'string') update.notes = req.body.notes.slice(0, 2000);
    const example = must(
      await req.db.from('training_examples').update(update).eq('id', id(req.params.exampleId, 'Example')).eq('company_id', req.company.id).select('id, expected_fields, notes').single(),
      { notFound: 'Example not found.' },
    );
    res.json({ training_example: example });
  });

  router.delete('/training-examples/:exampleId', async (req, res) => {
    must(await req.db.from('training_examples').delete().eq('id', id(req.params.exampleId, 'Example')).eq('company_id', req.company.id));
    res.status(204).end();
  });

  // --- API keys and webhooks (owners and admins) ---------------------------

  router.get('/use-cases/:useCaseId/api-keys', adminOnly, async (req, res) => {
    const useCase = await getUseCase(req);
    const keys = must(
      await req.db.from('api_keys').select('id, name, key_prefix, created_at, last_used_at, revoked_at').eq('use_case_id', useCase.id).order('created_at', { ascending: false }),
    );
    res.json({ api_keys: keys });
  });

  router.post('/use-cases/:useCaseId/api-keys', adminOnly, async (req, res) => {
    const useCase = await getUseCase(req);
    const name = String(req.body?.name || '').trim().slice(0, 80) || 'API key';
    const { key, prefix, hash } = generateApiKey();
    const row = must(
      await admin
        .from('api_keys')
        .insert({ use_case_id: useCase.id, company_id: req.company.id, name, key_prefix: prefix, key_hash: hash, created_by: req.user.id })
        .select('id, name, key_prefix, created_at')
        .single(),
    );
    // The full key is returned once and never stored.
    res.status(201).json({ api_key: row, key });
  });

  router.delete('/api-keys/:keyId', adminOnly, async (req, res) => {
    must(
      await admin.from('api_keys').update({ revoked_at: new Date().toISOString() }).eq('id', id(req.params.keyId, 'API key')).eq('company_id', req.company.id),
    );
    res.status(204).end();
  });

  router.get('/use-cases/:useCaseId/webhook', adminOnly, async (req, res) => {
    const useCase = await getUseCase(req);
    const secret = must(await req.db.from('use_case_secrets').select('webhook_secret').eq('use_case_id', useCase.id).single());
    const deliveries = must(
      await req.db.from('webhook_deliveries').select('id, event, document_id, status_code, error, created_at').eq('use_case_id', useCase.id).order('created_at', { ascending: false }).limit(25),
    );
    res.json({ webhook_url: useCase.webhook_url, secret: secret.webhook_secret, deliveries });
  });

  router.post('/use-cases/:useCaseId/webhook/rotate', adminOnly, async (req, res) => {
    const useCase = await getUseCase(req);
    const secret = crypto.randomBytes(24).toString('hex');
    must(await admin.from('use_case_secrets').update({ webhook_secret: secret }).eq('use_case_id', useCase.id));
    res.json({ secret });
  });

  router.post('/use-cases/:useCaseId/webhook/test', adminOnly, async (req, res) => {
    const useCase = await getUseCase(req);
    if (!useCase.webhook_url) throw new HttpError(400, 'Set a webhook URL first.');
    const result = await webhooks.deliver({
      useCase,
      event: 'ping',
      document: publicDocument({ id: null, filename: 'example.pdf', mime_type: 'application/pdf', status: 'processed', created_at: new Date().toISOString(), extracted_data: { example: true } }, 'Example'),
    });
    res.json(result);
  });

  async function removeStoredFiles(prefix) {
    // Storage has no recursive delete; list per document folder and remove.
    const bucket = admin.storage.from(config.supabase.bucket);
    const { data: folders } = await bucket.list(prefix, { limit: 10_000 });
    for (const folder of folders || []) {
      const { data: files } = await bucket.list(`${prefix}/${folder.name}`);
      if (files?.length) await bucket.remove(files.map((f) => `${prefix}/${folder.name}/${f.name}`));
    }
  }

  return router;
}

async function checkWebhook(url) {
  try {
    await assertPublicHttpsUrl(url);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
}

function flattenType({ document_types: t, ...doc }) {
  return { ...doc, document_type_name: t?.name ?? null };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = Array.isArray(v) ? v.join('; ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Neutralise spreadsheet formula injection.
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
