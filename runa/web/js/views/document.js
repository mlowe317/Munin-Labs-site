// Document detail and review: preview on the left, type and fields on the right.
// This is where unmatched and low-confidence documents are identified and corrected.

import { api } from '../api.js';
import { busy, confirmDialog, field, h, mount, pct, statusBadge, toast, when } from '../ui.js';
import { editType } from './use-case.js';

const PREVIEWABLE_IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'];

export async function renderDocument(ctx, id) {
  const { main } = ctx;
  mount(main, h('p', { class: 'muted pad' }, 'Loading document…'));
  const data = await api(`/documents/${id}`);
  const { document: doc, document_types: types, runs, file_url: fileUrl, training_example: example } = data;
  const { use_case: uc } = await api(`/use-cases/${doc.use_case_id}`);

  const lastAuto = runs.find((r) => r.kind !== 'review');
  const uncertain = new Set(lastAuto?.detail?.extraction?.uncertain || []);
  const missing = new Set(lastAuto?.detail?.extraction?.missing || []);

  let selectedTypeId = doc.document_type_id || '';
  const fieldsBox = h('div', { class: 'fields-form' });
  let readValues = () => ({});

  function renderFields() {
    const type = types.find((t) => t.id === selectedTypeId);
    if (!type) {
      readValues = () => ({});
      mount(fieldsBox, h('p', { class: 'muted small' }, selectedTypeId === '' && types.length
        ? 'Choose the document type, or confirm that it matches none of them.'
        : 'No fields to fill in.'));
      return;
    }
    const sameType = type.id === doc.document_type_id;
    const values = sameType ? doc.extracted_data || {} : {};
    const controls = type.fields.map((f) => {
      const v = values[f.key];
      let control;
      if (f.type === 'boolean') {
        control = h('select', {}, h('option', { value: '' }, '—'), h('option', { value: 'true', selected: v === true }, 'Yes'), h('option', { value: 'false', selected: v === false }, 'No'));
      } else if (f.type === 'list') {
        control = h('textarea', { rows: 3, value: Array.isArray(v) ? v.join('\n') : v ?? '', placeholder: 'One item per line' });
      } else {
        const inputType = { number: 'number', currency: 'number', integer: 'number', date: 'date' }[f.type] || 'text';
        control = h('input', { type: inputType, step: f.type === 'integer' ? '1' : inputType === 'number' ? 'any' : undefined, value: v ?? '' });
      }
      const flag = sameType && missing.has(f.key) ? 'Required, not found' : sameType && uncertain.has(f.key) ? 'Uncertain' : null;
      const wrap = field(h('span', {}, f.label, f.required ? h('b', { class: 'req' }, ' *') : null, flag ? h('span', { class: 'flag' }, flag) : null), control, f.description || null);
      if (flag) wrap.classList.add('flagged');
      return { f, control, wrap };
    });
    readValues = () => Object.fromEntries(controls.map(({ f, control }) => {
      const raw = control.value.trim();
      if (raw === '') return [f.key, null];
      if (f.type === 'boolean') return [f.key, raw === 'true'];
      if (f.type === 'list') return [f.key, raw.split('\n').map((s) => s.trim()).filter(Boolean)];
      if (['number', 'currency', 'integer'].includes(f.type)) return [f.key, Number(raw)];
      return [f.key, raw];
    }));
    mount(fieldsBox, controls.length ? controls.map((c) => c.wrap) : h('p', { class: 'muted small' }, 'This type has no fields.'));
  }

  const typeSel = h('select', { onchange: (e) => { selectedTypeId = e.target.value; renderFields(); reextract.hidden = !selectedTypeId || selectedTypeId === doc.document_type_id; } },
    h('option', { value: '' }, types.length ? '— None of these types —' : '— No types defined —'),
    types.map((t) => h('option', { value: t.id, selected: t.id === selectedTypeId }, t.name)));

  const reextract = h('button', { class: 'btn btn-small', hidden: true, onclick: busy(async () => {
    await api(`/documents/${doc.id}/process`, { method: 'POST', body: { document_type_id: selectedTypeId } });
    toast('Extracted with the chosen type.', 'ok');
    renderDocument(ctx, doc.id);
  }) }, 'Extract with this type');

  const newTypeBtn = h('button', { class: 'btn btn-small', onclick: busy(async () => {
    toast('Asking Claude to propose a type from this document…');
    const { suggestion } = await api(`/documents/${doc.id}/suggest-type`, { method: 'POST' });
    const created = await editType(uc, null, suggestion);
    if (!created) return;
    await api(`/documents/${doc.id}/process`, { method: 'POST', body: { document_type_id: created.id } });
    renderDocument(ctx, doc.id);
  }) }, '+ New type from this document');

  const addTraining = h('input', { type: 'checkbox', checked: true });
  const notes = h('input', { maxlength: 2000, placeholder: 'Optional note for future extractions (e.g. "total includes VAT")' });

  async function nextInQueue() {
    const { documents: queue } = await api(`/use-cases/${doc.use_case_id}/documents?status=needs_review,unmatched&limit=200`);
    return queue.find((d) => d.id !== doc.id);
  }

  async function confirm(goNext) {
    await api(`/documents/${doc.id}/review`, { method: 'POST', body: {
      document_type_id: selectedTypeId || null,
      data: readValues(),
      add_to_training: addTraining.checked,
      notes: notes.value,
    } });
    toast(selectedTypeId && addTraining.checked ? 'Confirmed and added to training.' : 'Confirmed.', 'ok');
    const next = goNext ? await nextInQueue() : null;
    if (next) location.hash = `#/documents/${next.id}`;
    else if (goNext) {
      toast('The review queue is clear.', 'ok');
      location.hash = `#/use-cases/${doc.use_case_id}/review`;
    } else renderDocument(ctx, doc.id);
  }

  const preview = fileUrl
    ? doc.mime_type === 'application/pdf'
      ? h('iframe', { class: 'preview-frame', src: fileUrl, title: doc.filename })
      : PREVIEWABLE_IMAGES.includes(doc.mime_type)
        ? h('img', { class: 'preview-img', src: fileUrl, alt: doc.filename })
        : h('div', { class: 'empty' }, h('p', {}, 'This file type cannot be previewed in the browser.'), h('a', { class: 'btn', href: fileUrl, target: '_blank', rel: 'noopener' }, 'Download'))
    : h('div', { class: 'empty' }, h('p', {}, 'The file is not available.'));

  renderFields();
  const needsAttention = ['needs_review', 'unmatched', 'failed'].includes(doc.status);

  mount(main,
    h('div', { class: 'page-head' },
      h('div', {},
        h('a', { class: 'small', href: `#/use-cases/${doc.use_case_id}/${needsAttention ? 'review' : 'documents'}` }, `← ${uc.name}`),
        h('h1', { class: 'doc-title' }, doc.filename),
        h('div', { class: 'row small muted' }, statusBadge(doc.status), `Confidence ${pct(doc.confidence)}`, `· ${doc.source === 'api' ? 'API' : 'Upload'}`,
          doc.external_ref ? `· Ref ${doc.external_ref}` : null, `· ${when(doc.created_at)}`, doc.page_count ? `· ${doc.page_count} page${doc.page_count > 1 ? 's' : ''}` : null))),
    h('div', { class: 'review-layout' },
      h('div', { class: 'card preview' }, preview),
      h('div', { class: 'stack' },
        doc.status === 'failed'
          ? h('div', { class: 'callout callout-error' }, h('div', {}, h('strong', {}, 'Processing failed. '), doc.error || ''),
              h('button', { class: 'btn btn-small', onclick: busy(async () => { await api(`/documents/${doc.id}/process`, { method: 'POST', body: { force: true } }); renderDocument(ctx, doc.id); }) }, 'Retry'))
          : null,
        doc.classification_reason ? h('div', { class: 'callout' }, h('div', {}, h('strong', {}, doc.status === 'reviewed' ? 'Reviewed. ' : 'Why: '), doc.classification_reason)) : null,
        h('div', { class: 'card stack' },
          h('h2', {}, 'Document type'),
          h('div', { class: 'row' }, typeSel, reextract),
          doc.status === 'unmatched' || !types.length ? h('div', {}, newTypeBtn) : null),
        h('div', { class: 'card stack' },
          h('h2', {}, 'Extracted fields'),
          fieldsBox,
          h('label', { class: 'check' }, addTraining, example ? 'Update training example' : 'Use as a training example'),
          notes,
          h('div', { class: 'actions' },
            h('button', { class: 'btn', onclick: busy(() => confirm(false)) }, 'Confirm'),
            h('button', { class: 'btn btn-primary', onclick: busy(() => confirm(true)) }, 'Confirm & next'))),
        h('details', { class: 'card' }, h('summary', {}, 'Document text'), data.document.ocr_text
          ? h('pre', { class: 'ocr' }, data.document.ocr_text)
          : h('p', { class: 'muted small' }, 'No OCR text: Document AI is not configured, so Claude read the file directly.')),
        h('details', { class: 'card' }, h('summary', {}, `History (${runs.length})`),
          runs.map((r) => h('div', { class: 'run' },
            h('div', { class: 'small' }, h('strong', {}, { auto: 'Automatic', forced_type: 'Extracted with chosen type', review: 'Reviewed' }[r.kind]),
              ` · ${types.find((t) => t.id === r.document_type_id)?.name || 'no type'} · ${pct(r.confidence)} · ${when(r.created_at)}${r.model ? ` · ${r.model}` : ''}`),
            r.data ? h('pre', { class: 'json' }, JSON.stringify(r.data, null, 2)) : null))),
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-small', onclick: busy(async () => {
            await api(`/documents/${doc.id}/process`, { method: 'POST', body: { force: true } });
            toast('Re-processed.', 'ok');
            renderDocument(ctx, doc.id);
          }) }, 'Re-run automatic processing'),
          h('span', { class: 'spacer' }),
          h('button', { class: 'btn btn-small btn-danger-ghost', onclick: busy(async () => {
            if (!(await confirmDialog('Delete this document and its results?', { okText: 'Delete', danger: true }))) return;
            await api(`/documents/${doc.id}`, { method: 'DELETE' });
            location.hash = `#/use-cases/${doc.use_case_id}/documents`;
          }) }, 'Delete document')))));
}
