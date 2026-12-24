import crypto from 'node:crypto';
import { connectDB } from './config/db.js';
import File from './models/File.js';
import {
  setCorsHeaders,
  verifyAdminAuth,
  checkRateLimit,
  toPublicFileDto,
  normalizeEmail,
} from './lib/security.js';
import { deleteTelegramChannelMessage } from './services/telegramStorageService.js';
import { deleteObjectFromR2 } from './services/cloudflareR2Service.js';

export default async function handler(req, res) {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const rl = checkRateLimit(req, { keyPrefix: 'files', limit: 150, windowMs: 60000 });
  if (!rl.allowed) return res.status(429).json({ success: false, error: 'Rate limit exceeded.' });

  try {
    await connectDB();

    const fileId = req.query.fileId ? String(req.query.fileId).trim() : '';
    const action = req.query.action ? String(req.query.action).trim() : '';
    const origin = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`;

    // DELETE /api/files/:fileId (Admin Only)
    if (req.method === 'DELETE') {
      const auth = verifyAdminAuth(req);
      if (!auth.authorized) return res.status(auth.status).json({ success: false, error: auth.error });
      if (!fileId) return res.status(400).json({ success: false, error: 'fileId is required.' });

      const doc = await File.findOne({ fileId, status: { $ne: 'deleted' } });
      if (!doc) return res.status(404).json({ success: false, error: 'File not found.' });

      await deleteTelegramChannelMessage(doc.telegramChannelId, doc.telegramMessageId);
      if (doc.r2Mirrored && doc.r2Key) {
        await deleteObjectFromR2(doc.r2Key);
      }

      doc.status = 'deleted';
      await doc.save();

      return res.status(200).json({ success: true, message: 'File deleted successfully.', fileId });
    }

    if (req.method !== 'GET') {
      return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    // GET /api/files/:fileId or /api/files/:fileId/metadata
    if (fileId) {
      const doc = await File.findOne({ fileId, status: { $ne: 'deleted' } }).lean();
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
        if (!workerSecret || reqSecret !== workerSecret) {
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
            r2Mirrored: Boolean(doc.r2Mirrored),
            r2Key: doc.r2Key || null,
          },
        });
      }

      if (action === 'metadata') {
        return res.status(200).json({
          success: true,
          metadata: {
            ...dto,
            deliveryMode: doc.r2Mirrored ? 'telegram+r2' : 'telegram',
          },
        });
      }

      return res.status(200).json({ success: true, file: dto });
    }

    // GET /api/files (isolated per user when ?email=... is passed; public files otherwise)
    const { type, search, email: rawEmail, page = 1, limit = 25 } = req.query;
    const query = { status: 'active' };

    if (rawEmail && String(rawEmail).trim()) {
      const cleanEmail = normalizeEmail(rawEmail);
      if (!cleanEmail) {
        return res.status(400).json({ success: false, error: 'Invalid email filter.' });
      }
      query.ownerEmail = cleanEmail;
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
    return res.status(500).json({ success: false, error: err.message || 'Server error.' });
  }
}
