import { connectDB } from './config/db.js';
import authHandler from './api-auth.js';
import File from './models/File.js';
import User from './models/User.js';
import PayoutRequest from './models/PayoutRequest.js';
import WalletTransaction from './models/WalletTransaction.js';
import {
  setCorsHeaders,
  checkRateLimit,
  authenticateUser,
  toPublicFileDto,
} from './lib/security.js';
import {
  getRewardConfig,
  createWithdrawalRequest,
  validatePayoutTarget,
} from './services/rewardService.js';

export default async function handler(req, res) {
  if (req.query?.scope === 'auth') {
    return authHandler(req, res);
  }
  setCorsHeaders(res, req);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const rl = checkRateLimit(req, { keyPrefix: 'creator', limit: 90, windowMs: 60000 });
  if (!rl.allowed) return res.status(429).json({ success: false, error: 'Rate limit exceeded.' });

  try {
    await connectDB();

    // Strict JWT authentication: derive user identity from verified token only (prevents IDOR)
    const auth = await authenticateUser(req, User);
    if (!auth.authenticated) {
      return res.status(auth.status).json({ success: false, error: auth.error });
    }

    const email = auth.user.email;
    const action = String(req.query.action || (req.body && req.body.action) || 'stats').trim();
    const origin = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`;
    const cfg = getRewardConfig();

    // GET /api/creator/stats
    if (req.method === 'GET' && action === 'stats') {
      res.setHeader('Cache-Control', 'no-store');
      const [user, files, payouts, transactions, fileTotals] = await Promise.all([
        User.findOne({ email }).lean(),
        File.find({ ownerEmail: email, status: 'active' })
          .sort({ qualifiedViews: -1, createdAt: -1 })
          .limit(30)
          .lean(),
        PayoutRequest.find({ userEmail: email }).sort({ createdAt: -1 }).limit(15).lean(),
        WalletTransaction.find({ userEmail: email }).sort({ createdAt: -1 }).limit(25).lean(),
        File.aggregate([
          { $match: { ownerEmail: email, status: 'active' } },
          {
            $group: {
              _id: null,
              totalFiles: { $sum: 1 },
              totalViews: { $sum: '$viewsCount' },
              qualifiedViews: { $sum: '$qualifiedViews' },
              totalDownloads: { $sum: '$downloadsCount' },
              totalStorageBytes: { $sum: '$fileSize' },
            },
          },
        ]),
      ]);

      const agg = fileTotals[0] || {};
      return res.status(200).json({
        success: true,
        config: cfg,
        wallet: {
          email,
          telegramConnected: Boolean(user?.telegramUserId),
          telegramUsername: user?.telegramUsername || null,
          walletBalanceUsd: Number((user?.walletBalanceUsd || 0).toFixed(2)),
          walletPendingUsd: Number((user?.walletPendingUsd || 0).toFixed(2)),
          totalEarnedUsd: Number((user?.totalEarnedUsd || 0).toFixed(2)),
          totalWithdrawnUsd: Number((user?.totalWithdrawnUsd || 0).toFixed(2)),
          payoutMethod: user?.payoutMethod || 'upi',
          upiId: user?.upiId || '',
          paypalEmail: user?.paypalEmail || '',
        },
        totals: {
          totalFiles: agg.totalFiles || 0,
          totalViews: agg.totalViews || 0,
          qualifiedViews: agg.qualifiedViews || 0,
          totalDownloads: agg.totalDownloads || 0,
          totalStorageBytes: agg.totalStorageBytes || 0,
        },
        files: files.map((f) => toPublicFileDto(f, origin)),
        payouts: payouts.map((p) => ({
          id: String(p._id),
          amountUsd: Number((p.amountUsd || 0).toFixed(2)),
          payoutMethod: p.payoutMethod || 'upi',
          payoutTarget: p.payoutTarget || '',
          status: p.status,
          adminNote: p.adminNote || '',
          createdAt: p.createdAt,
          processedAt: p.processedAt || null,
        })),
        transactions: transactions.map((tx) => ({
          id: String(tx._id),
          type: tx.type,
          amountUsd: Number((tx.amountUsd || 0).toFixed(4)),
          balanceAfterUsd: tx.balanceAfterUsd,
          fileId: tx.fileId || null,
          note: tx.note || '',
          createdAt: tx.createdAt,
        })),
      });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    const {
      payoutMethod = 'upi',
      payoutTarget,
      upiId,
      paypalEmail,
      amountUsd,
    } = req.body || {};

    const resolvedTarget =
      payoutTarget || (payoutMethod === 'paypal' ? paypalEmail : upiId) || '';

    // POST /api/creator/payout-method (or legacy /api/creator/upi)
    if (action === 'payout-method' || action === 'upi') {
      try {
        const { method, target } = validatePayoutTarget(payoutMethod, resolvedTarget);
        const setFields =
          method === 'paypal'
            ? { payoutMethod: 'paypal', paypalEmail: target }
            : { payoutMethod: 'upi', upiId: target };
        await User.updateOne({ email }, { $set: setFields });
        return res.status(200).json({ success: true, payoutMethod: method, payoutTarget: target });
      } catch (vErr) {
        return res.status(400).json({ success: false, error: vErr.message });
      }
    }

    // POST /api/creator/withdraw
    if (action === 'withdraw') {
      try {
        const result = await createWithdrawalRequest({
          email,
          amountUsd,
          payoutMethod,
          payoutTarget: resolvedTarget,
        });
        return res.status(200).json({
          success: true,
          payout: {
            id: String(result.payout._id),
            amountUsd: result.payout.amountUsd,
            payoutMethod: result.payout.payoutMethod,
            payoutTarget: result.payout.payoutTarget,
            status: result.payout.status,
            createdAt: result.payout.createdAt,
          },
          walletBalanceUsd: result.walletBalanceUsd,
        });
      } catch (wErr) {
        return res.status(400).json({ success: false, error: wErr.message });
      }
    }

    return res.status(400).json({ success: false, error: 'Invalid creator action.' });
  } catch (err) {
    console.error('[api/creator] Error:', err);
    return res.status(500).json({ success: false, error: 'Server error.' });
  }
}
