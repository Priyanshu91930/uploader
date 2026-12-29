import crypto from 'node:crypto';
import { connectDB } from './config/db.js';
import Video from './models/Video.js';
import User from './models/User.js';
import File from './models/File.js';
import TelegramConnectSession from './models/TelegramConnectSession.js';
import {
  isAuthorizedTelegramAdmin,
  normalizeEmail,
  verifyConnectCode,
  toPublicFileDto,
  escapeHtml,
} from './lib/security.js';
import {
  copyFileToStorageChannel,
  extractTelegramMediaMeta,
} from './services/telegramStorageService.js';
import { indexTelegramFileRecord } from './services/fileProcessorService.js';
import { getRewardConfig, createWithdrawalRequest } from './services/rewardService.js';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CLOUDFLARE_STREAM_URL = process.env.CLOUDFLARE_STREAM_URL || 'https://linkwala.solankipriyanshu94.workers.dev';
// Multi-user account linking enabled by default (set REQUIRE_GMAIL_CONNECT=false to allow anonymous uploads)
const REQUIRE_GMAIL_CONNECT = process.env.REQUIRE_GMAIL_CONNECT !== 'false';

function getPublicOrigin(req) {
  const configured = (process.env.APP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (configured && !/workers\.dev|r2\.dev|cloudflare/i.test(configured)) {
    return configured;
  }
  const hostOrigin = req?.headers?.host
    ? `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`
    : 'https://uploader-zwsb.vercel.app';
  return /workers\.dev|r2\.dev|cloudflare/i.test(hostOrigin)
    ? 'https://uploader-zwsb.vercel.app'
    : hostOrigin;
}

async function linkTelegramUserToEmail(email, fromUser) {
  const tgId = String(fromUser.id);
  // Ensure this Telegram user isn't left bound to an older Gmail
  await User.updateMany(
    { telegramUserId: tgId, email: { $ne: email } },
    {
      $set: {
        telegramUserId: null,
        telegramUsername: null,
        telegramFirstName: null,
        telegramConnectedAt: null,
      },
    }
  );

  const user = await User.findOneAndUpdate(
    { email },
    {
      $set: {
        email,
        telegramUserId: tgId,
        telegramUsername: fromUser.username || null,
        telegramFirstName: fromUser.first_name || null,
        telegramConnectedAt: new Date(),
      },
      $setOnInsert: {
        deviceId: `email:${email}`,
      },
    },
    { upsert: true, new: true }
  );

  await TelegramConnectSession.deleteOne({ telegramUserId: tgId }).catch(() => {});
  return user;
}

/**
 * Send interactive message to Telegram chat
 */
async function sendTelegramMessage(chatId, text, extra = {}) {
  try {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        ...extra,
      }),
    });
  } catch (err) {
    console.error('Failed to send telegram message:', err);
  }
}

/**
 * Helper to fetch file_path from Telegram Bot API using file_id
 */
async function getTelegramFilePath(fileId) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileId}`;
  const response = await fetch(url);
  const data = await response.json();
  if (data.ok && data.result) {
    return data.result.file_path;
  }
  throw new Error(data.description || 'Failed to get file path from Telegram');
}

/**
 * Convert photo file_id directly to Cloudflare Image CDN link
 */
async function getPhotoCdnUrl(photoFileId) {
  try {
    const filePath = await getTelegramFilePath(photoFileId);
    return `${CLOUDFLARE_STREAM_URL}/image?path=${encodeURIComponent(filePath)}`;
  } catch (err) {
    console.error('Failed to get photo CDN URL:', err.message);
    return '';
  }
}

/**
 * Parse post link e.g. https://t.me/c/4315694064/3
 * Returns { chatId: "-1004315694064", messageId: 3 }
 */
function parseTelegramPostLink(link) {
  // Pattern 1: Private channel post link https://t.me/c/4315694064/3
  const privateMatch = link.match(/t\.me\/c\/(\d+)\/(\d+)/i);
  if (privateMatch) {
    return {
      chatId: `-100${privateMatch[1]}`,
      messageId: parseInt(privateMatch[2], 10),
    };
  }

  // Pattern 2: Public channel post link https://t.me/mychannel/123
  const publicMatch = link.match(/t\.me\/([a-zA-Z0-9_]+)\/(\d+)/i);
  if (publicMatch) {
    return {
      chatId: `@${publicMatch[1]}`,
      messageId: parseInt(publicMatch[2], 10),
    };
  }

  return null;
}

/**
 * Fetch video file from dump channel message by forwarding it to bot's chat
 */
async function resolveVideoFromPostLink(postLink, botChatId) {
  const parsed = parseTelegramPostLink(postLink);
  if (!parsed) return null;

  try {
    // Copy/Forward the original message from the dump channel to inspect its video file
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/copyMessage`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: botChatId,
        from_chat_id: parsed.chatId,
        message_id: parsed.messageId,
      }),
    });

    const data = await res.json();
    if (!data.ok || !data.result) {
      console.warn('copyMessage failed, trying forwardMessage:', data.description);
      const fwdUrl = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/forwardMessage`;
      const fwdRes = await fetch(fwdUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: botChatId,
          from_chat_id: parsed.chatId,
          message_id: parsed.messageId,
        }),
      });
      const fwdData = await fwdRes.json();
      if (fwdData.ok && fwdData.result) {
        const msg = fwdData.result;
        return msg.video || msg.document;
      }
      return null;
    }

    return null;
  } catch (err) {
    console.error('Failed to resolve video from post link:', err);
    return null;
  }
}

/**
 * Helper to parse tags and title from message caption
 */
function parseCaption(caption = '') {
  const hashtagRegex = /#(\w+)/g;
  const tags = [];
  let match;
  while ((match = hashtagRegex.exec(caption)) !== null) {
    tags.push(match[1].toLowerCase());
  }

  let cleanTitle = caption
    .replace(/#\w+/g, '')
    .replace(/https?:\/\/t\.me\/[^\s]+/gi, '')
    .trim();

  if (!cleanTitle) {
    cleanTitle = `Video_${Date.now()}`;
  }

  return {
    title: cleanTitle,
    tags: tags.length > 0 ? tags : ['viral'],
    isPremium: tags.includes('premium'),
  };
}

// In-memory set to prevent duplicate execution from Telegram retries and edit updates
const processedMessages = new Set();

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  // Verify Telegram Webhook Secret Token when configured
  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (expectedSecret) {
    const reqSecret = String(req.headers['x-telegram-bot-api-secret-token'] || '');
    const a = Buffer.from(reqSecret, 'utf8');
    const b = Buffer.from(String(expectedSecret), 'utf8');
    if (!reqSecret || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: 'Unauthorized webhook request.' });
    }
  }

  try {
    const update = req.body;

    // Ignore edited posts
    if (update.edited_message || update.edited_channel_post) {
      return res.status(200).json({ status: 'Ignored: Edited message' });
    }

    // Handle Inline Keyboard Yes/No Confirmation for 1-Tap Account Linking
    if (update.callback_query) {
      const cb = update.callback_query;
      const cbData = String(cb.data || '');
      const cbChatId = cb.message?.chat?.id;
      const cbMsgId = cb.message?.message_id;

      await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callback_query_id: cb.id }),
      }).catch(() => {});

      const editCbMessage = async (newText) => {
        if (!cbChatId || !cbMsgId) return;
        await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageText`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: cbChatId,
            message_id: cbMsgId,
            text: newText,
            parse_mode: 'HTML',
          }),
        }).catch(() => {});
      };

      const confirmMatch = cbData.match(/^confirm_link:(lw_[a-zA-Z0-9_-]{6,48})$/);
      const cancelMatch = cbData.match(/^cancel_link:(lw_[a-zA-Z0-9_-]{6,48})$/);

      if (confirmMatch) {
        await connectDB();
        const startToken = confirmMatch[1];
        const tokSession = await TelegramConnectSession.findOne({
          startToken,
          expiresAt: { $gt: new Date() },
        }).lean();

        if (!tokSession?.pendingEmail) {
          await editCbMessage(
            `⏳ <b>Connection link has expired.</b>\n\n` +
              `Open <b>LinkWala App → Quick Actions → Telegram</b> and tap <b>Open Telegram Bot</b> again.`
          );
          return res.status(200).json({ status: 'Expired confirm token' });
        }

        await linkTelegramUserToEmail(tokSession.pendingEmail, cb.from);
        await TelegramConnectSession.deleteOne({ _id: tokSession._id }).catch(() => {});
        const tgDisplay = cb.from?.username
          ? `@${escapeHtml(cb.from.username)}`
          : escapeHtml(cb.from?.first_name || String(cb.from?.id || 'User'));

        await editCbMessage(
          `✅ <b>Account Connected Successfully!</b>\n\n` +
            `📧 <b>Gmail:</b> <code>${escapeHtml(tokSession.pendingEmail)}</code>\n` +
            `👤 <b>Telegram:</b> ${tgDisplay}\n\n` +
            `Send me any <b>video, photo, PDF, APK, ZIP, or document</b> — you will earn USD rewards in your LinkWala wallet on every Qualified View!\n\n` +
            `• /myfiles — View saved files & stats\n` +
            `• /earnings — Wallet balance & views\n` +
            `• /rates — USD payout rates (UPI & PayPal)\n` +
            `• /withdraw <code>upi_or_paypal</code> — Request payout`
        );
        return res.status(200).json({ success: true, status: 'Confirmed 1-tap connect', email: tokSession.pendingEmail });
      }

      if (cancelMatch) {
        await connectDB();
        await TelegramConnectSession.deleteOne({ startToken: cancelMatch[1] }).catch(() => {});
        await editCbMessage(
          `❌ <b>Connection Cancelled</b>\n\nYour Telegram account was not linked to any Gmail account.`
        );
        return res.status(200).json({ status: 'Cancelled 1-tap connect' });
      }

      return res.status(200).json({ status: 'Ignored callback_query' });
    }

    const message = update?.message || update?.channel_post;

    if (!message) {
      return res.status(200).json({ status: 'Ignored: No message payload' });
    }

    // Deduplication check: chat_id + message_id
    const dedupeKey = `${message.chat.id}_${message.message_id}`;
    if (processedMessages.has(dedupeKey)) {
      return res.status(200).json({ status: 'Ignored: Already processed message' });
    }
    if (processedMessages.size > 5000) {
      processedMessages.clear();
    }
    processedMessages.add(dedupeKey);
    // Auto cleanup memory after 30 seconds
    setTimeout(() => processedMessages.delete(dedupeKey), 30000);

    const chatId = message.chat.id;
    const isPrivateChat = message.chat?.type === 'private';
    const senderId = message.from?.id ? String(message.from.id) : '';
    const text = message.text?.trim() || '';
    const publicOrigin = getPublicOrigin(req);

    // Handle Bot Commands (/start, /connect, /disconnect, /myfiles, /stats)
    if (isPrivateChat && text) {
      await connectDB();

      // 1-shot connect: "/connect user@gmail.com 123456" OR "user@gmail.com 123456"
      const pairMatch = text.match(/^(?:\/connect\s+)?([^\s@]+@[^\s@]+\.[^\s@]+)[\s,]+(\d{6})$/i);
      if (pairMatch) {
        const email = normalizeEmail(pairMatch[1]);
        const code = pairMatch[2];
        if (!email || !verifyConnectCode(email, code)) {
          await sendTelegramMessage(
            chatId,
            `❌ <b>Invalid or expired code.</b>\n\n` +
              `The verification code refreshes every 1 minute. Please check the latest code in:\n` +
              `<b>Open LinkWala App → Quick Actions → Telegram</b>`
          );
          return res.status(200).json({ status: 'Invalid connect code' });
        }

        await linkTelegramUserToEmail(email, message.from);
        await sendTelegramMessage(
          chatId,
          `✅ <b>Connected to LinkWala!</b>\n\n` +
            `📧 <b>Account:</b> <code>${escapeHtml(email)}</code>\n\n` +
            `Send me any <b>video, photo, PDF, APK, ZIP, or document</b> — I will save it to your cloud and generate a direct LinkWala share link!`
        );
        return res.status(200).json({ success: true, status: 'Connected via pair', email });
      }

      if (text.startsWith('/start') || text.startsWith('/connect')) {
        // 1-Tap deep link: "/start lw_xxxxxxxxxxxx"
        const tokenMatch = text.match(/^\/start\s+(lw_[a-zA-Z0-9_-]{6,64})$/);
        if (tokenMatch && senderId) {
          const startToken = tokenMatch[1];
          const tokSession = await TelegramConnectSession.findOne({
            startToken,
            expiresAt: { $gt: new Date() },
          }).lean();

          if (tokSession?.pendingEmail) {
            const tgDisplay = message.from?.username
              ? `@${escapeHtml(message.from.username)}`
              : escapeHtml(message.from?.first_name || senderId);

            await sendTelegramMessage(
              chatId,
              `🔗 <b>Confirm Account Connection</b>\n\n` +
                `Are you sure you want to connect:\n` +
                `📧 <b>Gmail:</b> <code>${escapeHtml(tokSession.pendingEmail)}</code>\n` +
                `👤 <b>Telegram:</b> ${tgDisplay}`,
              {
                reply_markup: {
                  inline_keyboard: [
                    [
                      { text: '✅ Yes, Connect', callback_data: `confirm_link:${startToken}` },
                      { text: '❌ No, Cancel', callback_data: `cancel_link:${startToken}` },
                    ],
                  ],
                },
              }
            );
            return res.status(200).json({ success: true, status: 'Prompted 1-tap confirmation', email: tokSession.pendingEmail });
          }

          await sendTelegramMessage(
            chatId,
            `⏳ <b>Connection link has expired.</b>\n\n` +
              `Open <b>LinkWala App → Quick Actions → Telegram</b> and tap <b>Open Telegram Bot</b> again, or send <code>your@gmail.com 123456</code>.`
          );
          return res.status(200).json({ status: 'Expired 1-tap token' });
        }

        const existingUser = senderId
          ? await User.findOne({ telegramUserId: senderId }).lean()
          : null;

        if (!REQUIRE_GMAIL_CONNECT && !text.startsWith('/connect')) {
          await sendTelegramMessage(
            chatId,
            `👋 <b>Welcome to LinkWala Uploader Bot!</b>\n\n` +
              `📤 Send me any <b>video, photo, PDF, APK, ZIP, or document</b> — ` +
              `I will save it and give you a direct <b>LinkWala Share Link</b>!\n\n` +
              `• /myfiles — View your saved files\n` +
              `• /earnings — Views & wallet balance` +
              (existingUser?.email ? `\n✅ <i>Linked Gmail: ${escapeHtml(existingUser.email)}</i>` : '')
          );
          return res.status(200).json({ status: 'Handled /start open mode' });
        }

        if (existingUser?.email && !text.startsWith('/connect')) {
          const tgNameDisplay = existingUser.telegramUsername
            ? `@${escapeHtml(existingUser.telegramUsername)}`
            : escapeHtml(message.from?.username ? `@${message.from.username}` : senderId);
          await sendTelegramMessage(
            chatId,
            `👋 <b>Welcome back to LinkWala Creator Bot!</b>\n\n` +
              `✅ <b>Connected Gmail:</b> <code>${escapeHtml(existingUser.email)}</code>\n` +
              `👤 <b>Connected Telegram:</b> ${tgNameDisplay}\n` +
              `💵 <b>Wallet Balance:</b> $${Number(existingUser.walletBalanceUsd || 0).toFixed(2)}\n\n` +
              `📤 Send me any video or file — I will save it to your account and generate a share link.\n\n` +
              `• /myfiles — Saved files, views & downloads\n` +
              `• /earnings — Wallet balance & USD stats\n` +
              `• /rates — USD payout rates (UPI & PayPal)\n` +
              `• /withdraw <code>upi_or_paypal</code> — Request payout\n` +
              `• /disconnect — Unlink Gmail account`
          );
          return res.status(200).json({ status: 'Handled /start connected' });
        }

        await sendTelegramMessage(
          chatId,
          `👋 <b>Welcome to LinkWala Creator Bot!</b>\n\n` +
            `To save files and earn USD rewards on every Qualified View, please connect your app Gmail first:\n\n` +
            `1️⃣ Open <b>LinkWala App → Quick Actions → Telegram</b>\n` +
            `2️⃣ Tap <b>Open Telegram Bot</b> (1-Tap Connect) or send your <b>Gmail + 6-digit code</b>:\n` +
            `<code>your@gmail.com 123456</code>`
        );
        return res.status(200).json({ status: 'Handled /start or /connect' });
      }

      if (text.startsWith('/disconnect')) {
        if (senderId) {
          await User.updateMany(
            { telegramUserId: senderId },
            {
              $set: {
                telegramUserId: null,
                telegramUsername: null,
                telegramFirstName: null,
                telegramConnectedAt: null,
              },
            }
          );
          await TelegramConnectSession.deleteOne({ telegramUserId: senderId }).catch(() => {});
        }
        await sendTelegramMessage(
          chatId,
          `🔌 <b>Disconnected!</b>\nYour Telegram is no longer linked to any Gmail account. Reconnect anytime from the LinkWala app.`
        );
        return res.status(200).json({ status: 'Handled /disconnect' });
      }

      if (text.startsWith('/myfiles')) {
        const linked = senderId ? await User.findOne({ telegramUserId: senderId }).lean() : null;
        if (REQUIRE_GMAIL_CONNECT && !linked?.email) {
          await sendTelegramMessage(
            chatId,
            `🔒 Please connect your Gmail first! Open <b>LinkWala App → Quick Actions → Telegram</b> to connect.`
          );
          return res.status(200).json({ status: 'Unlinked /myfiles' });
        }
        const myFilesFilter = linked?.email
          ? { ownerEmail: linked.email, status: 'active' }
          : { uploadedByTelegramId: senderId, status: 'active' };
        const recent = await File.find(myFilesFilter)
          .sort({ createdAt: -1 })
          .limit(5)
          .lean();
        const totalCount = await File.countDocuments(myFilesFilter);
        if (recent.length === 0) {
          await sendTelegramMessage(
            chatId,
            `📂 No files uploaded yet. Send me any video or file to get started!`
          );
          return res.status(200).json({ status: 'Empty /myfiles' });
        }
        const lines = recent
          .map((f, i) => {
            const dto = toPublicFileDto(f, publicOrigin);
            return (
              `${i + 1}. <b>${escapeHtml(f.fileName)}</b>\n` +
              `👁 ${dto.qualifiedViews} views • ⬇️ ${dto.downloadsCount} dl • 💵 $${Number(dto.earnedUsd || 0).toFixed(4)}\n` +
              `🔗 ${dto.shareUrl}`
            );
          })
          .join('\n\n');
        await sendTelegramMessage(
          chatId,
          `📂 <b>Your Cloud Files (${totalCount}):</b>\n\n${lines}`
        );
        return res.status(200).json({ status: 'Handled /myfiles' });
      }

      if (text.startsWith('/earnings') || text.startsWith('/balance') || text.startsWith('/stats')) {
        const linked = senderId ? await User.findOne({ telegramUserId: senderId }).lean() : null;
        if (!linked?.email) {
          await sendTelegramMessage(
            chatId,
            `🔒 To view earnings, please connect your Gmail first via <b>LinkWala App → Quick Actions → Telegram</b>.`
          );
          return res.status(200).json({ status: 'Unlinked /earnings' });
        }
        const cfg = getRewardConfig();
        const agg = await File.aggregate([
          { $match: { ownerEmail: linked.email, status: 'active' } },
          {
            $group: {
              _id: null,
              totalFiles: { $sum: 1 },
              views: { $sum: '$viewsCount' },
              qualified: { $sum: '$qualifiedViews' },
              downloads: { $sum: '$downloadsCount' },
            },
          },
        ]);
        const t = agg[0] || {};
        const bal = Number(linked.walletBalanceUsd || 0).toFixed(2);
        const earned = Number(linked.totalEarnedUsd || 0).toFixed(2);
        await sendTelegramMessage(
          chatId,
          `💵 <b>LinkWala Creator Dashboard (USD)</b>\n\n` +
            `✅ <b>Gmail Connected:</b> <code>${escapeHtml(linked.email)}</code>\n` +
            `👤 <b>Telegram Connected:</b> ${linked.telegramUsername ? `@${escapeHtml(linked.telegramUsername)}` : escapeHtml(senderId)}\n` +
            `📁 <b>Files:</b> ${t.totalFiles || 0}\n` +
            `👁 <b>Qualified Views (24h unique):</b> ${t.qualified || 0}\n` +
            `⬇️ <b>Downloads:</b> ${t.downloads || 0}\n` +
            `📈 <b>Views Rate:</b> $${cfg.cpmUsd.toFixed(2)} / 1,000 Views\n` +
            `📥 <b>Downloads Rate:</b> $${cfg.downloadCpmUsd.toFixed(2)} / 1,000 Downloads\n\n` +
            `💵 <b>Wallet Balance:</b> $${bal}\n` +
            `🏆 <b>Total Earned:</b> $${earned}\n\n` +
            `<i>Withdraw (UPI or PayPal):</i>\n<code>/withdraw your@upi</code> or <code>/withdraw you@paypal.com</code> (Min $${cfg.minWithdrawalUsd.toFixed(2)})`
        );
        return res.status(200).json({ status: 'Handled /earnings' });
      }

      if (text.startsWith('/rates')) {
        const cfg = getRewardConfig();
        const rateLines = (cfg.payoutRates || [])
          .map((r) => `• <b>${r.label}:</b> <code>${r.rate}</code> (${r.unit})`)
          .join('\n');
        await sendTelegramMessage(
          chatId,
          `📊 <b>LinkWala Creator Payout Rates (USD)</b>\n\n` +
            `${rateLines}\n\n` +
            `💳 <b>Supported Methods:</b> UPI (India) & PayPal (Global)\n` +
            `🛡 <b>Qualified View Rule:</b> ${cfg.minWatchSeconds}s+ play • 1 view / IP+Device / 24h • Self-views blocked`
        );
        return res.status(200).json({ status: 'Handled /rates' });
      }

      if (text.startsWith('/withdraw')) {
        const linked = senderId ? await User.findOne({ telegramUserId: senderId }).lean() : null;
        if (!linked?.email) {
          await sendTelegramMessage(chatId, `🔒 Please connect your Gmail account first.`);
          return res.status(200).json({ status: 'Unlinked /withdraw' });
        }
        const parts = text.split(/\s+/);
        const rawTarget = (parts[1] || '').trim();
        const isPaypalTarget = rawTarget.includes('@') && /\.[a-z]{2,}$/i.test(rawTarget);
        const payoutMethod = rawTarget
          ? (isPaypalTarget ? 'paypal' : 'upi')
          : (linked.payoutMethod || (linked.paypalEmail && !linked.upiId ? 'paypal' : 'upi'));
        const payoutTarget = rawTarget || (payoutMethod === 'paypal' ? (linked.paypalEmail || '') : (linked.upiId || ''));
        const amountArg = parts[2] ? Number(parts[2]) : Number(linked.walletBalanceUsd || 0);
        try {
          const resWithdraw = await createWithdrawalRequest({
            email: linked.email,
            telegramUserId: senderId,
            amountUsd: amountArg,
            payoutMethod,
            payoutTarget,
          });
          await sendTelegramMessage(
            chatId,
            `✅ <b>Withdrawal Request Submitted!</b>\n\n` +
              `💵 <b>Amount:</b> $${resWithdraw.payout.amountUsd.toFixed(2)} USD\n` +
              `💳 <b>Method:</b> ${resWithdraw.payout.payoutMethod === 'paypal' ? 'PayPal' : 'UPI'}\n` +
              `🏦 <b>Account:</b> <code>${escapeHtml(resWithdraw.payout.payoutTarget)}</code>\n` +
              `⏳ <b>Status:</b> Pending Admin Approval (24-72h)\n` +
              `💼 <b>Remaining Balance:</b> $${resWithdraw.walletBalanceUsd.toFixed(2)}`
          );
        } catch (wErr) {
          await sendTelegramMessage(
            chatId,
            `❌ <b>Withdrawal Error:</b> ${escapeHtml(wErr.message)}\n\n` +
              `UPI: <code>/withdraw name@ybl</code>\nPayPal: <code>/withdraw you@gmail.com</code>`
          );
        }
        return res.status(200).json({ status: 'Handled /withdraw' });
      }

      // 2-step flow Step 1: User sends Gmail only
      const emailOnly = normalizeEmail(text.replace(/^\/connect\s+/i, ''));
      if (emailOnly) {
        await TelegramConnectSession.findOneAndUpdate(
          { telegramUserId: senderId },
          {
            telegramUserId: senderId,
            pendingEmail: emailOnly,
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
          },
          { upsert: true, new: true }
        );
        await sendTelegramMessage(
          chatId,
          `📧 Gmail received: <b>${escapeHtml(emailOnly)}</b>\n\n` +
            `Now send the <b>6-digit code</b> shown in <b>Open LinkWala App → Quick Actions → Telegram</b> (refreshes every 1 minute):`
        );
        return res.status(200).json({ status: 'Pending code prompt' });
      }

      // 2-step flow Step 2: User sends 6-digit code after sending Gmail
      const codeOnlyMatch = text.match(/^\d{6}$/);
      if (codeOnlyMatch) {
        const session = await TelegramConnectSession.findOne({
          telegramUserId: senderId,
          expiresAt: { $gt: new Date() },
        }).lean();

        if (!session?.pendingEmail) {
          await sendTelegramMessage(
            chatId,
            `ℹ️ Please send your LinkWala <b>Gmail</b> first (or send both together: <code>your@gmail.com ${codeOnlyMatch[0]}</code>).`
          );
          return res.status(200).json({ status: 'Missing pending email' });
        }

        if (!verifyConnectCode(session.pendingEmail, codeOnlyMatch[0])) {
          await sendTelegramMessage(
            chatId,
            `❌ <b>Invalid or expired code.</b>\n` +
              `Codes change every 1 minute — check the latest code in the app and try again.`
          );
          return res.status(200).json({ status: 'Invalid 2-step code' });
        }

        await linkTelegramUserToEmail(session.pendingEmail, message.from);
        await sendTelegramMessage(
          chatId,
          `✅ <b>Successfully Connected!</b>\n\n` +
            `📧 <b>Gmail:</b> <code>${escapeHtml(session.pendingEmail)}</code>\n\n` +
            `You can now send me any file or video — I will save it and send you a LinkWala share link!`
        );
        return res.status(200).json({ success: true, status: 'Connected 2-step', email: session.pendingEmail });
      }

      if (!text.startsWith('/stats')) {
        await sendTelegramMessage(
          chatId,
          REQUIRE_GMAIL_CONNECT
            ? `ℹ️ To connect your account, open <b>LinkWala App → Quick Actions → Telegram</b> or send your Gmail and 6-digit code like:\n<code>your@gmail.com 123456</code>\n\nOnce connected, send any video or file here!`
            : `📤 Send me any <b>video, photo, PDF, APK, ZIP, or document</b> to get a share link!`
        );
        return res.status(200).json({ status: 'Private text hint sent' });
      }
    }

    if (text.startsWith('/stats')) {
      await connectDB();
      const count = await File.countDocuments({ status: 'active' });
      const legacyCount = await Video.countDocuments();
      await sendTelegramMessage(
        chatId,
        `📊 <b>LinkWala Database Stats:</b>\n\n` +
          `• Cloud Files: <b>${count}</b>\n` +
          `• Indexed Posts: <b>${legacyCount}</b>\n` +
          `• Status: <b>Online</b>`
      );
      return res.status(200).json({ status: 'Handled /stats' });
    }

    const videoObj = message.video || message.document;
    const photoArr = message.photo;

    // 0. MULTI-USER & ADMIN PRIVATE STORAGE UPLOAD HANDLER (Videos, images, PDFs, APKs, ZIPs, audio)
    const mediaMeta = extractTelegramMediaMeta(message);
    if (isPrivateChat && mediaMeta) {
      await connectDB();
      const connectedUser = senderId
        ? await User.findOne({ telegramUserId: senderId }).lean()
        : null;
      const isAdmin = isAuthorizedTelegramAdmin(senderId);

      if (REQUIRE_GMAIL_CONNECT && !connectedUser?.email && !isAdmin) {
        await sendTelegramMessage(
          chatId,
          `🔒 <b>Account Not Connected</b>\n\n` +
            `To upload files, please connect your LinkWala Gmail first:\n` +
            `1️⃣ Open <b>LinkWala App → Quick Actions → Telegram</b>\n` +
            `2️⃣ Tap <b>Open Telegram Bot</b> (1-Tap Connect), or send your Gmail and 1-minute code here (e.g. <code>your@gmail.com 123456</code>)`,
          { reply_to_message_id: message.message_id }
        );
        return res.status(200).json({ status: 'Unconnected upload rejected' });
      }

      try {
        const tgHandle = (
          connectedUser?.telegramUsername ||
          message.from?.username ||
          ''
        )
          .replace(/^@/, '')
          .trim();
        const ownerTag = tgHandle
          ? `Owner: @${tgHandle} (TG: ${senderId})`
          : `Owner TG: ${senderId}`;
        const captionText = `${mediaMeta.fileName}\n${ownerTag}`;
        const { telegramChannelId, telegramMessageId } = await copyFileToStorageChannel(
          chatId,
          message.message_id,
          captionText
        );

        // Optional dual-channel backup: if TELEGRAM_BACKUP_CHANNEL_ID is set, mirror to backup channel too
        let backupChannelId = null;
        let backupMessageId = null;
        const backupChan = (process.env.TELEGRAM_BACKUP_CHANNEL_ID || '').trim();
        if (backupChan && backupChan !== String(telegramChannelId)) {
          try {
            const bRes = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/copyMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: backupChan,
                from_chat_id: chatId,
                message_id: message.message_id,
                caption: captionText,
              }),
            });
            const bJson = await bRes.json();
            if (bJson?.ok && bJson?.result?.message_id) {
              backupChannelId = backupChan;
              backupMessageId = bJson.result.message_id;
            }
          } catch (bErr) {
            console.warn('Backup channel copy failed (non-fatal):', bErr?.message || bErr);
          }
        }

        const { file, isDuplicate } = await indexTelegramFileRecord({
          fileName: mediaMeta.fileName,
          fileSize: mediaMeta.fileSize,
          mimeType: mediaMeta.mimeType,
          fileType: mediaMeta.fileType,
          telegramChannelId,
          telegramMessageId,
          backupChannelId,
          backupMessageId,
          telegramFileId: mediaMeta.telegramFileId,
          telegramFileUniqueId: mediaMeta.telegramFileUniqueId,
          thumbnail: null,
          duration: mediaMeta.duration,
          uploadedByAdminId: !connectedUser?.email && isAdmin ? senderId : null,
          ownerEmail: connectedUser?.email || null,
          uploadedByTelegramId: senderId,
          ownerTelegramUsername: tgHandle || null,
        });

        const publicDto = toPublicFileDto(file, publicOrigin);
        const shareUrl = publicDto.shareUrl;
        const sizeMb =
          file.fileSize > 0
            ? file.fileSize >= 1024 * 1024
              ? `${(file.fileSize / (1024 * 1024)).toFixed(2)} MB`
              : `${(file.fileSize / 1024).toFixed(0)} KB`
            : '0 B';

        await sendTelegramMessage(
          chatId,
          `${isDuplicate ? 'ℹ️ <b>Already in Your Cloud</b>' : '✅ <b>Saved to Your LinkWala Cloud!</b>'}\n\n` +
            (connectedUser?.email ? `📧 <b>Account:</b> ${escapeHtml(connectedUser.email)}\n` : '') +
            `📄 <b>File:</b> ${escapeHtml(file.fileName)}\n` +
            `📦 <b>Size:</b> ${sizeMb}\n` +
            `🏷️ <b>Type:</b> ${escapeHtml(file.fileType.toUpperCase())}\n\n` +
            `🔗 <b>Share Link:</b>\n<code>${escapeHtml(shareUrl)}</code>`,
          {
            reply_to_message_id: message.message_id,
            reply_markup: {
              inline_keyboard: [[{ text: '▶ Open in LinkWala App', url: shareUrl }]],
            },
          }
        );
        return res.status(200).json({
          success: true,
          fileId: file.fileId,
          shareUrl,
          isDuplicate,
        });
      } catch (adminUploadErr) {
        await sendTelegramMessage(
          chatId,
          `❌ <b>Processing Failed:</b> ${adminUploadErr.message}`,
          { reply_to_message_id: message.message_id }
        );
        return res.status(500).json({ success: false, error: adminUploadErr.message });
      }
    }

    // 1. DUMP CHANNEL POST HANDLER: Photo posted with Telegram Post Link in caption
    if (photoArr && photoArr.length > 0) {
      const bestPhoto = photoArr[photoArr.length - 1];
      const caption = message.caption || '';

      // Instant Cloudflare CDN Image URL
      const imageCdnUrl = await getPhotoCdnUrl(bestPhoto.file_id);

      // Extract Telegram Post Link from caption
      const tgLinkMatch = caption.match(/(https?:\/\/t\.me\/[^\s]+)/i);

      if (tgLinkMatch) {
        await connectDB();
        const { title, tags, isPremium } = parseCaption(caption);
        const targetLink = tgLinkMatch[1];

        let videoFilePath = '';
        let videoFileId = bestPhoto.file_id;
        let duration = 0;
        let fileSize = 0;

        // Try to fetch original video file from the dump channel post
        const parsedLink = parseTelegramPostLink(targetLink);
        if (parsedLink) {
          try {
            // Forward message to inspect original video
            const fwdRes = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/forwardMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: chatId,
                from_chat_id: parsedLink.chatId,
                message_id: parsedLink.messageId,
              }),
            });
            const fwdData = await fwdRes.json();
            if (fwdData.ok && fwdData.result) {
              const fwdVideo = fwdData.result.video || fwdData.result.document;
              if (fwdVideo) {
                videoFileId = fwdVideo.file_id;
                fileSize = fwdVideo.file_size || 0;
                duration = fwdVideo.duration || 0;
                videoFilePath = await getTelegramFilePath(fwdVideo.file_id);

                // Delete the temporary forwarded message to keep channel clean
                await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteMessage`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    chat_id: chatId,
                    message_id: fwdData.result.message_id,
                  }),
                }).catch(() => {});
              }
            }
          } catch (e) {
            console.error('Error fetching video from dump post link:', e.message);
          }
        }

        // Cloudflare stream link
        const streamUrl = videoFilePath
          ? `${CLOUDFLARE_STREAM_URL}/stream?path=${encodeURIComponent(videoFilePath)}`
          : targetLink;

        // Save into MongoDB Atlas (Match either by videoFileId or targetLink to prevent duplicates)
        const video = await Video.findOneAndUpdate(
          { $or: [{ telegramFileId: videoFileId }, { caption: targetLink }] },
          {
            title: title || `Video_${Date.now()}`,
            caption,
            telegramFileId: videoFileId,
            telegramFilePath: videoFilePath || targetLink,
            thumbnailUrl: imageCdnUrl,
            tags,
            duration,
            fileSize,
            isPremium,
          },
          { upsert: true, new: true }
        );

        await sendTelegramMessage(
          chatId,
          `✅ <b>Video Post Synced to LinkWala App!</b> 🎉\n\n` +
            `🎬 <b>Title:</b> ${video.title}\n` +
            `🏷️ <b>Tags:</b> ${tags.map((t) => '#' + t).join(' ')}\n` +
            `🖼️ <b>Thumbnail CDN:</b>\n<code>${imageCdnUrl}</code>\n\n` +
            (videoFilePath
              ? `⚡ <b>Cloudflare Stream Link:</b>\n<code>${streamUrl}</code>`
              : `🔗 <b>Dump Post Link:</b>\n<code>${targetLink}</code>`),
          { reply_to_message_id: message.message_id }
        );
        return res.status(200).json({ success: true, message: 'Dump post indexed with video', id: video._id });
      }

      // If only photo sent
      await sendTelegramMessage(
        chatId,
        `🖼️ <b>Cloudflare Image CDN Link:</b>\n\n<code>${imageCdnUrl}</code>`,
        { reply_to_message_id: message.message_id }
      );
      return res.status(200).json({ status: 'Photo CDN generated', url: imageCdnUrl });
    }

    // 2. DIRECT VIDEO FORWARD / UPLOAD HANDLER
    if (videoObj) {
      await connectDB();

      const fileId = videoObj.file_id;
      const fileSize = videoObj.file_size || 0;
      const duration = videoObj.duration || 0;
      const caption = message.caption || '';

      const { title, tags, isPremium } = parseCaption(caption);
      const filePath = await getTelegramFilePath(fileId);

      const streamUrl = `${CLOUDFLARE_STREAM_URL}/stream?path=${encodeURIComponent(filePath)}`;

      let thumbCdn = '';
      if (videoObj.thumbnail?.file_id) {
        thumbCdn = await getPhotoCdnUrl(videoObj.thumbnail.file_id);
      }

      const video = await Video.findOneAndUpdate(
        { telegramFileId: fileId },
        {
          title,
          caption,
          telegramFileId: fileId,
          telegramFilePath: filePath,
          fileSize,
          duration,
          thumbnailUrl: thumbCdn,
          tags,
          isPremium,
        },
        { upsert: true, new: true }
      );

      await sendTelegramMessage(
        chatId,
        `✅ <b>Video Saved Successfully!</b> 🎉\n\n` +
          `🎬 <b>Title:</b> ${video.title}\n` +
          `🏷️ <b>Tags:</b> ${tags.map((t) => '#' + t).join(' ')}\n` +
          `📦 <b>Size:</b> ${(fileSize / (1024 * 1024)).toFixed(1)} MB\n` +
          (thumbCdn ? `🖼️ <b>Thumbnail:</b>\n<code>${thumbCdn}</code>\n\n` : '\n') +
          `⚡ <b>Cloudflare Stream Link:</b>\n<code>${streamUrl}</code>`,
        { reply_to_message_id: message.message_id }
      );

      return res.status(200).json({ success: true, id: video._id });
    }

    return res.status(200).json({ status: 'No action' });
  } catch (error) {
    console.error('❌ Error handling telegram webhook:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
}
