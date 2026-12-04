// Company settings: name, members and roles, invitations, leaving.

import { api, setCompanyId } from '../api.js';
import { busy, confirmDialog, field, h, mount, toast, when } from '../ui.js';

const ROLE_TEXT = {
  owner: 'Full control, including other owners',
  admin: 'Manage members, API keys, webhooks; delete use cases',
  member: 'Create and run use cases, upload and review documents',
};

export async function renderCompany(ctx) {
  const { main, state, refreshMe } = ctx;
  const { company, members, invites } = await api('/company');
  const me = state.me.user.id;
  const isAdmin = ['owner', 'admin'].includes(company.role);
  const isOwner = company.role === 'owner';
  const rerender = () => renderCompany(ctx);

  const name = h('input', { value: company.name, maxlength: 120, required: true, disabled: !isAdmin });
  const email = h('input', { type: 'email', required: true, placeholder: 'colleague@company.com' });
  const role = h('select', {}, h('option', { value: 'member' }, 'Member'), h('option', { value: 'admin' }, 'Admin'));

  const memberRows = members.map((m) => {
    const roleSel = h('select', { disabled: !isAdmin || (m.role === 'owner' && !isOwner), onchange: busy(async (e) => {
      try {
        await api(`/company/members/${m.user_id}`, { method: 'PATCH', body: { role: e.target.value } });
        toast('Role updated.', 'ok');
      } finally {
        rerender();
      }
    }) }, ['owner', 'admin', 'member'].map((r) => h('option', { value: r, selected: r === m.role, disabled: r === 'owner' && !isOwner }, r)));
    const self = m.user_id === me;
    return h('tr', {},
      h('td', {}, m.email || m.user_id, self ? h('span', { class: 'muted small' }, ' (you)') : null),
      h('td', {}, roleSel),
      h('td', { class: 'small muted' }, when(m.created_at)),
      h('td', {}, (isAdmin || self)
        ? h('button', { class: 'btn btn-small btn-danger-ghost', onclick: busy(async () => {
            if (!(await confirmDialog(self ? `Leave ${company.name}? You lose access to its use cases.` : `Remove ${m.email} from ${company.name}?`, { okText: self ? 'Leave' : 'Remove', danger: true }))) return;
            await api(`/company/members/${m.user_id}`, { method: 'DELETE' });
            if (self) {
              setCompanyId(null);
              await refreshMe();
              location.hash = '#/';
              location.reload();
            } else rerender();
          }) }, self ? 'Leave' : 'Remove')
        : null));
  });

  mount(main,
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, company.name), h('p', { class: 'muted' }, `You are ${company.role === 'admin' ? 'an' : 'a'} ${company.role}. Everyone here shares all use cases, documents, results and training data.`))),
    h('form', { class: 'card stack', onsubmit: busy(async (e) => {
      e.preventDefault();
      await api('/company', { method: 'PATCH', body: { name: name.value } });
      await refreshMe();
      toast('Company renamed.', 'ok');
      rerender();
    }) },
    h('h2', {}, 'Company'),
    h('div', { class: 'row' }, name, isAdmin ? h('button', { class: 'btn', type: 'submit' }, 'Rename') : null)),
    h('section', { class: 'card' },
      h('h2', {}, 'Members'),
      h('table', { class: 'table' }, h('thead', {}, h('tr', {}, ['Email', 'Role', 'Joined', ''].map((c) => h('th', {}, c)))), h('tbody', {}, memberRows)),
      h('ul', { class: 'muted small roles' }, Object.entries(ROLE_TEXT).map(([r, t]) => h('li', {}, h('strong', {}, r), `: ${t}`)))),
    isAdmin
      ? h('section', { class: 'card stack' },
          h('h2', {}, 'Invite people'),
          h('p', { class: 'muted small' }, 'New users get an email to set up their account. People who already use Runa see the invitation when they sign in. Invitations expire after 14 days.'),
          h('form', { class: 'row', onsubmit: busy(async (e) => {
            e.preventDefault();
            const r = await api('/company/invites', { method: 'POST', body: { email: email.value, role: role.value } });
            toast(r.emailed ? `Invitation emailed to ${r.invite.email}.` : `Invited ${r.invite.email}. They will see it when they sign in.`, 'ok');
            rerender();
          }) }, field('Email', email), field('Role', role), h('button', { class: 'btn btn-primary', type: 'submit' }, 'Invite')),
          invites.length
            ? h('table', { class: 'table' }, h('tbody', {}, invites.map((i) =>
                h('tr', {}, h('td', {}, i.email), h('td', {}, i.role), h('td', { class: 'small muted' }, `Expires ${when(i.expires_at)}`),
                  h('td', {}, h('button', { class: 'btn btn-small', onclick: busy(async () => { await api(`/company/invites/${i.id}`, { method: 'DELETE' }); rerender(); }) }, 'Cancel'))))))
            : h('p', { class: 'muted small' }, 'No pending invitations.'))
      : null);
}
