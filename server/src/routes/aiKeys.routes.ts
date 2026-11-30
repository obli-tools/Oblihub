import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireAuth, requireRole } from '../middleware/auth';
import { AppError } from '../middleware/errorHandler';
import { aiKeysService, grantableFor, readSettings, writeSettings, type KeyInput } from '../services/aiKeys/aiKeys.service';
import { requireFreshSecondFactor, localTotp } from '../services/aiKeys/stepUp';
import { listKeyAudit } from '../services/aiKeys/keyAudit';
import { listApprovals, approveAndRun, rejectApproval } from '../services/aiKeys/keyApprovals';
import { oauthApiRouter } from '../services/aiKeys/oauth';
import { logger } from '../utils/logger';

// ─── AI access keys: the owner's keys, the admin view, the second factor ─────
//
// Session (cookie) users only: an access key never reaches these routes (not in keyRoutes, and
// refused here again). Creating or editing a key asks a FRESH second factor (stepUp.ts); revoking
// never does (it only takes rights away).

const router = Router();
router.use(requireAuth);
router.use((req: Request, _res: Response, next: NextFunction) => {
  if (req.aiKey) return next(new AppError(403, 'An access key cannot manage access keys'));
  next();
});

const uid = (req: Request): number => (req.session as { userId?: number }).userId!;

function keyId(req: Request): number {
  const id = /^\d{1,10}$/.test(req.params.id) ? Number(req.params.id) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) throw new AppError(404, 'Access key not found');
  return id;
}

function body(req: Request): KeyInput & { totpCode?: unknown } {
  return (req.body && typeof req.body === 'object' ? req.body : {}) as KeyInput & { totpCode?: unknown };
}

// ── Second factor (local TOTP; og_ accounts use Obligate's) ──

router.get('/second-factor', async (req, res, next) => {
  try { res.json({ success: true, data: await localTotp.status(uid(req)) }); } catch (err) { next(err); }
});
router.post('/second-factor/setup', async (req, res, next) => {
  try { res.json({ success: true, data: await localTotp.setup(uid(req)) }); } catch (err) { next(err); }
});
router.post('/second-factor/enable', async (req, res, next) => {
  try {
    await localTotp.enable(uid(req), body(req).totpCode);
    res.json({ success: true });
  } catch (err) { next(err); }
});
router.post('/second-factor/disable', async (req, res, next) => {
  try {
    const revoked = await localTotp.disable(uid(req), body(req).totpCode);
    res.json({ success: true, data: { revokedKeys: revoked } });
  } catch (err) { next(err); }
});

// ── Admin (before /:id) ──

router.get('/admin/keys', requireRole('admin'), async (_req, res, next) => {
  try {
    const keys = await aiKeysService.list(null);
    res.json({ success: true, data: keys.filter((k) => !k.revokedAt) });
  } catch (err) { next(err); }
});
router.delete('/admin/keys/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const id = keyId(req);
    if (!(await aiKeysService.revoke(id, null, `Revoked by admin #${uid(req)}`))) throw new AppError(404, 'Access key not found or already revoked');
    logger.info({ keyId: id, adminId: uid(req) }, 'AI access key revoked by an admin');
    res.json({ success: true });
  } catch (err) { next(err); }
});
router.get('/admin/settings', requireRole('admin'), async (_req, res, next) => {
  try { res.json({ success: true, data: await readSettings() }); } catch (err) { next(err); }
});
router.put('/admin/settings', requireRole('admin'), async (req, res, next) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    res.json({ success: true, data: await writeSettings({ forceIpRestriction: b.forceIpRestriction, neverBan: b.neverBan, maxFailures: b.maxFailures }) });
  } catch (err) { next(err); }
});
router.get('/admin/audit', requireRole('admin'), async (req, res, next) => {
  try {
    const k = Number(req.query.keyId);
    res.json({ success: true, data: await listKeyAudit({ keyId: Number.isSafeInteger(k) && k > 0 ? k : undefined, limit: Number(req.query.limit) || 100 }) });
  } catch (err) { next(err); }
});

// ── Consent page of the Claude connectors (OAuth) ──
router.use('/oauth', oauthApiRouter);

// ── Approvals of the owner's keys' actions ──

router.get('/approvals', async (req, res, next) => {
  try {
    const status = typeof req.query.status === 'string' && /^[a-z]{1,16}$/.test(req.query.status) ? req.query.status : undefined;
    res.json({ success: true, data: await listApprovals({ userId: uid(req), status, limit: Number(req.query.limit) || 50 }) });
  } catch (err) { next(err); }
});
router.post('/approvals/:id/approve', async (req, res, next) => {
  try {
    const id = keyId(req);
    const [a] = await listApprovals({ userId: uid(req), id });
    if (!a || a.status !== 'pending') throw new AppError(404, 'No pending request with this id (already decided or expired)');
    await requireFreshSecondFactor(uid(req), body(req).totpCode);
    res.json({ success: true, data: await approveAndRun(id, uid(req)) });
  } catch (err) { next(err); }
});
router.post('/approvals/:id/reject', async (req, res, next) => {
  try {
    await rejectApproval(keyId(req), uid(req));
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ── The owner's keys ──

router.get('/', async (req, res, next) => {
  try { res.json({ success: true, data: await aiKeysService.list(uid(req)) }); } catch (err) { next(err); }
});

router.get('/grantable', async (req, res, next) => {
  try { res.json({ success: true, data: await grantableFor(uid(req)) }); } catch (err) { next(err); }
});

router.post('/', async (req, res, next) => {
  try {
    const b = body(req);
    // Rights first (a refused key never spends a code), then the fresh second factor.
    await grantableFor(uid(req));
    const { mfaEpoch } = await requireFreshSecondFactor(uid(req), b.totpCode);
    const created = await aiKeysService.create(uid(req), b, mfaEpoch);
    logger.info({ keyId: created.key.id, userId: uid(req), kind: created.key.kind }, 'AI access key created');
    res.status(201).json({ success: true, data: created });
  } catch (err) { next(err); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const id = keyId(req);
    const b = body(req);
    const current = await aiKeysService.get(id);
    if (!current || current.userId !== uid(req)) throw new AppError(404, 'Access key not found');
    const { mfaEpoch } = await requireFreshSecondFactor(uid(req), b.totpCode);
    res.json({ success: true, data: await aiKeysService.update(uid(req), id, b, mfaEpoch) });
  } catch (err) { next(err); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const id = keyId(req);
    if (!(await aiKeysService.revoke(id, uid(req), 'Revoked by its owner'))) throw new AppError(404, 'Access key not found or already revoked');
    res.json({ success: true });
  } catch (err) { next(err); }
});

router.get('/:id/audit', async (req, res, next) => {
  try {
    const id = keyId(req);
    const current = await aiKeysService.get(id);
    if (!current || current.userId !== uid(req)) throw new AppError(404, 'Access key not found');
    res.json({ success: true, data: await listKeyAudit({ keyId: id, limit: Number(req.query.limit) || 100 }) });
  } catch (err) { next(err); }
});

export default router;
