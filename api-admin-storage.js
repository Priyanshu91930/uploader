import { connectDB } from './config/db.js';
import File from './models/File.js';
import { setCorsHeaders, verifyAdminAuth } from './lib/security.js';
import { getTelegramStorageHealth, resolveFreshTelegramDownloadUrl } from './services/telegramStorageService.js';
import { getR2Health } from './services/cloudflareR2Service.js';
import { mirrorFileDocToR2 } from './services/fileProcessorService.js';

export default async function handler(req, res) {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const auth = verifyAdminAuth(req);
  if (!auth.authorized) {
    return res.status(auth.status).json({ success: false, error: auth.error });
  }

  try {
    await connectDB();
    const action = req.query.action || '';

    // GET /api/admin/storage/stats
    if (req.method === 'GET' && action === 'stats') {
      const [
        totalFiles,
        totalVideos,
        totalDocuments,
        totalMirrored,
        failedFiles,
        sizeAgg,
      ] = await Promise.all([
        File.countDocuments({ status: { $ne: 'deleted' } }),
        File.countDocuments({ status: 'active', fileType: 'video' }),
        File.countDocuments({ status: 'active', fileType: 'document' }),
        File.countDocuments({ status: { $ne: 'deleted' }, r2Mirrored: true }),
        File.countDocuments({ status: 'failed' }),
        File.aggregate([
          { $match: { status: { $ne: 'deleted' } } },
          { $group: { _id: null, totalBytes: { $sum: '$fileSize' } } },
        ]),
      ]);

      return res.status(200).json({
        success: true,
        stats: {
          totalTelegramFiles: totalFiles,
          totalVideos,
          totalDocuments,
          totalFileCount: totalFiles,
          totalMirroredFiles: totalMirrored,
          failedFileProcessing: failedFiles,
          totalStorageBytes: sizeAgg[0]?.totalBytes || 0,
        },
      });
    }

    // GET /api/admin/storage/health
    if (req.method === 'GET' && action === 'health') {
      const [tgHealth, r2Health] = await Promise.all([
        getTelegramStorageHealth(),
        getR2Health(),
      ]);

      return res.status(200).json({
        success: true,
        health: {
          mongodb: { ok: true },
          telegram: tgHealth,
          cloudflareR2: r2Health,
          overall: tgHealth.ok ? 'healthy' : 'degraded',
        },
      });
    }

    // GET /api/admin/storage/files (Admin full view including telegramMessageId & status)
    if (req.method === 'GET' && action === 'files') {
      const { search = '', status = 'all', page = 1, limit = 30 } = req.query;
      const query = status === 'all' ? { status: { $ne: 'deleted' } } : { status };
      if (search && String(search).trim()) {
        const esc = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        query.$or = [
          { fileName: { $regex: esc, $options: 'i' } },
          { fileId: { $regex: esc, $options: 'i' } },
        ];
      }

      const docs = await File.find(query)
        .sort({ createdAt: -1 })
        .skip((Math.max(1, parseInt(page, 10) || 1) - 1) * (parseInt(limit, 10) || 30))
        .limit(parseInt(limit, 10) || 30)
        .lean();

      return res.status(200).json({
        success: true,
        data: docs.map((d) => ({
          fileId: d.fileId,
          fileName: d.fileName,
          fileSize: d.fileSize,
          mimeType: d.mimeType,
          fileType: d.fileType,
          telegramMessageId: d.telegramMessageId,
          status: d.status,
          r2Mirrored: Boolean(d.r2Mirrored),
          errorMessage: d.errorMessage || null,
          createdAt: d.createdAt,
        })),
      });
    }

    // POST /api/admin/storage/mirror
    if (req.method === 'POST' && action === 'mirror') {
      const { fileId } = req.body || {};
      if (!fileId) return res.status(400).json({ success: false, error: 'fileId is required.' });

      const doc = await File.findOne({ fileId, status: { $ne: 'deleted' } });
      if (!doc) return res.status(404).json({ success: false, error: 'File not found.' });

      const updated = await mirrorFileDocToR2(doc);
      return res.status(200).json({
        success: true,
        fileId: updated.fileId,
        r2Mirrored: updated.r2Mirrored,
        r2Key: updated.r2Key,
      });
    }

    // POST /api/admin/storage/retry
    if (req.method === 'POST' && action === 'retry') {
      const { fileId } = req.body || {};
      if (!fileId) return res.status(400).json({ success: false, error: 'fileId is required.' });

      const doc = await File.findOne({ fileId, status: { $ne: 'deleted' } });
      if (!doc) return res.status(404).json({ success: false, error: 'File not found.' });

      try {
        await resolveFreshTelegramDownloadUrl(doc.telegramFileId);
        doc.status = 'active';
        doc.errorMessage = null;
        await doc.save();
        return res.status(200).json({ success: true, fileId: doc.fileId, status: 'active' });
      } catch (retryErr) {
        doc.status = 'failed';
        doc.errorMessage = retryErr.message;
        await doc.save();
        return res.status(500).json({ success: false, error: retryErr.message });
      }
    }

    return res.status(400).json({ success: false, error: 'Invalid admin storage action.' });
  } catch (err) {
    console.error('[api/admin/storage] Error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Admin storage error.' });
  }
}
