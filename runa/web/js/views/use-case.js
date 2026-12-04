// One use case, in tabs: documents, review queue, document types, training,
// API & webhooks, settings.

import { api, uploadDocument } from '../api.js';
import { busy, bytes, confirmDialog, empty, field, h, modal, mount, pct, statusBadge, STATUS_LABELS, toast, when } from '../ui.js';

const TABS = [
  ['documents', 'Documents'],
  ['review', 'Review queue'],
  ['types', 'Document types'],
  ['training', 'Training'],
  ['api', 'API & webhooks'],
  ['settings', 'Settings'],
];
const FIELD_TYPES = ['text', 'number', 'integer', 'currency', 'date', 'boolean', 'list'];
const MODELS = [
  ['claude-opus-5-5', 'Claude Opus 5.5 (most accurate)'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5 (faster, lower cost)'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5 (fastest, lowest cost)'],
];

export async function renderUseCase(ctx, id, tab) {
  const { main, state } = ctx;
  mount(main, h('p', { class: 'muted pad' }, 'Loading…'));
  const { use_case: uc, document_types: types } = await api(`/use-cases/${id}`);
  const isAdmin = ['owner', 'admin'].includes(state.company.role);
  const body = h('div', { class: 'tab-body' });

  mount(main,
    h('div', { class: 'page-head' },
      h('div', {},
        h('a', { class: 'small', href: '#/' }, '← Use cases'),
        h('h1', {}, uc.name, uc.archived ? h('span', { class: 'badge' }, 'Archived') : null),
        uc.description ? h('p', { class: 'muted' }, uc.description) : null)),
    h('nav', { class: 'tabs' }, TABS.map(([key, label]) => h('a', { href: `#/use-cases/${id}/${key}`, class: key === tab ? 'active' : '' }, label))),
    body);

  const view = { documents, review, types: typesTab, training, api: apiTab, settings }[tab] || documents;
  await view({ ...ctx, uc, types, body, isAdmin });
}

// --- Documents ---------------------------------------------------------------

async function documents(ctx) {
  const { uc, types, body } = ctx;
  const filters = { status: '', type: '', q: '', offset: 0 };
  const stats = h('div', { class: 'stats' });
  const table = h('div');
  const queue = h('ul', { class: 'upload-queue' });

  async function loadStats() {
    const s = await api(`/use-cases/${uc.id}/stats`);
    mount(stats, ['processed', 'reviewed', 'needs_review', 'unmatched', 'failed'].map((k) =>
      h('button', { class: `stat stat-${k}`, onclick: () => { filters.status = k; statusSel.value = k; filters.offset = 0; load(); } },
        h('strong', {}, s.by_status[k] ?? 0), h('span', {}, STATUS_LABELS[k]))),
      h('div', { class: 'stat stat-total' }, h('strong', {}, s.total), h('span', {}, 'Total')));
  }

  async function load() {
    const params = new URLSearchParams({ limit: 50, offset: filters.offset });
    if (filters.status) params.set('status', filters.status);
    if (filters.type) params.set('type', filters.type);
    if (filters.q) params.set('q', filters.q);
    const { documents: docs, total } = await api(`/use-cases/${uc.id}/documents?${params}`);
    mount(table, docs.length ? docTable(docs) : empty('No documents', filters.status || filters.q || filters.type ? 'Nothing matches these filters.' : 'Drop files above to process your first documents.'),
      total > 50
        ? h('div', { class: 'pager' },
            h('button', { class: 'btn btn-small', disabled: filters.offset === 0, onclick: () => { filters.offset -= 50; load(); } }, '← Newer'),
            h('span', { class: 'muted small' }, `${filters.offset + 1}–${Math.min(filters.offset + 50, total)} of ${total}`),
            h('button', { class: 'btn btn-small', disabled: filters.offset + 50 >= total, onclick: () => { filters.offset += 50; load(); } }, 'Older →'))
        : null);
  }

  const statusSel = h('select', { onchange: (e) => { filters.status = e.target.value; filters.offset = 0; load(); } },
    h('option', { value: '' }, 'All statuses'), Object.entries(STATUS_LABELS).map(([k, v]) => h('option', { value: k }, v)));
  const typeSel = h('select', { onchange: (e) => { filters.type = e.target.value; filters.offset = 0; load(); } },
    h('option', { value: '' }, 'All types'), types.map((t) => h('option', { value: t.id }, t.name)));
  let timer;
  const search = h('input', { type: 'search', placeholder: 'Search file name', oninput: (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => { filters.q = e.target.value.trim(); filters.offset = 0; load(); }, 300);
  } });

  const exportBtn = h('button', { class: 'btn', onclick: busy(async () => {
    const params = new URLSearchParams();
    if (filters.status) params.set('status', filters.status);
    if (filters.type) params.set('type', filters.type);
    const res = await api(`/use-cases/${uc.id}/export.csv?${params}`, { raw: true });
    const url = URL.createObjectURL(await res.blob());
    h('a', { href: url, download: `${uc.name}-results.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }) }, 'Export CSV');

  async function handleFiles(files) {
    if (uc.archived) return toast('This use case is archived.', 'error');
    if (!types.length) toast('No document types yet: every document will be unmatched until you add some.', 'error');
    for (const file of files) {
      const item = h('li', {}, h('span', { class: 'file-name' }, file.name), h('span', { class: 'muted small' }, ` ${bytes(file.size)}`), h('span', { class: 'q-status' }, 'Uploading…'));
      queue.prepend(item);
      const statusEl = item.querySelector('.q-status');
      try {
        const res = await uploadDocument(uc.id, file);
        const d = res.document;
        statusEl.replaceChildren(statusBadge(d.status), d.document_type_name ? ` ${d.document_type_name}` : '', ' ',
          h('a', { href: `#/documents/${d.id}` }, d.status === 'needs_review' || d.status === 'unmatched' ? 'Review' : 'Open'));
        if (res.error) statusEl.append(h('span', { class: 'error-text small' }, ` ${res.error}`));
      } catch (err) {
        statusEl.replaceChildren(h('span', { class: 'error-text' }, err.message));
      }
      loadStats();
      load();
    }
  }

  mount(body,
    stats,
    dropZone(handleFiles, 'PDFs and images up to 20 MB. Each file is OCR\'d, classified and extracted as it uploads.'),
    queue,
    h('div', { class: 'toolbar' }, statusSel, typeSel, search, h('span', { class: 'spacer' }), exportBtn),
    table);
  await Promise.all([loadStats(), load()]);
}

function docTable(docs) {
  return h('table', { class: 'table' },
    h('thead', {}, h('tr', {}, ['File', 'Type', 'Status', 'Confidence', 'Source', 'Added'].map((c) => h('th', {}, c)))),
    h('tbody', {}, docs.map((d) =>
      h('tr', {},
        h('td', {}, h('a', { href: `#/documents/${d.id}` }, d.filename), d.external_ref ? h('div', { class: 'muted small' }, d.external_ref) : null),
        h('td', {}, d.document_type_name || h('span', { class: 'muted' }, '—')),
        h('td', {}, statusBadge(d.status)),
        h('td', {}, pct(d.confidence)),
        h('td', { class: 'muted' }, d.source === 'api' ? 'API' : 'Upload'),
        h('td', { class: 'muted small' }, when(d.created_at))))));
}

function dropZone(onFiles, hint, { multiple = true } = {}) {
  const input = h('input', { type: 'file', multiple, accept: 'application/pdf,image/*', hidden: true, onchange: (e) => { onFiles([...e.target.files]); e.target.value = ''; } });
  const zone = h('div', { class: 'dropzone', tabindex: 0, role: 'button', onclick: () => input.click(), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') input.click(); } },
    h('strong', {}, 'Drop documents here or click to choose'), h('span', { class: 'muted small' }, hint), input);
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); onFiles([...e.dataTransfer.files]); });
  return zone;
}

// --- Review queue ------------------------------------------------------------

async function review({ uc, body }) {
  const { documents: docs, total } = await api(`/use-cases/${uc.id}/documents?status=needs_review,unmatched&limit=200`);
  const unmatched = docs.filter((d) => d.status === 'unmatched');
  const needs = docs.filter((d) => d.status === 'needs_review');
  const list = (items, title, text) =>
    h('section', { class: 'card' },
      h('h2', {}, title, h('span', { class: 'count' }, items.length)),
      h('p', { class: 'muted small' }, text),
      items.length ? docTable(items) : h('p', { class: 'muted' }, 'Nothing here.'));
  mount(body,
    total
      ? h('div', { class: 'callout' },
          h('div', {}, h('strong', {}, `${total} document${total === 1 ? '' : 's'} waiting.`), ' Confirm or correct each one; confirmed documents become training examples.'),
          h('a', { class: 'btn btn-primary', href: `#/documents/${(unmatched[0] || needs[0]).id}` }, 'Start reviewing'))
      : empty('The review queue is clear', 'Documents land here when no type matches or confidence is below the use case threshold.'),
    list(unmatched, 'Unmatched', 'No document type matched. Assign an existing type, or create a new type from the document.'),
    list(needs, 'Needs review', `Classified, but confidence is under ${pct(uc.confidence_threshold)} or a required field is missing or uncertain.`));
}

// --- Document types ----------------------------------------------------------

async function typesTab({ uc, types, body }) {
  const reload = () => { location.hash = `#/use-cases/${uc.id}/types`; window.dispatchEvent(new HashChangeEvent('hashchange')); };
  mount(body,
    h('div', { class: 'toolbar' },
      h('p', { class: 'muted' }, 'Each document type has a description (how to recognise it) and the fields to extract. Claude uses both, plus your training examples.'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn btn-primary', onclick: async () => { if (await editType(uc, null)) reload(); } }, '+ New document type')),
    types.length
      ? h('div', { class: 'stack' }, types.map((t) =>
          h('div', { class: 'card type-card' },
            h('div', { class: 'type-head' },
              h('div', {}, h('h3', {}, t.name), h('p', { class: 'muted small' }, t.description || 'No description')),
              h('div', { class: 'row' },
                h('button', { class: 'btn btn-small', onclick: async () => { if (await editType(uc, t)) reload(); } }, 'Edit'),
                h('button', { class: 'btn btn-small btn-danger-ghost', onclick: busy(async () => {
                  if (!(await confirmDialog(`Delete "${t.name}"? Its training examples are deleted too, and documents of this type lose their type.`, { okText: 'Delete', danger: true }))) return;
                  await api(`/document-types/${t.id}`, { method: 'DELETE' });
                  reload();
                }) }, 'Delete'))),
            t.fields.length
              ? h('div', { class: 'chips' }, t.fields.map((f) => h('span', { class: 'chip', title: f.description || '' }, f.label, h('em', {}, f.type), f.required ? h('b', { title: 'Required' }, '*') : null)))
              : h('p', { class: 'muted small' }, 'No fields: documents are classified only.'))))
      : empty('No document types yet', 'Add the kinds of documents this use case receives. You can also create types from unmatched documents in the review queue.'));
}

// Opens the type editor. "preset" pre-fills a new type (e.g. from Claude's suggestion).
export function editType(uc, type, preset) {
  const src = type || preset || { name: '', description: '', fields: [] };
  const rows = [];
  const fieldsBox = h('div', { class: 'field-rows' });

  function addRow(f = { label: '', key: '', type: 'text', required: false, description: '' }) {
    const label = h('input', { value: f.label, placeholder: 'Invoice number', maxlength: 120 });
    const key = h('input', { value: f.key, placeholder: 'auto', maxlength: 64, class: 'mono' });
    const typeSel = h('select', {}, FIELD_TYPES.map((t) => h('option', { value: t, selected: t === f.type }, t)));
    const required = h('input', { type: 'checkbox', checked: f.required });
    const desc = h('input', { value: f.description, placeholder: 'Hints for extraction (optional)', maxlength: 1000 });
    const row = h('div', { class: 'field-row' },
      label, key, typeSel, h('label', { class: 'check' }, required, 'Req.'), desc,
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove field', onclick: () => { row.remove(); rows.splice(rows.indexOf(entry), 1); } }, '×'));
    const entry = { label, key, typeSel, required, desc };
    rows.push(entry);
    fieldsBox.append(row);
    if (!f.label) label.focus();
  }

  return modal(type ? `Edit ${type.name}` : 'New document type', (close) => {
    const name = h('input', { required: true, maxlength: 80, value: src.name, placeholder: 'Commercial invoice' });
    const description = h('textarea', { rows: 3, maxlength: 2000, value: src.description, placeholder: 'How to recognise it: title, issuer, layout, typical contents.' });
    src.fields.forEach((f) => addRow(f));
    return h('form', { class: 'stack', onsubmit: busy(async (e) => {
      e.preventDefault();
      const fields = rows
        .filter((r) => r.label.value.trim() || r.key.value.trim())
        .map((r) => ({ label: r.label.value.trim(), key: r.key.value.trim() || undefined, type: r.typeSel.value, required: r.required.checked, description: r.desc.value.trim() }));
      const payload = { name: name.value, description: description.value, fields };
      const res = type
        ? await api(`/document-types/${type.id}`, { method: 'PATCH', body: payload })
        : await api(`/use-cases/${uc.id}/document-types`, { method: 'POST', body: payload });
      toast('Document type saved.', 'ok');
      close(res.document_type);
    }) },
    field('Name', name),
    field('Description', description),
    h('div', {},
      h('div', { class: 'field-row field-row-head muted small' }, h('span', {}, 'Label'), h('span', {}, 'Key'), h('span', {}, 'Type'), h('span', {}, ''), h('span', {}, 'Description'), h('span', {})),
      fieldsBox,
      h('button', { type: 'button', class: 'btn btn-small', onclick: () => addRow() }, '+ Add field')),
    h('div', { class: 'actions' }, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save document type')));
  }, { wide: true });
}

// --- Training ----------------------------------------------------------------

async function training({ uc, types, body }) {
  const { training_examples: examples } = await api(`/use-cases/${uc.id}/training-examples`);
  const typeSel = h('select', {}, types.map((t) => h('option', { value: t.id }, t.name)));
  const results = h('ul', { class: 'upload-queue' });

  async function trainFiles(files) {
    if (!types.length) return toast('Create a document type first.', 'error');
    for (const file of files) {
      const item = h('li', {}, h('span', { class: 'file-name' }, file.name), h('span', { class: 'q-status' }, ' Uploading…'));
      results.prepend(item);
      const st = item.querySelector('.q-status');
      try {
        const { document } = await uploadDocument(uc.id, file, { process: false });
        st.textContent = ' Extracting…';
        await api(`/documents/${document.id}/process`, { method: 'POST', body: { document_type_id: typeSel.value } });
        st.replaceChildren(' ', h('a', { href: `#/documents/${document.id}` }, 'Check the fields and confirm →'));
      } catch (err) {
        st.replaceChildren(h('span', { class: 'error-text' }, ` ${err.message}`));
      }
    }
  }

  const byType = types.map((t) => ({ t, items: examples.filter((e) => e.document_type_id === t.id) }));
  mount(body,
    h('div', { class: 'card' },
      h('h2', {}, 'How Runa learns'),
      h('p', { class: 'muted' }, 'Every document a person confirms in review can become a training example: the document text and the correct field values. Claude sees the most recent examples for each type when it classifies and extracts, so accuracy improves with each correction. No retraining step is needed; new examples apply to the next document.'),
      h('p', { class: 'muted small' }, 'For custom Document AI processors (e.g. a trained extractor), set the processor ID in Settings: its entities are passed to Claude alongside the text.')),
    h('div', { class: 'card' },
      h('h2', {}, 'Add labelled samples'),
      h('p', { class: 'muted small' }, 'Upload sample documents of a known type. Runa extracts them with that type; confirm or fix the values to save them as examples.'),
      types.length ? field('Document type', typeSel) : h('p', { class: 'error-text' }, 'Create a document type first.'),
      dropZone(trainFiles, 'Samples are stored in this use case like any other document.'),
      results),
    byType.map(({ t, items }) =>
      h('section', { class: 'card' },
        h('h2', {}, t.name, h('span', { class: 'count' }, items.length)),
        items.length
          ? h('div', { class: 'stack' }, items.map((ex) => exampleRow(ex)))
          : h('p', { class: 'muted small' }, 'No examples yet. Review documents of this type to add some.'))));
}

function exampleRow(ex) {
  const row = h('div', { class: 'example' },
    h('div', { class: 'example-head' },
      h('div', {}, ex.document_id ? h('a', { href: `#/documents/${ex.document_id}` }, ex.filename || 'Document') : h('span', {}, 'Deleted document'),
        h('span', { class: 'muted small' }, ` · ${when(ex.created_at)}`), ex.has_text ? null : h('span', { class: 'muted small' }, ' · no OCR text')),
      h('button', { class: 'btn btn-small btn-danger-ghost', onclick: busy(async () => {
        await api(`/training-examples/${ex.id}`, { method: 'DELETE' });
        row.remove();
        toast('Example removed.', 'ok');
      }) }, 'Remove')),
    h('pre', { class: 'json' }, JSON.stringify(ex.expected_fields, null, 2)),
    ex.notes ? h('p', { class: 'small' }, ex.notes) : null);
  return row;
}

// --- API & webhooks ----------------------------------------------------------

async function apiTab({ uc, body, isAdmin }) {
  if (!isAdmin) {
    mount(body, empty('Owners and admins only', 'Ask a company owner or admin to create API keys and set up webhooks.'));
    return;
  }
  const [{ api_keys: keys }, hook] = await Promise.all([api(`/use-cases/${uc.id}/api-keys`), api(`/use-cases/${uc.id}/webhook`)]);
  const base = location.origin;
  const secret = h('code', { class: 'secret' }, '•'.repeat(24));
  let shown = false;

  const keyRows = keys.map((k) =>
    h('tr', { class: k.revoked_at ? 'revoked' : '' },
      h('td', {}, k.name), h('td', { class: 'mono' }, `${k.key_prefix}…`),
      h('td', { class: 'small muted' }, when(k.created_at)), h('td', { class: 'small muted' }, k.last_used_at ? when(k.last_used_at) : 'Never'),
      h('td', {}, k.revoked_at ? h('span', { class: 'muted small' }, 'Revoked') : h('button', { class: 'btn btn-small btn-danger-ghost', onclick: busy(async () => {
        if (!(await confirmDialog(`Revoke "${k.name}"? Systems using it stop working immediately.`, { okText: 'Revoke', danger: true }))) return;
        await api(`/api-keys/${k.id}`, { method: 'DELETE' });
        apiTab({ uc, body, isAdmin });
      }) }, 'Revoke'))));

  const webhookUrl = h('input', { type: 'url', value: uc.webhook_url || '', placeholder: 'https://example.com/runa-webhook' });

  mount(body,
    h('section', { class: 'card' },
      h('div', { class: 'type-head' },
        h('div', {}, h('h2', {}, 'API keys'), h('p', { class: 'muted small' }, 'Keys belong to this use case only. Send documents in and read results out from any system.')),
        h('button', { class: 'btn btn-primary', onclick: busy(async () => {
          const name = await modal('New API key', (close) => {
            const n = h('input', { required: true, maxlength: 80, placeholder: 'ERP integration' });
            return h('form', { class: 'stack', onsubmit: (e) => { e.preventDefault(); close(n.value); } }, field('Name', n), h('button', { class: 'btn btn-primary', type: 'submit' }, 'Create key'));
          });
          if (!name) return;
          const { key } = await api(`/use-cases/${uc.id}/api-keys`, { method: 'POST', body: { name } });
          await modal('Copy your API key', () => h('div', { class: 'stack' },
            h('p', {}, 'This is the only time the key is shown. Store it in your secrets manager.'),
            h('code', { class: 'secret block' }, key),
            h('button', { class: 'btn', onclick: () => navigator.clipboard.writeText(key).then(() => toast('Copied.', 'ok')) }, 'Copy')));
          apiTab({ uc, body, isAdmin });
        }) }, '+ New key')),
      keys.length
        ? h('table', { class: 'table' }, h('thead', {}, h('tr', {}, ['Name', 'Key', 'Created', 'Last used', ''].map((c) => h('th', {}, c)))), h('tbody', {}, keyRows))
        : h('p', { class: 'muted' }, 'No keys yet.')),
    h('section', { class: 'card' },
      h('h2', {}, 'Webhook'),
      h('p', { class: 'muted small' }, 'Runa POSTs JSON here when a document is processed, fails, or is reviewed. Verify the X-Runa-Signature header (HMAC-SHA256 of "<t>.<body>" with the signing secret).'),
      h('div', { class: 'row' }, webhookUrl,
        h('button', { class: 'btn', onclick: busy(async () => {
          await api(`/use-cases/${uc.id}`, { method: 'PATCH', body: { webhook_url: webhookUrl.value.trim() } });
          uc.webhook_url = webhookUrl.value.trim() || null;
          toast('Webhook saved.', 'ok');
        }) }, 'Save'),
        h('button', { class: 'btn', onclick: busy(async () => {
          const r = await api(`/use-cases/${uc.id}/webhook/test`, { method: 'POST' });
          toast(r.error ? `Test failed: ${r.error}` : `Delivered (HTTP ${r.statusCode}).`, r.error ? 'error' : 'ok');
          apiTab({ uc, body, isAdmin });
        }) }, 'Send test')),
      h('div', { class: 'row secret-row' }, h('span', { class: 'small' }, 'Signing secret: '), secret,
        h('button', { class: 'btn btn-small', onclick: (e) => { shown = !shown; secret.textContent = shown ? hook.secret : '•'.repeat(24); e.target.textContent = shown ? 'Hide' : 'Show'; } }, 'Show'),
        h('button', { class: 'btn btn-small', onclick: busy(async () => {
          if (!(await confirmDialog('Rotate the signing secret? Receivers must switch to the new secret.', { okText: 'Rotate' }))) return;
          hook.secret = (await api(`/use-cases/${uc.id}/webhook/rotate`, { method: 'POST' })).secret;
          shown = true;
          secret.textContent = hook.secret;
        }) }, 'Rotate')),
      hook.deliveries.length
        ? h('details', {}, h('summary', { class: 'small' }, 'Recent deliveries'),
            h('table', { class: 'table' }, h('tbody', {}, hook.deliveries.map((d) =>
              h('tr', {}, h('td', { class: 'small' }, when(d.created_at)), h('td', { class: 'mono small' }, d.event),
                h('td', { class: d.error ? 'error-text small' : 'small' }, d.error || `HTTP ${d.status_code}`))))))
        : null),
    h('section', { class: 'card' },
      h('h2', {}, 'Quick reference'),
      h('p', { class: 'muted small' }, 'Authenticate with Authorization: Bearer <key>. Uploads are processed before the response unless wait=false.'),
      h('pre', { class: 'code' }, [
        `# Upload and process a document`,
        `curl -X POST ${base}/v1/documents \\`,
        `  -H "Authorization: Bearer $RUNA_API_KEY" \\`,
        `  -F file=@invoice.pdf -F external_ref=INV-1001`,
        ``,
        `# Get one document's result`,
        `curl ${base}/v1/documents/<id> -H "Authorization: Bearer $RUNA_API_KEY"`,
        ``,
        `# List results (filter by status, external_ref; page with created_before)`,
        `curl "${base}/v1/documents?status=processed,reviewed&limit=50" -H "Authorization: Bearer $RUNA_API_KEY"`,
        ``,
        `# Document types and fields for this use case`,
        `curl ${base}/v1/use-case -H "Authorization: Bearer $RUNA_API_KEY"`,
      ].join('\n'))));
}

// --- Settings ----------------------------------------------------------------

async function settings({ uc, body, isAdmin }) {
  const name = h('input', { value: uc.name, maxlength: 120, required: true });
  const description = h('textarea', { rows: 3, maxlength: 2000, value: uc.description });
  const instructions = h('textarea', { rows: 6, maxlength: 8000, value: uc.instructions, placeholder: 'e.g. Dates on these documents are day/month/year. Treat credit notes as invoices with negative totals.' });
  const model = h('select', {}, MODELS.map(([v, l]) => h('option', { value: v, selected: v === uc.llm_model }, l)));
  const thrOut = h('output', {}, pct(uc.confidence_threshold));
  const threshold = h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: uc.confidence_threshold, oninput: (e) => { thrOut.textContent = pct(e.target.value); } });
  const processor = h('input', { value: uc.docai_processor_id || '', maxlength: 64, placeholder: 'Uses the server default OCR processor', class: 'mono' });
  const archived = h('input', { type: 'checkbox', checked: uc.archived });

  mount(body,
    h('form', { class: 'card stack', onsubmit: busy(async (e) => {
      e.preventDefault();
      await api(`/use-cases/${uc.id}`, { method: 'PATCH', body: {
        name: name.value, description: description.value, instructions: instructions.value, llm_model: model.value,
        confidence_threshold: Number(threshold.value), docai_processor_id: processor.value.trim(), archived: archived.checked,
      } });
      toast('Settings saved.', 'ok');
    }) },
    field('Name', name),
    field('Description', description),
    field('Instructions for Claude', instructions, 'Standing guidance applied to every document in this use case.'),
    field('Model', model, 'Used for classification and extraction.'),
    field(h('span', {}, 'Confidence threshold ', thrOut), threshold, 'Documents below this go to the review queue instead of straight through.'),
    field('Document AI processor ID', processor, 'Optional: a processor in your Google Cloud project, such as a custom extractor or classifier.'),
    h('label', { class: 'check' }, archived, 'Archived (hidden from the overview; API uploads are refused)'),
    h('div', { class: 'actions' }, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save settings'))),
    isAdmin
      ? h('div', { class: 'card danger-zone' },
          h('h2', {}, 'Delete use case'),
          h('p', { class: 'muted small' }, 'Deletes its document types, documents, files, results, training examples and API keys. This cannot be undone.'),
          h('button', { class: 'btn btn-danger', onclick: busy(async () => {
            if (!(await confirmDialog(`Delete "${uc.name}" and all of its documents?`, { okText: 'Delete everything', danger: true }))) return;
            await api(`/use-cases/${uc.id}`, { method: 'DELETE' });
            toast('Use case deleted.', 'ok');
            location.hash = '#/';
          }) }, 'Delete use case'))
      : null);
}
