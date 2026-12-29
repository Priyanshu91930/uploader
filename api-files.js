import crypto from 'node:crypto';
import { connectDB } from './config/db.js';
import File from './models/File.js';
import User from './models/User.js';
import {
  setCorsHeaders,
  verifyAdminAuth,
  authenticateUser,
  checkRateLimit,
  toPublicFileDto,
  normalizeEmail,
} from './lib/security.js';
import { deleteTelegramChannelMessage } from './services/telegramStorageService.js';
import { deleteObjectFromR2 } from './services/cloudflareR2Service.js';
import { recordQualifiedEngagement } from './services/rewardService.js';

export default async function handler(req, res) {
  setCorsHeaders(res, req);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const rl = checkRateLimit(req, { keyPrefix: 'files', limit: 150, windowMs: 60000 });
  if (!rl.allowed) return res.status(429).json({ success: false, error: 'Rate limit exceeded.' });

  try {
    await connectDB();

    const fileId = req.query.fileId ? String(req.query.fileId).trim() : '';
    const action = req.query.action ? String(req.query.action).trim() : '';
    const origin = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`;

    // DELETE /api/files/:fileId (Admin OR Verified File Owner only — prevents cross-user deletion)
    if (req.method === 'DELETE') {
      if (!fileId) return res.status(400).json({ success: false, error: 'fileId is required.' });
      const doc = await File.findOne({ fileId, status: { $ne: 'deleted' } });
      if (!doc) return res.status(404).json({ success: false, error: 'File not found.' });

      const adminAuth = verifyAdminAuth(req);
      if (!adminAuth.authorized) {
        const userAuth = await authenticateUser(req, User);
        if (!userAuth.authenticated) {
          return res.status(401).json({ success: false, error: 'Authentication required to delete files.' });
        }
        if (!doc.ownerEmail || userAuth.user.email !== doc.ownerEmail) {
          return res.status(403).json({ success: false, error: 'Forbidden: You do not own this file.' });
        }
      }

      await deleteTelegramChannelMessage(doc.telegramChannelId, doc.telegramMessageId);
      if (doc.backupChannelId && doc.backupMessageId) {
        await deleteTelegramChannelMessage(doc.backupChannelId, doc.backupMessageId).catch(() => {});
      }
      if (doc.r2Mirrored && doc.r2Key) {
        await deleteObjectFromR2(doc.r2Key);
      }

      doc.status = 'deleted';
      await doc.save();

      return res.status(200).json({ success: true, message: 'File deleted successfully.', fileId });
    }

    // POST /api/files/:fileId/track (Qualified View & Download reward attribution)
    if (req.method === 'POST' && action === 'track') {
      const trackRl = checkRateLimit(req, { keyPrefix: 'track', limit: 40, windowMs: 60000 });
      if (!trackRl.allowed) return res.status(429).json({ success: false, error: 'Rate limit exceeded.' });

      if (!fileId) return res.status(400).json({ success: false, error: 'fileId is required.' });
      const doc = await File.findOne({ fileId, status: 'active' }).lean();
      if (!doc) return res.status(404).json({ success: false, error: 'File not found.' });

      const {
        eventType = 'view',
        deviceId = '',
        watchedSeconds = 0,
        adImpression = false,
      } = req.body || {};

      // Derive viewer identity strictly from JWT if logged in; never trust unverified reward amounts
      const userAuth = await authenticateUser(req, User).catch(() => ({ authenticated: false }));
      const viewerEmail = userAuth.authenticated ? userAuth.user.email : '';

      const outcome = await recordQualifiedEngagement({
        req,
        fileDoc: doc,
        eventType: eventType === 'download' ? 'download' : 'view',
        viewerEmail,
        deviceId: String(deviceId || '').slice(0, 128),
        watchedSeconds: Math.min(36000, Math.max(0, Number(watchedSeconds) || 0)),
        adImpression: Boolean(adImpression),
      });

      return res.status(200).json({
        success: true,
        fileId: doc.fileId,
        ...outcome,
      });
    }

    if (req.method !== 'GET') {
      return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    // GET /api/files/:fileId or /api/files/:fileId/metadata
    if (fileId) {
      const doc = await File.findOne({ fileId, status: 'active' }).lean();
      if (!doc) return res.status(404).json({ success: false, error: 'File not found.' });

      const dto = toPublicFileDto(doc, origin);
      if (action === 'resolve') {
        const derivedSecret = process.env.TELEGRAM_BOT_TOKEN
          ? crypto
              .createHmac('sha256', process.env.TELEGRAM_BOT_TOKEN)
              .update('linkwala-worker-resolve')
              .digest('hex')
          : '';
        const workerSecret = process.env.WORKER_SHARED_SECRET || process.env.ADMIN_API_KEY || derivedSecret;
        const reqSecret = String(req.headers['x-worker-secret'] || '');
        const wsA = Buffer.from(reqSecret, 'utf8');
        const wsB = Buffer.from(String(workerSecret || ''), 'utf8');
        if (!workerSecret || wsA.length !== wsB.length || !crypto.timingSafeEqual(wsA, wsB)) {
          return res.status(401).json({ success: false, error: 'Unauthorized worker resolve.' });
        }
        return res.status(200).json({
          success: true,
          resolve: {
            fileId: doc.fileId,
            fileName: doc.fileName,
            fileSize: doc.fileSize,
            mimeType: doc.mimeType,
            telegramFileId: doc.telegramFileId,
            telegramChannelId: doc.telegramChannelId,
            telegramMessageId: doc.telegramMessageId,
            backupChannelId: doc.backupChannelId || null,
            backupMessageId: doc.backupMessageId || null,
            r2Mirrored: Boolean(doc.r2Mirrored),
            r2Key: doc.r2Key || null,
          },
        });
      }

      if (action === 'metadata') {
        let ownerHandle = dto.ownerTelegramUsername;
        if (!ownerHandle && doc.ownerEmail) {
          const ownerDoc = await User.findOne({ email: doc.ownerEmail })
            .select('telegramUsername')
            .lean();
          if (ownerDoc?.telegramUsername) {
            ownerHandle = `@${String(ownerDoc.telegramUsername).replace(/^@/, '')}`;
          }
        }
        // Redact creator email & private earnings on public share metadata lookup
        const publicMeta = {
          ...dto,
          ownerTelegramUsername: ownerHandle || null,
          earnedUsd: undefined,
          deliveryMode: doc.r2Mirrored ? 'telegram+r2' : 'telegram',
        };
        return res.status(200).json({
          success: true,
          metadata: publicMeta,
        });
      }

      return res.status(200).json({ success: true, file: dto });
    }

    // GET /api/files: User-scoped files MUST authenticate; unauthenticated calls see ONLY public admin catalog (ownerEmail: null)
    res.setHeader('Cache-Control', 'no-store');
    const { type, search, email: rawEmail, scope = '', page = 1, limit = 25 } = req.query;
    const query = { status: 'active' };

    const auth = await authenticateUser(req, User);
    if (scope === 'mine' || (rawEmail && String(rawEmail).trim())) {
      if (!auth.authenticated) {
        return res.status(401).json({ success: false, error: 'Authentication required to list your files.' });
      }
      if (rawEmail && normalizeEmail(rawEmail) !== auth.user.email) {
        return res.status(403).json({ success: false, error: 'Forbidden: Cannot access another user files.' });
      }
      query.ownerEmail = auth.user.email;
    } else if (auth.authenticated) {
      // Authenticated dashboard callers see only their own files by default
      query.ownerEmail = auth.user.email;
    } else {
      query.ownerEmail = null;
    }

    if (type && type !== 'all') {
      query.fileType = String(type).toLowerCase();
    }
    if (search && String(search).trim()) {
      const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.fileName = { $regex: escaped, $options: 'i' };
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
    const skip = (pageNum - 1) * limitNum;

    const [docs, total] = await Promise.all([
      File.find(query).sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
      File.countDocuments(query),
    ]);

    return res.status(200).json({
      success: true,
      data: docs.map((d) => toPublicFileDto(d, origin)),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    console.error('[api/files] Error:', err);
    return res.status(500).json({ success: false, error: 'Server error.' });
  }
}
