import crypto from 'node:crypto';
import File from '../models/File.js';
import User from '../models/User.js';
import ViewEvent from '../models/ViewEvent.js';
import PayoutRequest from '../models/PayoutRequest.js';
import WalletTransaction from '../models/WalletTransaction.js';
import { getClientIp, normalizeEmail } from '../lib/security.js';

export function getRewardConfig() {
  const cpmUsd = Math.max(0, Number(process.env.CREATOR_CPM_USD || 2.0)); // $2.00 per 1,000 qualified views
  const downloadCpmUsd = Math.max(0, Number(process.env.CREATOR_DOWNLOAD_CPM_USD || 0.5)); // $0.50 per 1,000 downloads
  const minWithdrawalUsd = Math.max(1, Number(process.env.MIN_WITHDRAWAL_USD || 5.0)); // $5.00 minimum payout
  const minWatchSeconds = Math.max(1, Number(process.env.MIN_WATCH_SECONDS || 8));
  const hourlyIpCap = Math.max(5, Number(process.env.HOURLY_IP_CAP || 30));

  return {
    currency: 'USD',
    cpmUsd: Number(cpmUsd.toFixed(2)),
    downloadCpmUsd: Number(downloadCpmUsd.toFixed(2)),
    perViewUsd: Number((cpmUsd / 1000).toFixed(5)),
    perDownloadUsd: Number((downloadCpmUsd / 1000).toFixed(5)),
    minWithdrawalUsd: Number(minWithdrawalUsd.toFixed(2)),
    minWatchSeconds,
    hourlyIpCap,
    payoutRates: [
      { label: 'Qualified Video Views', rate: `$${cpmUsd.toFixed(2)}`, unit: 'per 1,000 views' },
      { label: 'Unique File Downloads', rate: `$${downloadCpmUsd.toFixed(2)}`, unit: 'per 1,000 downloads' },
      { label: 'Minimum Withdrawal', rate: `$${minWithdrawalUsd.toFixed(2)}`, unit: 'UPI or PayPal' },
      { label: 'Processing Time', rate: '24–72h', unit: 'Admin verified payout' },
    ],
  };
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

const BOT_UA_REGEX =
  /bot|crawler|spider|curl|wget|python-requests|python-urllib|axios|node-fetch|postman|insomnia|headless|puppeteer|playwright|selenium|scrapy|httpie/i;

export function isSuspiciousUserAgent(req) {
  const ua = String(req.headers['user-agent'] || '').trim();
  if (!ua || ua.length < 8) return true;
  return BOT_UA_REGEX.test(ua);
}

/**
 * Anti-cheat "Qualified View & Download" engine (USD rewards):
 * 1. Rejects bot / headless / missing User-Agent requests
 * 2. Blocks uploader self-views / self-downloads
 * 3. Requires real playback >= MIN_WATCH_SECONDS (or verified ad impression) for views
 * 4. Enforces 1 unique event per IP AND per device/account within 24 hours
 * 5. Enforces hourly IP velocity limit to stop automated spam across files
 */
export async function recordQualifiedEngagement({
  req,
  fileDoc,
  eventType = 'view',
  viewerEmail = '',
  deviceId = '',
  watchedSeconds = 0,
  adImpression = false,
}) {
  const cfg = getRewardConfig();
  const type = eventType === 'download' ? 'download' : 'view';

  if (isSuspiciousUserAgent(req)) {
    return { counted: false, qualified: false, reason: 'bot_filtered', rewardUsd: 0 };
  }

  const cleanViewerEmail = normalizeEmail(viewerEmail || '');
  const cleanOwnerEmail = normalizeEmail(fileDoc.ownerEmail || '');
  const cleanDeviceId = String(deviceId || '').trim();

  // Rule 1: Self-view / self-download block
  if (cleanOwnerEmail && cleanViewerEmail && cleanOwnerEmail === cleanViewerEmail) {
    return { counted: false, qualified: false, reason: 'self_view_blocked', rewardUsd: 0 };
  }

  // Rule 2: Minimum watch duration gate for views
  if (type === 'view' && Number(watchedSeconds || 0) < cfg.minWatchSeconds && !adImpression) {
    return {
      counted: false,
      qualified: false,
      reason: 'insufficient_watch_time',
      minWatchSeconds: cfg.minWatchSeconds,
      rewardUsd: 0,
    };
  }

  const ip = getClientIp(req);
  const salt = process.env.VIEW_HASH_SALT || process.env.TELEGRAM_BOT_TOKEN || 'lw-view-salt';
  const ipHash = sha256(`${salt}:ip:${ip}`);
  const identityRaw = cleanViewerEmail || cleanDeviceId;
  const deviceHash = identityRaw ? sha256(`${salt}:dev:${identityRaw}`) : null;

  // Rule 3: 24-hour Unique IP + Unique Device/Account deduplication
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const dupConditions = [{ ipHash }];
  if (deviceHash) dupConditions.push({ deviceHash });

  const existing = await ViewEvent.findOne({
    fileId: fileDoc.fileId,
    eventType: type,
    createdAt: { $gte: since24h },
    $or: dupConditions,
  }).lean();

  if (existing) {
    return { counted: false, qualified: false, reason: 'duplicate_24h', rewardUsd: 0 };
  }

  // Rule 4: Hourly velocity cap per IP across all files
  const since1h = new Date(Date.now() - 60 * 60 * 1000);
  const hourlyCount = await ViewEvent.countDocuments({
    ipHash,
    createdAt: { $gte: since1h },
  });
  if (hourlyCount >= cfg.hourlyIpCap) {
    return { counted: false, qualified: false, reason: 'velocity_cap', rewardUsd: 0 };
  }

  const hasOwner = Boolean(cleanOwnerEmail || fileDoc.uploadedByTelegramId);
  const rewardUsd = hasOwner
    ? type === 'download'
      ? cfg.perDownloadUsd
      : cfg.perViewUsd
    : 0;

  await ViewEvent.create({
    fileId: fileDoc.fileId,
    eventType: type,
    ipHash,
    deviceHash,
    ownerEmail: cleanOwnerEmail || null,
    rewardUsd: rewardUsd,
  });

  const fileInc =
    type === 'download'
      ? { downloadsCount: 1, earnedUsd: rewardUsd }
      : { viewsCount: 1, qualifiedViews: 1, earnedUsd: rewardUsd };

  await File.updateOne({ fileId: fileDoc.fileId }, { $inc: fileInc });

  if (hasOwner && rewardUsd > 0) {
    const ownerQuery = cleanOwnerEmail
      ? { email: cleanOwnerEmail }
      : { telegramUserId: String(fileDoc.uploadedByTelegramId) };

    const updatedOwner = await User.findOneAndUpdate(
      ownerQuery,
      {
        $inc: {
          walletBalanceUsd: rewardUsd,
          totalEarnedUsd: rewardUsd,
        },
        $set: { lastRewardAt: new Date() },
        ...(cleanOwnerEmail
          ? { $setOnInsert: { email: cleanOwnerEmail, deviceId: `email:${cleanOwnerEmail}` } }
          : {}),
      },
      { upsert: Boolean(cleanOwnerEmail), new: true }
    ).lean();

    if (updatedOwner?.email) {
      await WalletTransaction.create({
        userEmail: updatedOwner.email,
        type: type === 'download' ? 'download_reward' : 'view_reward',
        amountUsd: rewardUsd,
        balanceAfterUsd: Number((updatedOwner.walletBalanceUsd || 0).toFixed(4)),
        fileId: fileDoc.fileId,
        note: `Qualified ${type}`,
      }).catch(() => {});
    }
  }

  return {
    counted: true,
    qualified: true,
    eventType: type,
    rewardUsd,
  };
}

export function isValidUpiId(upi = '') {
  return /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/.test(String(upi || '').trim());
}

export function validatePayoutTarget(method, target) {
  const cleanMethod = method === 'paypal' ? 'paypal' : 'upi';
  const cleanTarget = String(target || '').trim();
  if (cleanMethod === 'paypal') {
    const email = normalizeEmail(cleanTarget);
    if (!email) throw new Error('Enter a valid PayPal email address.');
    return { method: 'paypal', target: email };
  }
  if (!isValidUpiId(cleanTarget)) {
    throw new Error('Enter a valid UPI ID (e.g. name@okicici or mobile@ybl).');
  }
  return { method: 'upi', target: cleanTarget };
}

export async function createWithdrawalRequest({
  email,
  telegramUserId,
  amountUsd,
  payoutMethod = 'upi',
  payoutTarget = '',
}) {
  const cfg = getRewardConfig();
  const cleanEmail = normalizeEmail(email || '');
  if (!cleanEmail) {
    throw new Error('Connected Gmail account is required to withdraw.');
  }

  const { method, target } = validatePayoutTarget(payoutMethod, payoutTarget);
  const numericAmount = Number(Number(amountUsd).toFixed(2));
  if (!Number.isFinite(numericAmount) || numericAmount < cfg.minWithdrawalUsd) {
    throw new Error(`Minimum withdrawal amount is $${cfg.minWithdrawalUsd.toFixed(2)}.`);
  }

  const setFields =
    method === 'paypal'
      ? { payoutMethod: 'paypal', paypalEmail: target }
      : { payoutMethod: 'upi', upiId: target };

  // Atomic balance check & deduction moves funds into pending balance
  const updatedUser = await User.findOneAndUpdate(
    { email: cleanEmail, walletBalanceUsd: { $gte: numericAmount } },
    {
      $inc: { walletBalanceUsd: -numericAmount, walletPendingUsd: numericAmount },
      $set: setFields,
    },
    { new: true }
  ).lean();

  if (!updatedUser) {
    throw new Error('Insufficient USD wallet balance for this withdrawal.');
  }

  const payout = await PayoutRequest.create({
    userEmail: cleanEmail,
    telegramUserId: telegramUserId || updatedUser.telegramUserId || null,
    amountUsd: numericAmount,
    payoutMethod: method,
    payoutTarget: target,
    status: 'pending',
  });

  await WalletTransaction.create({
    userEmail: cleanEmail,
    type: 'withdrawal_request',
    amountUsd: -numericAmount,
    balanceAfterUsd: Number((updatedUser.walletBalanceUsd || 0).toFixed(2)),
    payoutId: String(payout._id),
    note: `Withdrawal via ${method.toUpperCase()} (${target})`,
  }).catch(() => {});

  return {
    payout,
    walletBalanceUsd: Number((updatedUser.walletBalanceUsd || 0).toFixed(2)),
  };
}
