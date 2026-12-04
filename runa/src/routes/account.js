// Account and company routes: who am I, companies, members, invites.

import express from 'express';
import { HttpError, must } from '../supabase.js';
import { companyInput, inviteInput } from '../validate.js';
import { isUuid, requireCompany, requireRole } from '../auth.js';

export function accountRoutes(ctx) {
  const { admin, logger } = ctx;
  const router = express.Router();

  router.get('/me', async (req, res) => {
    const memberships = must(
      await req.db.from('company_members').select('company_id, role, companies(id, name)').eq('user_id', req.user.id),
    );
    const email = (req.user.email || '').toLowerCase();
    const invites = email
      ? must(
          await admin
            .from('company_invites')
            .select('id, role, expires_at, companies(id, name)')
            .eq('email', email)
            .is('accepted_at', null)
            .gt('expires_at', new Date().toISOString()),
        )
      : [];
    res.json({
      user: { id: req.user.id, email: req.user.email },
      companies: memberships.map((m) => ({ id: m.company_id, name: m.companies?.name, role: m.role })),
      invites: invites.map((i) => ({ id: i.id, role: i.role, expires_at: i.expires_at, company: i.companies })),
    });
  });

  router.post('/companies', async (req, res) => {
    const { name } = companyInput(req.body);
    const company = must(await req.db.rpc('create_company', { company_name: name }));
    res.status(201).json({ company: { ...company, role: 'owner' } });
  });

  router.post('/invites/:id/accept', async (req, res) => {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Invite not found.');
    const { data, error } = await req.db.rpc('accept_invite', { invite_id: req.params.id });
    if (error) throw new HttpError(error.code === 'P0002' ? 404 : 400, 'That invite was not found, has expired, or is for another email address.');
    res.json({ membership: data });
  });

  // --- Company scoped ------------------------------------------------------
  const company = express.Router();
  company.use(requireCompany(ctx));
  const adminOnly = requireRole('owner', 'admin');

  company.get('/', async (req, res) => {
    const c = must(await req.db.from('companies').select('id, name, created_at').eq('id', req.company.id).single());
    const members = must(
      await req.db.from('company_members').select('user_id, role, email, created_at').eq('company_id', req.company.id).order('created_at'),
    );
    const invites = ['owner', 'admin'].includes(req.company.role)
      ? must(
          await req.db
            .from('company_invites')
            .select('id, email, role, created_at, expires_at')
            .eq('company_id', req.company.id)
            .is('accepted_at', null)
            .order('created_at', { ascending: false }),
        )
      : [];
    res.json({ company: { ...c, role: req.company.role }, members, invites });
  });

  company.patch('/', adminOnly, async (req, res) => {
    const { name } = companyInput(req.body);
    const c = must(await req.db.from('companies').update({ name }).eq('id', req.company.id).select('id, name').single());
    res.json({ company: c });
  });

  company.post('/invites', adminOnly, async (req, res) => {
    const { email, role } = inviteInput(req.body);
    const { data: existing } = await admin
      .from('company_members')
      .select('user_id')
      .eq('company_id', req.company.id)
      .eq('email', email)
      .maybeSingle();
    if (existing) throw new HttpError(409, 'That person is already a member.');
    const invite = must(
      await admin
        .from('company_invites')
        .insert({ company_id: req.company.id, email, role, invited_by: req.user.id })
        .select('id, email, role, created_at, expires_at')
        .single(),
    );
    // New users get Supabase's invite email (sign-up link). Existing users see the
    // invite in the app when they next sign in; Supabase refuses to re-invite them.
    let emailed = false;
    const redirectTo = ctx.config.publicUrl || req.get('origin') || undefined;
    const { error } = await admin.auth.admin.inviteUserByEmail(email, redirectTo ? { redirectTo } : undefined);
    if (!error) emailed = true;
    else logger.info(`[invite] no invite email sent to ${email}: ${error.message}`);
    res.status(201).json({ invite, emailed });
  });

  company.delete('/invites/:id', adminOnly, async (req, res) => {
    if (!isUuid(req.params.id)) throw new HttpError(404, 'Invite not found.');
    must(await admin.from('company_invites').delete().eq('id', req.params.id).eq('company_id', req.company.id));
    res.status(204).end();
  });

  async function owners(companyId) {
    return must(await admin.from('company_members').select('user_id').eq('company_id', companyId).eq('role', 'owner'));
  }

  company.patch('/members/:userId', adminOnly, async (req, res) => {
    const { userId } = req.params;
    const role = req.body?.role;
    if (!['owner', 'admin', 'member'].includes(role)) throw new HttpError(400, 'Role must be owner, admin or member.');
    const target = must(
      await admin.from('company_members').select('role').eq('company_id', req.company.id).eq('user_id', userId).single(),
      { notFound: 'Member not found.' },
    );
    if ((role === 'owner' || target.role === 'owner') && req.company.role !== 'owner') {
      throw new HttpError(403, 'Only an owner can grant or change the owner role.');
    }
    if (target.role === 'owner' && role !== 'owner' && (await owners(req.company.id)).length <= 1) {
      throw new HttpError(400, 'A company needs at least one owner.');
    }
    const m = must(
      await admin.from('company_members').update({ role }).eq('company_id', req.company.id).eq('user_id', userId).select('user_id, role, email').single(),
    );
    res.json({ member: m });
  });

  // Admins remove members; anyone can remove themselves (leave).
  company.delete('/members/:userId', async (req, res) => {
    const { userId } = req.params;
    const self = userId === req.user.id;
    if (!self && !['owner', 'admin'].includes(req.company.role)) throw new HttpError(403, 'Only an owner or admin can remove members.');
    const target = must(
      await admin.from('company_members').select('role').eq('company_id', req.company.id).eq('user_id', userId).single(),
      { notFound: 'Member not found.' },
    );
    if (target.role === 'owner' && !self && req.company.role !== 'owner') throw new HttpError(403, 'Only an owner can remove an owner.');
    if (target.role === 'owner' && (await owners(req.company.id)).length <= 1) {
      throw new HttpError(400, 'A company needs at least one owner. Make someone else owner first.');
    }
    must(await admin.from('company_members').delete().eq('company_id', req.company.id).eq('user_id', userId));
    res.status(204).end();
  });

  router.use('/company', company);
  return router;
}
