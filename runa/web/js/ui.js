// Tiny DOM helpers. Everything is built with createElement/textContent, never
// innerHTML, so document text and user input can't inject markup.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden' || k === 'required' || k === 'multiple') el[k] = Boolean(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function mount(target, ...children) {
  target.replaceChildren();
  append(target, children);
}

export function toast(message, kind = 'info') {
  const el = h('div', { class: `toast toast-${kind}` }, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.classList.add('out'), kind === 'error' ? 6000 : 3500);
  setTimeout(() => el.remove(), kind === 'error' ? 6500 : 4000);
}

// Modal dialog; resolves with the value passed to close().
export function modal(title, build, { wide = false } = {}) {
  return new Promise((resolve) => {
    const dialog = h('dialog', { class: `modal${wide ? ' modal-wide' : ''}` });
    const close = (value) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      close(undefined);
    });
    mount(dialog, h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close(undefined) }, '×')), build(close));
    document.body.append(dialog);
    dialog.showModal();
  });
}

export async function confirmDialog(message, { okText = 'Confirm', danger = false } = {}) {
  return modal('Please confirm', (close) =>
    h('div', {},
      h('p', {}, message),
      h('div', { class: 'actions' },
        h('button', { class: 'btn', onclick: () => close(false) }, 'Cancel'),
        h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, onclick: () => close(true) }, okText))),
  );
}

export const STATUS_LABELS = {
  uploaded: 'Uploaded',
  processing: 'Processing',
  processed: 'Processed',
  needs_review: 'Needs review',
  unmatched: 'Unmatched',
  reviewed: 'Reviewed',
  failed: 'Failed',
};

export function statusBadge(status) {
  return h('span', { class: `badge badge-${status}` }, STATUS_LABELS[status] || status);
}

export function pct(n) {
  return n === null || n === undefined ? '—' : `${Math.round(Number(n) * 100)}%`;
}

export function when(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function bytes(n) {
  if (!n) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

// Wraps an async click handler: disables the button and reports errors.
export function busy(fn) {
  return async (e) => {
    const btn = e?.currentTarget;
    if (btn) btn.disabled = true;
    try {
      await fn(e);
    } catch (err) {
      toast(err.message || String(err), 'error');
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  };
}

export function field(label, control, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'hint' }, hint) : null);
}

export function empty(title, text, action) {
  return h('div', { class: 'empty' }, h('h3', {}, title), text ? h('p', { class: 'muted' }, text) : null, action || null);
}
