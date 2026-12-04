// The document pipeline: OCR (Document AI) -> classify (Claude) -> extract (Claude)
// -> decide status -> store result -> notify webhook. Also applies human reviews.
//
// Runs with the service-role client; callers check that the user or API key
// may act on the document before calling in.

import { cleanExtracted } from './fields.js';
import { sniffMimeType } from './filetype.js';
import { HttpError, must } from './supabase.js';

const TRAINING_TEXT_LIMIT = 20_000;

export const DOCUMENT_COLUMNS =
  'id, company_id, use_case_id, document_type_id, filename, mime_type, size_bytes, storage_path, source, external_ref, status, confidence, classification_reason, extracted_data, page_count, error, uploaded_by, api_key_id, reviewed_by, reviewed_at, processed_at, created_at, updated_at';

// The shape returned by the public API and sent to webhooks.
export function publicDocument(doc, typeName) {
  return {
    id: doc.id,
    external_ref: doc.external_ref ?? null,
    filename: doc.filename,
    mime_type: doc.mime_type,
    status: doc.status,
    document_type: typeName ?? null,
    confidence: doc.confidence == null ? null : Number(doc.confidence),
    data: doc.extracted_data ?? null,
    reason: doc.classification_reason ?? null,
    error: doc.error ?? null,
    page_count: doc.page_count ?? null,
    created_at: doc.created_at,
    processed_at: doc.processed_at ?? null,
    reviewed_at: doc.reviewed_at ?? null,
  };
}

// Decides where a processed document goes. Exported for tests.
export function decideStatus({ type, classConfidence, extractConfidence, missing, uncertain, threshold }) {
  if (!type) return 'unmatched';
  const t = Number(threshold);
  if (classConfidence < t || extractConfidence < t || missing.length > 0 || uncertain.length > 0) return 'needs_review';
  return 'processed';
}

export function createPipeline({ db, bucket, docai, llm, webhooks, logger = console }) {
  async function loadUseCase(useCaseId) {
    const useCase = must(await db.from('use_cases').select('*').eq('id', useCaseId).single(), { notFound: 'Use case not found' });
    const types = must(await db.from('document_types').select('*').eq('use_case_id', useCaseId).order('name'));
    const examples = must(
      await db.from('training_examples').select('*').eq('use_case_id', useCaseId).order('created_at', { ascending: false }).limit(200),
    );
    return { useCase, types, examples };
  }

  async function download(path) {
    const { data, error } = await db.storage.from(bucket).download(path);
    if (error) throw new Error(`Could not read the stored file: ${error.message}`);
    return Buffer.from(await data.arrayBuffer());
  }

  async function notify(useCase, event, doc, types) {
    if (!webhooks || !useCase.webhook_url) return;
    const typeName = types.find((t) => t.id === doc.document_type_id)?.name;
    try {
      await webhooks.deliver({ useCase, event, document: publicDocument(doc, typeName) });
    } catch (err) {
      logger.error('[webhook] delivery crashed:', err);
    }
  }

  async function process(documentId, { forceTypeId = null, userId = null, rerunOcr = false } = {}) {
    let doc = must(await db.from('documents').select('*').eq('id', documentId).single(), { notFound: 'Document not found' });
    const { useCase, types, examples } = await loadUseCase(doc.use_case_id);
    must(await db.from('documents').update({ status: 'processing', error: null }).eq('id', doc.id).select('id').single());

    try {
      // 1. OCR, once per document unless asked again.
      let text = rerunOcr ? null : doc.ocr_text;
      let entities = [];
      let file = null;
      const processor = useCase.docai_processor_id;
      if (!text) {
        const content = await download(doc.storage_path);
        const mimeType = sniffMimeType(content);
        if (!mimeType) throw new HttpError(400, 'The file is not a PDF or a supported image.');
        if (mimeType !== doc.mime_type) {
          must(await db.from('documents').update({ mime_type: mimeType }).eq('id', doc.id).select('id').single());
          doc.mime_type = mimeType;
        }
        if (docai.configured || processor) {
          const ocr = await docai.process({ content, mimeType, processorOverride: processor });
          text = ocr.text;
          entities = ocr.entities;
          must(await db.from('documents').update({ ocr_text: text, page_count: ocr.pageCount }).eq('id', doc.id).select('id').single());
        } else {
          // Without Document AI, Claude reads the PDF or image directly.
          file = { content, mimeType };
        }
      }
      const document = { text, entities, file };

      // 2. Classify (or take the reviewer's choice).
      let type;
      let classConfidence;
      let reason;
      let model = null;
      if (forceTypeId) {
        type = types.find((t) => t.id === forceTypeId);
        if (!type) throw new HttpError(400, 'That document type is not part of this use case.');
        classConfidence = 1;
        reason = 'Document type chosen by a reviewer.';
      } else {
        const c = await llm.classify({ useCase, types, examples, document });
        type = c.documentType;
        classConfidence = c.confidence;
        reason = c.reason;
        model = c.model;
      }

      // 3. Extract.
      let extracted = null;
      let extraction = { confidence: 0, uncertain: [], notes: '', missing: [] };
      if (type) {
        const e = await llm.extract({ useCase, type, examples, document });
        const cleaned = cleanExtracted(type.fields, e.data);
        extracted = cleaned.data;
        extraction = { confidence: e.confidence, uncertain: e.uncertain, notes: e.notes, missing: cleaned.missing };
        model = e.model || model;
      }

      const status = decideStatus({
        type,
        classConfidence,
        extractConfidence: type?.fields.length ? extraction.confidence : 1,
        missing: extraction.missing,
        uncertain: extraction.uncertain,
        threshold: useCase.confidence_threshold,
      });
      const confidence = type ? Math.min(classConfidence, type.fields.length ? extraction.confidence : 1) : classConfidence;

      doc = must(
        await db
          .from('documents')
          .update({
            status,
            document_type_id: type?.id ?? null,
            confidence: round3(confidence),
            classification_reason: reason,
            extracted_data: extracted,
            processed_at: new Date().toISOString(),
            error: null,
          })
          .eq('id', doc.id)
          .select(DOCUMENT_COLUMNS)
          .single(),
      );

      must(
        await db.from('extraction_runs').insert({
          document_id: doc.id,
          use_case_id: doc.use_case_id,
          company_id: doc.company_id,
          document_type_id: type?.id ?? null,
          kind: forceTypeId ? 'forced_type' : 'auto',
          model,
          confidence: round3(confidence),
          data: extracted,
          detail: { status, classification: { confidence: classConfidence, reason }, extraction, entities, ocr: Boolean(text) ? 'document_ai' : 'claude' },
          created_by: userId,
        }),
      );

      await notify(useCase, 'document.processed', doc, types);
      return { document: doc, type: type ?? null };
    } catch (err) {
      const message = err instanceof HttpError ? err.message : err.message || 'Processing failed';
      logger.error(`[pipeline] ${doc.id} failed:`, err);
      doc = must(
        await db.from('documents').update({ status: 'failed', error: message.slice(0, 1000) }).eq('id', doc.id).select(DOCUMENT_COLUMNS).single(),
      );
      await notify(useCase, 'document.failed', doc, types);
      if (err instanceof HttpError) throw err;
      return { document: doc, type: null, error: message };
    }
  }

  // Applies a reviewer's decision. documentTypeId null confirms "none of our types".
  async function review(documentId, { documentTypeId, data, addToTraining = true, notes = '', userId }) {
    const doc = must(await db.from('documents').select('*').eq('id', documentId).single(), { notFound: 'Document not found' });
    const { useCase, types } = await loadUseCase(doc.use_case_id);
    const type = documentTypeId ? types.find((t) => t.id === documentTypeId) : null;
    if (documentTypeId && !type) throw new HttpError(400, 'That document type is not part of this use case.');
    const cleaned = type ? cleanExtracted(type.fields, data || {}) : { data: null, missing: [] };

    const updated = must(
      await db
        .from('documents')
        .update({
          status: 'reviewed',
          document_type_id: type?.id ?? null,
          extracted_data: cleaned.data,
          confidence: 1,
          classification_reason: type ? 'Confirmed by a reviewer.' : 'Reviewer confirmed this matches no document type.',
          reviewed_by: userId,
          reviewed_at: new Date().toISOString(),
          error: null,
        })
        .eq('id', doc.id)
        .select(DOCUMENT_COLUMNS)
        .single(),
    );

    must(
      await db.from('extraction_runs').insert({
        document_id: doc.id,
        use_case_id: doc.use_case_id,
        company_id: doc.company_id,
        document_type_id: type?.id ?? null,
        kind: 'review',
        confidence: 1,
        data: cleaned.data,
        detail: { missing: cleaned.missing, notes },
        created_by: userId,
      }),
    );

    let trainingExample = null;
    if (type && addToTraining) {
      trainingExample = must(
        await db
          .from('training_examples')
          .upsert(
            {
              use_case_id: doc.use_case_id,
              company_id: doc.company_id,
              document_type_id: type.id,
              document_id: doc.id,
              text_excerpt: (doc.ocr_text || '').slice(0, TRAINING_TEXT_LIMIT),
              expected_fields: cleaned.data,
              notes: String(notes || '').slice(0, 2000),
              created_by: userId,
            },
            { onConflict: 'document_id,document_type_id' },
          )
          .select('id')
          .single(),
      );
    }

    await notify(useCase, 'document.reviewed', updated, types);
    return { document: updated, type, missing: cleaned.missing, trainingExample };
  }

  return { process, review, loadUseCase, download };
}

function round3(n) {
  return Math.round(Number(n) * 1000) / 1000;
}
