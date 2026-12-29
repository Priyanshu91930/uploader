import { connectDB } from './config/db.js';
import File from './models/File.js';
import User from './models/User.js';
import PayoutRequest from './models/PayoutRequest.js';
import WalletTransaction from './models/WalletTransaction.js';
import { setCorsHeaders, verifyAdminAccess } from './lib/security.js';
import { getTelegramStorageHealth, resolveFreshTelegramDownloadUrl } from './services/telegramStorageService.js';
import { getR2Health } from './services/cloudflareR2Service.js';
import { mirrorFileDocToR2 } from './services/fileProcessorService.js';

export default async function handler(req, res) {
  setCorsHeaders(res, req);
  if (req.method === 'OPTIONS') return res.status(200).end();
  res.setHeader('Cache-Control', 'no-store');

  try {
    await connectDB();

    const auth = await verifyAdminAccess(req, User);
    if (!auth.authorized) {
      return res.status(auth.status).json({ success: false, error: auth.error });
    }

    const action = req.query.action || '';

    // GET /api/admin/storage/overview (Full owner dashboard: stats, users, files, payouts + telegram usernames)
    if (req.method === 'GET' && action === 'overview') {
      const [users, files, payouts, fileByOwnerAgg, globalFileAgg] = await Promise.all([
        User.find({}).sort({ totalEarnedUsd: -1, createdAt: -1 }).limit(200).lean(),
        File.find({ status: { $ne: 'deleted' } }).sort({ createdAt: -1 }).limit(100).lean(),
        PayoutRequest.find({}).sort({ createdAt: -1 }).limit(100).lean(),
        File.aggregate([
          { $match: { status: 'active', ownerEmail: { $ne: null } } },
          {
            $group: {
              _id: '$ownerEmail',
              fileCount: { $sum: 1 },
              qualifiedViews: { $sum: '$qualifiedViews' },
              downloadsCount: { $sum: '$downloadsCount' },
              storageBytes: { $sum: '$fileSize' },
            },
          },
        ]),
        File.aggregate([
          { $match: { status: { $ne: 'deleted' } } },
          {
            $group: {
              _id: null,
              totalFiles: { $sum: 1 },
              totalViews: { $sum: '$viewsCount' },
              qualifiedViews: { $sum: '$qualifiedViews' },
              totalDownloads: { $sum: '$downloadsCount' },
              totalStorageBytes: { $sum: '$fileSize' },
              totalFileEarnedUsd: { $sum: '$earnedUsd' },
            },
          },
        ]),
      ]);

      const userByEmail = new Map();
      const statsByOwner = new Map();
      fileByOwnerAgg.forEach((row) => statsByOwner.set(String(row._id).toLowerCase(), row));

      let telegramConnectedUsers = 0;
      let totalWalletAvailableUsd = 0;
      let totalPendingBalanceUsd = 0;
      let totalEarnedAllUsersUsd = 0;
      let totalWithdrawnAllUsersUsd = 0;

      const userDtos = users.map((u) => {
        const emailKey = u.email ? String(u.email).toLowerCase() : '';
        if (emailKey) userByEmail.set(emailKey, u);
        if (u.telegramUserId) telegramConnectedUsers++;
        totalWalletAvailableUsd += Number(u.walletBalanceUsd || 0);
        totalPendingBalanceUsd += Number(u.walletPendingUsd || 0);
        totalEarnedAllUsersUsd += Number(u.totalEarnedUsd || 0);
        totalWithdrawnAllUsersUsd += Number(u.totalWithdrawnUsd || 0);

        const fStat = statsByOwner.get(emailKey) || {};
        return {
          id: String(u._id),
          email: u.email || null,
          name: u.name || (u.email ? u.email.split('@')[0] : 'Guest'),
          telegramUserId: u.telegramUserId || null,
          telegramUsername: u.telegramUsername ? `@${String(u.telegramUsername).replace(/^@/, '')}` : null,
          telegramConnected: Boolean(u.telegramUserId),
          fileCount: fStat.fileCount || 0,
          qualifiedViews: fStat.qualifiedViews || 0,
          downloadsCount: fStat.downloadsCount || 0,
          storageBytes: fStat.storageBytes || 0,
          walletBalanceUsd: Number((u.walletBalanceUsd || 0).toFixed(2)),
          walletPendingUsd: Number((u.walletPendingUsd || 0).toFixed(2)),
          totalEarnedUsd: Number((u.totalEarnedUsd || 0).toFixed(2)),
          totalWithdrawnUsd: Number((u.totalWithdrawnUsd || 0).toFixed(2)),
          payoutMethod: u.payoutMethod || 'upi',
          upiId: u.upiId || '',
          paypalEmail: u.paypalEmail || '',
          createdAt: u.createdAt,
        };
      });

      const fileDtos = files.map((d) => {
        const ownerDoc = d.ownerEmail ? userByEmail.get(String(d.ownerEmail).toLowerCase()) : null;
        const tgRaw = d.ownerTelegramUsername || ownerDoc?.telegramUsername || '';
        return {
          fileId: d.fileId,
          fileName: d.fileName,
          fileSize: d.fileSize || 0,
          fileType: d.fileType,
          ownerEmail: d.ownerEmail || null,
          ownerTelegramUsername: tgRaw ? `@${String(tgRaw).replace(/^@/, '')}` : null,
          qualifiedViews: d.qualifiedViews || 0,
          downloadsCount: d.downloadsCount || 0,
          earnedUsd: Number((d.earnedUsd || 0).toFixed(4)),
          status: d.status,
          createdAt: d.createdAt,
        };
      });

      const payoutDtos = payouts.map((p) => {
        const ownerDoc = p.userEmail ? userByEmail.get(String(p.userEmail).toLowerCase()) : null;
        return {
          id: String(p._id),
          userEmail: p.userEmail,
          telegramUsername: ownerDoc?.telegramUsername
            ? `@${String(ownerDoc.telegramUsername).replace(/^@/, '')}`
            : null,
          telegramUserId: p.telegramUserId || ownerDoc?.telegramUserId || null,
          amountUsd: Number((p.amountUsd || 0).toFixed(2)),
          payoutMethod: p.payoutMethod || 'upi',
          payoutTarget: p.payoutTarget || '',
          status: p.status,
          adminNote: p.adminNote || '',
          createdAt: p.createdAt,
          processedAt: p.processedAt || null,
        };
      });

      const gAgg = globalFileAgg[0] || {};
      const pendingPayoutsCount = payouts.filter((p) => p.status === 'pending').length;

      return res.status(200).json({
        success: true,
        summary: {
          totalUsers: users.length,
          telegramConnectedUsers,
          totalFiles: gAgg.totalFiles || 0,
          totalViews: gAgg.totalViews || 0,
          qualifiedViews: gAgg.qualifiedViews || 0,
          totalDownloads: gAgg.totalDownloads || 0,
          totalStorageBytes: gAgg.totalStorageBytes || 0,
          totalEarnedUsd: Number(totalEarnedAllUsersUsd.toFixed(2)),
          totalWalletAvailableUsd: Number(totalWalletAvailableUsd.toFixed(2)),
          totalPendingBalanceUsd: Number(totalPendingBalanceUsd.toFixed(2)),
          totalWithdrawnUsd: Number(totalWithdrawnAllUsersUsd.toFixed(2)),
          pendingPayoutsCount,
        },
        users: userDtos,
        files: fileDtos,
        payouts: payoutDtos,
      });
    }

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
          ownerEmail: d.ownerEmail || null,
          uploadedByTelegramId: d.uploadedByTelegramId || null,
          qualifiedViews: d.qualifiedViews || 0,
          downloadsCount: d.downloadsCount || 0,
          earnedUsd: Number((d.earnedUsd || 0).toFixed(4)),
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

    // GET /api/admin/storage/payouts
    if (req.method === 'GET' && action === 'payouts') {
      const list = await PayoutRequest.find({}).sort({ createdAt: -1 }).limit(50).lean();
      return res.status(200).json({ success: true, data: list });
    }

    // POST /api/admin/storage/payouts (approve / paid / reject with atomic refund)
    if (req.method === 'POST' && action === 'payouts') {
      const { payoutId, status: nextStatus, adminNote = '' } = req.body || {};
      if (!payoutId || !['approved', 'paid', 'rejected'].includes(nextStatus)) {
        return res.status(400).json({ success: false, error: 'payoutId and valid status required.' });
      }
      const existing = await PayoutRequest.findById(payoutId);
      if (!existing) return res.status(404).json({ success: false, error: 'Payout not found.' });
      if (existing.status === 'paid' || existing.status === 'rejected') {
        return res.status(400).json({ success: false, error: `Payout already ${existing.status}.` });
      }

      if (nextStatus === 'rejected') {
        const refundedUser = await User.findOneAndUpdate(
          { email: existing.userEmail },
          {
            $inc: {
              walletBalanceUsd: existing.amountUsd || 0,
              walletPendingUsd: -(existing.amountUsd || 0),
            },
          },
          { new: true }
        ).lean();
        await WalletTransaction.create({
          userEmail: existing.userEmail,
          type: 'withdrawal_refund',
          amountUsd: existing.amountUsd || 0,
          balanceAfterUsd: Number((refundedUser?.walletBalanceUsd || 0).toFixed(2)),
          payoutId: String(existing._id),
          note: adminNote || 'Withdrawal rejected & refunded',
        }).catch(() => {});
      } else if (nextStatus === 'paid') {
        const paidUser = await User.findOneAndUpdate(
          { email: existing.userEmail },
          {
            $inc: {
              totalWithdrawnUsd: existing.amountUsd || 0,
              walletPendingUsd: -(existing.amountUsd || 0),
            },
          },
          { new: true }
        ).lean();
        await WalletTransaction.create({
          userEmail: existing.userEmail,
          type: 'withdrawal_paid',
          amountUsd: -(existing.amountUsd || 0),
          balanceAfterUsd: Number((paidUser?.walletBalanceUsd || 0).toFixed(2)),
          payoutId: String(existing._id),
          note: adminNote || 'Withdrawal paid by admin',
        }).catch(() => {});
      }

      existing.status = nextStatus;
      existing.adminNote = String(adminNote || '');
      existing.processedAt = new Date();
      await existing.save();
      return res.status(200).json({ success: true, payout: existing });
    }

    return res.status(400).json({ success: false, error: 'Invalid admin storage action.' });
  } catch (err) {
    console.error('[api/admin/storage] Error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Admin storage error.' });
  }
}
