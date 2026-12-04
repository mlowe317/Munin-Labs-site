// Use case overview: cards with document and review counts, and "New use case".

import { api } from '../api.js';
import { busy, empty, field, h, modal, mount, toast } from '../ui.js';

export async function renderUseCases({ main, state }) {
  mount(main, h('p', { class: 'muted pad' }, 'Loading use cases…'));
  const { use_cases: useCases } = await api('/use-cases');
  const active = useCases.filter((u) => !u.archived);
  const archived = useCases.filter((u) => u.archived);

  const card = (u) =>
    h('a', { class: `card uc-card${u.archived ? ' archived' : ''}`, href: `#/use-cases/${u.id}` },
      h('h3', {}, u.name),
      h('p', { class: 'muted small clamp' }, u.description || 'No description'),
      h('div', { class: 'uc-stats' },
        h('span', {}, h('strong', {}, u.counts.documents), ' documents'),
        u.counts.review
          ? h('span', { class: 'review-pill' }, `${u.counts.review} to review`)
          : h('span', { class: 'muted' }, 'Queue clear')));

  mount(main,
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Use cases'), h('p', { class: 'muted' }, `Shared with everyone in ${state.company.name}.`)),
      h('button', { class: 'btn btn-primary', onclick: () => newUseCase() }, '+ New use case')),
    active.length
      ? h('div', { class: 'grid' }, active.map(card))
      : empty('No use cases yet', 'A use case is a document workflow, such as "Supplier invoices" or "Customs paperwork". Define its document types and fields, then upload documents or send them through the API.',
          h('button', { class: 'btn btn-primary', onclick: () => newUseCase() }, 'Create your first use case')),
    archived.length ? h('details', { class: 'archived-list' }, h('summary', {}, `Archived (${archived.length})`), h('div', { class: 'grid' }, archived.map(card))) : null);
}

function newUseCase() {
  modal('New use case', (close) => {
    const name = h('input', { required: true, maxlength: 120, placeholder: 'Supplier invoices' });
    const description = h('textarea', { rows: 3, maxlength: 2000, placeholder: 'What documents arrive and what you need from them.' });
    return h('form', { class: 'stack', onsubmit: busy(async (e) => {
      e.preventDefault();
      const { use_case: uc } = await api('/use-cases', { method: 'POST', body: { name: name.value, description: description.value } });
      close(uc);
      toast('Use case created. Add its document types next.', 'ok');
      location.hash = `#/use-cases/${uc.id}/types`;
    }) },
    field('Name', name),
    field('Description', description, 'Claude reads this as context when it classifies documents.'),
    h('div', { class: 'actions' }, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Create use case')));
  });
}
