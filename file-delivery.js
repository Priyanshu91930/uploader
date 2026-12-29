import { Readable } from 'node:stream';
import { connectDB } from './config/db.js';
import File from './models/File.js';
import { setCorsHeaders, checkRateLimit, verifySignedDeliveryQuery } from './lib/security.js';
import { fetchTelegramFileStream } from './services/telegramStorageService.js';
import { fetchObjectFromR2, getR2Config } from './services/cloudflareR2Service.js';

/**
 * Streams a file cleanly from Cloudflare R2 or Telegram Storage with full HTTP Range support
 * Handles:
 *   GET /watch/:fileId
 *   GET /download/:fileId
 *   GET /api/files/:fileId/watch
 *   GET /api/files/:fileId/download
 */
export default async function handler(req, res) {
  setCorsHeaders(res, req);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  const rl = checkRateLimit(req, { keyPrefix: 'delivery', limit: 240, windowMs: 60000 });
  if (!rl.allowed) return res.status(429).json({ success: false, error: 'Too many requests.' });

  const fileId = req.query.fileId ? String(req.query.fileId).trim() : '';
  const mode = req.query.mode === 'download' ? 'download' : 'watch';

  if (!fileId) {
    return res.status(400).json({ success: false, error: 'Missing fileId.' });
  }

  const sigCheck = verifySignedDeliveryQuery(fileId, mode, req.query);
  if (!sigCheck.valid) {
    return res.status(403).json({ success: false, error: sigCheck.error });
  }

  try {
    await connectDB();
    const doc = await File.findOne({ fileId, status: 'active' }).lean();
    if (!doc) {
      return res.status(404).json({ success: false, error: 'File not found or unavailable.' });
    }

    const rangeHeader = req.headers.range || null;
    const r2Cfg = getR2Config();
    const strategy = r2Cfg.deliveryStrategy; // 'telegram_only' | 'r2_only' | 'auto_r2_fallback'

    let upstreamRes = null;

    if (strategy === 'r2_only') {
      if (!doc.r2Mirrored || !doc.r2Key) {
        return res.status(404).json({ success: false, error: 'File has not been mirrored to R2 yet.' });
      }
      upstreamRes = await fetchObjectFromR2(doc.r2Key, rangeHeader);
    } else if (strategy === 'telegram_only') {
      upstreamRes = await fetchTelegramFileStream(doc.telegramFileId, rangeHeader);
    } else {
      // 'auto_r2_fallback': Prefer R2 if mirrored, fall back to Telegram; or Telegram with R2 fallback
      if (doc.r2Mirrored && doc.r2Key && r2Cfg.configured) {
        try {
          const r2Res = await fetchObjectFromR2(doc.r2Key, rangeHeader);
          if (r2Res.ok || r2Res.status === 206) {
            upstreamRes = r2Res;
          }
        } catch (e) {}
      }

      if (!upstreamRes) {
        try {
          upstreamRes = await fetchTelegramFileStream(doc.telegramFileId, rangeHeader);
        } catch (tgErr) {
          if (doc.r2Mirrored && doc.r2Key && r2Cfg.configured) {
            upstreamRes = await fetchObjectFromR2(doc.r2Key, rangeHeader);
          } else {
            throw tgErr;
          }
        }
      }
    }

    if (!upstreamRes || (!upstreamRes.ok && upstreamRes.status !== 206)) {
      return res.status(upstreamRes?.status || 502).json({
        success: false,
        error: `Upstream storage returned ${upstreamRes?.status || 502}`,
      });
    }

    const contentType = doc.mimeType || upstreamRes.headers.get('content-type') || 'application/octet-stream';
    const contentLength = upstreamRes.headers.get('content-length');
    const contentRange = upstreamRes.headers.get('content-range');
    const safeName = (doc.fileName || `${doc.fileId}`).replace(/["\r\n]/g, '');

    res.status(upstreamRes.status);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (mode === 'download') {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
      );
      res.setHeader('Cache-Control', 'private, max-age=3600');
    } else {
      res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }

    if (req.method === 'HEAD' || !upstreamRes.body) {
      return res.end();
    }

    const nodeStream = Readable.fromWeb(upstreamRes.body);
    nodeStream.on('error', (streamErr) => {
      console.error('[file-delivery] Stream error:', streamErr.message);
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    nodeStream.pipe(res);
  } catch (err) {
    console.error('[file-delivery] Error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, error: err.message || 'Delivery failed.' });
    }
    res.end();
  }
}
