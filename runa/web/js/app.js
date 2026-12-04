// Runa single-page app: sign-in, company selection and hash routing.

import { api, getCompanyId, initSupabase, setCompanyId, supabase } from './api.js';
import { busy, field, h, modal, mount, toast } from './ui.js';
import { renderUseCases } from './views/use-cases.js';
import { renderUseCase } from './views/use-case.js';
import { renderDocument } from './views/document.js';
import { renderCompany } from './views/company.js';

const main = document.getElementById('main');
export const state = { me: null, company: null };

async function start() {
  try {
    await initSupabase();
  } catch (err) {
    mount(main, h('div', { class: 'card narrow' }, h('h1', {}, 'Runa'), h('p', { class: 'error-text' }, err.message)));
    return;
  }
  supabase().auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') showSignIn();
    if (event === 'SIGNED_IN' && !state.me) boot();
    if (event === 'PASSWORD_RECOVERY') showNewPassword();
  });
  window.addEventListener('runa:signed-out', () => supabase().auth.signOut());
  window.addEventListener('hashchange', route);
  await boot();
}

async function boot() {
  const { data } = await supabase().auth.getSession();
  if (!data.session) return showSignIn();
  try {
    state.me = await api('/me');
  } catch (err) {
    toast(err.message, 'error');
    return showSignIn();
  }
  const companies = state.me.companies;
  if (!companies.length) return showOnboarding();
  const saved = companies.find((c) => c.id === getCompanyId());
  state.company = saved || companies[0];
  setCompanyId(state.company.id);
  renderTopbar();
  route();
}

export async function refreshMe() {
  state.me = await api('/me');
  state.company = state.me.companies.find((c) => c.id === getCompanyId()) || state.me.companies[0] || null;
  renderTopbar();
}

function renderTopbar() {
  const bar = document.getElementById('topbar');
  bar.hidden = false;
  mount(document.getElementById('topnav'),
    h('a', { href: '#/' }, 'Use cases'),
    h('a', { href: '#/company' }, 'Company'));
  const select = h('select', { class: 'company-select', 'aria-label': 'Company', onchange: (e) => {
    if (e.target.value === '__new') {
      e.target.value = state.company.id;
      return createCompanyDialog();
    }
    setCompanyId(e.target.value);
    state.company = state.me.companies.find((c) => c.id === e.target.value);
    location.hash = '#/';
    route();
  } },
  state.me.companies.map((c) => h('option', { value: c.id, selected: c.id === state.company.id }, c.name)),
  h('option', { value: '__new' }, '+ New company…'));
  const invites = state.me.invites.length
    ? h('button', { class: 'btn btn-small btn-accent', onclick: showInvites }, `${state.me.invites.length} invite${state.me.invites.length > 1 ? 's' : ''}`)
    : null;
  mount(document.getElementById('topbar-right'),
    invites,
    select,
    h('span', { class: 'muted small user-email' }, state.me.user.email),
    h('button', { class: 'btn btn-small', onclick: () => supabase().auth.signOut() }, 'Sign out'));
}

function route() {
  if (!state.company) return;
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  document.querySelectorAll('#topnav a').forEach((a) => a.classList.toggle('active', a.getAttribute('href') === `#/${parts[0] === 'company' ? 'company' : ''}`));
  const ctx = { main, state, refreshMe };
  if (parts[0] === 'use-cases' && parts[1]) return renderUseCase(ctx, parts[1], parts[2] || 'documents');
  if (parts[0] === 'documents' && parts[1]) return renderDocument(ctx, parts[1]);
  if (parts[0] === 'company') return renderCompany(ctx);
  return renderUseCases(ctx);
}

// --- Sign in / sign up -------------------------------------------------------

function showSignIn(mode = 'signin') {
  state.me = null;
  document.getElementById('topbar').hidden = true;
  const email = h('input', { type: 'email', required: true, autocomplete: 'email' });
  const password = h('input', { type: 'password', required: mode !== 'magic', autocomplete: mode === 'signup' ? 'new-password' : 'current-password', minlength: 8 });
  const msg = h('p', { class: 'small' });
  const titles = { signin: 'Sign in to Runa', signup: 'Create your Runa account', magic: 'Email me a sign-in link', reset: 'Reset your password' };

  const form = h('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    msg.className = 'small';
    msg.textContent = '';
    try {
      const auth = supabase().auth;
      const redirect = `${location.origin}/`;
      if (mode === 'signin') {
        const { error } = await auth.signInWithPassword({ email: email.value, password: password.value });
        if (error) throw error;
        await boot();
      } else if (mode === 'signup') {
        const { data, error } = await auth.signUp({ email: email.value, password: password.value, options: { emailRedirectTo: redirect } });
        if (error) throw error;
        if (data.session) await boot();
        else msg.textContent = 'Check your email to confirm your account, then sign in.';
      } else if (mode === 'magic') {
        const { error } = await auth.signInWithOtp({ email: email.value, options: { emailRedirectTo: redirect } });
        if (error) throw error;
        msg.textContent = 'Check your email for a sign-in link.';
      } else {
        const { error } = await auth.resetPasswordForEmail(email.value, { redirectTo: redirect });
        if (error) throw error;
        msg.textContent = 'If that address has an account, a reset link is on its way.';
      }
    } catch (err) {
      msg.className = 'small error-text';
      msg.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  } },
  field('Email', email),
  mode === 'signin' || mode === 'signup' ? field('Password', password, mode === 'signup' ? 'At least 8 characters.' : null) : null,
  h('button', { class: 'btn btn-primary btn-block', type: 'submit' },
    { signin: 'Sign in', signup: 'Create account', magic: 'Send link', reset: 'Send reset link' }[mode]),
  msg);

  const link = (text, m) => h('a', { href: '#', onclick: (e) => { e.preventDefault(); showSignIn(m); } }, text);
  mount(main, h('div', { class: 'auth-wrap' },
    h('div', { class: 'card auth-card' },
      h('div', { class: 'auth-brand' }, h('span', { class: 'brand-mark big' }, 'R'), h('span', {}, 'Runa')),
      h('h1', {}, titles[mode]),
      h('p', { class: 'muted' }, 'Classify documents and extract their data with Document AI and Claude.'),
      form,
      h('div', { class: 'auth-links small' },
        mode !== 'signin' ? link('Sign in with password', 'signin') : link('Create an account', 'signup'),
        mode !== 'magic' ? link('Email me a link', 'magic') : null,
        mode !== 'reset' ? link('Forgot password?', 'reset') : null))));
}

function showNewPassword() {
  modal('Choose a new password', (close) => {
    const pw = h('input', { type: 'password', minlength: 8, required: true, autocomplete: 'new-password' });
    return h('form', { class: 'stack', onsubmit: async (e) => {
      e.preventDefault();
      const { error } = await supabase().auth.updateUser({ password: pw.value });
      if (error) return toast(error.message, 'error');
      toast('Password updated.', 'ok');
      close(true);
    } }, field('New password', pw), h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save password'));
  });
}

// --- Companies ---------------------------------------------------------------

function showOnboarding() {
  document.getElementById('topbar').hidden = true;
  const name = h('input', { required: true, maxlength: 120, placeholder: 'Acme Logistics' });
  mount(main, h('div', { class: 'auth-wrap' },
    h('div', { class: 'card auth-card' },
      h('h1', {}, 'Welcome to Runa'),
      state.me.invites.length
        ? h('div', { class: 'stack' },
            h('p', {}, 'You have been invited to join:'),
            state.me.invites.map((inv) => inviteRow(inv)),
            h('p', { class: 'muted small' }, 'Or start your own company workspace:'))
        : h('p', { class: 'muted' }, 'Create a company workspace. Everyone you invite shares its use cases, documents and results.'),
      h('form', { class: 'stack', onsubmit: busy(async (e) => {
        e.preventDefault();
        await api('/companies', { method: 'POST', body: { name: name.value } });
        await boot();
      }) }, field('Company name', name), h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, 'Create company')),
      h('p', { class: 'small' }, h('a', { href: '#', onclick: (e) => { e.preventDefault(); supabase().auth.signOut(); } }, `Not ${state.me.user.email}? Sign out`)))));
}

function inviteRow(inv) {
  return h('div', { class: 'invite-row' },
    h('div', {}, h('strong', {}, inv.company?.name || 'A company'), h('span', { class: 'muted small' }, ` as ${inv.role}`)),
    h('button', { class: 'btn btn-primary btn-small', onclick: busy(async () => {
      await api(`/invites/${inv.id}/accept`, { method: 'POST' });
      setCompanyId(inv.company?.id);
      toast(`You joined ${inv.company?.name}.`, 'ok');
      await boot();
    }) }, 'Join'));
}

function showInvites() {
  modal('Invitations', () => h('div', { class: 'stack' }, state.me.invites.map((inv) => inviteRow(inv))));
}

function createCompanyDialog() {
  modal('New company', (close) => {
    const name = h('input', { required: true, maxlength: 120 });
    return h('form', { class: 'stack', onsubmit: busy(async (e) => {
      e.preventDefault();
      const { company } = await api('/companies', { method: 'POST', body: { name: name.value } });
      setCompanyId(company.id);
      close(true);
      await boot();
    }) }, field('Company name', name), h('button', { class: 'btn btn-primary', type: 'submit' }, 'Create'));
  });
}

start();
