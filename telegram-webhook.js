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
} from './lib/security.js';
import {
  copyFileToStorageChannel,
  extractTelegramMediaMeta,
} from './services/telegramStorageService.js';
import { indexTelegramFileRecord } from './services/fileProcessorService.js';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CLOUDFLARE_STREAM_URL = process.env.CLOUDFLARE_STREAM_URL || 'https://linkwala.solankipriyanshu94.workers.dev';
// Toggle true (or set REQUIRE_GMAIL_CONNECT=true in env) to re-enable mandatory Gmail + 1-min OTP check
const REQUIRE_GMAIL_CONNECT = process.env.REQUIRE_GMAIL_CONNECT === 'true';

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

  try {
    const update = req.body;

    // Ignore edited posts or duplicate callbacks
    if (update.edited_message || update.edited_channel_post) {
      return res.status(200).json({ status: 'Ignored: Edited message' });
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
              `Code har 1 minute me change hota hai. Please check the latest code in:\n` +
              `<b>LinkWala App → Settings → Connect to Telegram</b>`
          );
          return res.status(200).json({ status: 'Invalid connect code' });
        }

        await linkTelegramUserToEmail(email, message.from);
        await sendTelegramMessage(
          chatId,
          `✅ <b>Connected to LinkWala!</b>\n\n` +
            `📧 <b>Account:</b> <code>${email}</code>\n\n` +
            `Ab aap mujhe koi bhi <b>video, photo, PDF, APK, ZIP ya document</b> bhejein — ` +
            `main use aapke cloud me save karke aapko direct LinkWala share link dunga!`
        );
        return res.status(200).json({ success: true, status: 'Connected via pair', email });
      }

      if (text.startsWith('/start') || text.startsWith('/connect')) {
        const existingUser = senderId
          ? await User.findOne({ telegramUserId: senderId }).lean()
          : null;

        if (!REQUIRE_GMAIL_CONNECT && !text.startsWith('/connect')) {
          await sendTelegramMessage(
            chatId,
            `👋 <b>Welcome to LinkWala Uploader Bot!</b>\n\n` +
              `📤 Mujhe koi bhi <b>video, photo, PDF, APK, ZIP ya document</b> bhejein — ` +
              `main use save karke aapko direct <b>LinkWala Share Link</b> de dunga!\n\n` +
              `• /myfiles — Aapki saved files dekhne ke liye` +
              (existingUser?.email ? `\n✅ <i>Linked Gmail: ${existingUser.email}</i>` : '')
          );
          return res.status(200).json({ status: 'Handled /start open mode' });
        }

        if (existingUser?.email && !text.startsWith('/connect')) {
          await sendTelegramMessage(
            chatId,
            `👋 <b>Welcome back to LinkWala Uploader Bot!</b>\n\n` +
              `✅ <b>Connected Gmail:</b> <code>${existingUser.email}</code>\n\n` +
              `📤 Koi bhi video ya file bhejein, main use save karke aapko LinkWala share link de dunga.\n\n` +
              `• /myfiles — Aapki saved files dekhne ke liye\n` +
              `• /disconnect — Gmail unlink karne ke liye`
          );
          return res.status(200).json({ status: 'Handled /start connected' });
        }

        await sendTelegramMessage(
          chatId,
          `👋 <b>Welcome to LinkWala Bot!</b>\n\n` +
            `Apni files save karne aur share link paane ke liye pehle apna app Gmail connect karein:\n\n` +
            `1️⃣ <b>LinkWala App → Settings → Connect to Telegram</b> open karein\n` +
            `2️⃣ Apna <b>Gmail</b> aur screen par dikhne wala <b>6-digit code</b> (jo har 1 min me change hota hai) yahan bhejein:\n\n` +
            `<b>Format:</b> <code>your@gmail.com 123456</code>\n` +
            `<i>(Ya pehle sirf apna Gmail bhejein, phir main code puchunga!)</i>`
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
          `🔌 <b>Disconnected!</b>\nAapka Telegram ab kisi Gmail se linked nahi hai. Dobara connect karne ke liye apna Gmail + 1-min code bhejein.`
        );
        return res.status(200).json({ status: 'Handled /disconnect' });
      }

      if (text.startsWith('/myfiles')) {
        const linked = senderId ? await User.findOne({ telegramUserId: senderId }).lean() : null;
        if (REQUIRE_GMAIL_CONNECT && !linked?.email) {
          await sendTelegramMessage(
            chatId,
            `🔒 Pehle apna Gmail connect karein! <b>LinkWala App → Settings → Connect to Telegram</b> se Gmail + 1-min code bhejein.`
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
            `📂 Abhi koi file upload nahi hui hai. Mujhe koi bhi video ya file bhejein!`
          );
          return res.status(200).json({ status: 'Empty /myfiles' });
        }
        const lines = recent
          .map((f, i) => `${i + 1}. <b>${f.fileName}</b>\n🔗 ${toPublicFileDto(f, publicOrigin).shareUrl}`)
          .join('\n\n');
        await sendTelegramMessage(
          chatId,
          `📂 <b>Your Cloud Files (${totalCount}):</b>\n\n${lines}`
        );
        return res.status(200).json({ status: 'Handled /myfiles' });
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
          `📧 Gmail mila: <b>${emailOnly}</b>\n\n` +
            `Ab <b>LinkWala App → Settings → Connect to Telegram</b> me dikh raha <b>6-digit code</b> bhejein (har 1 min me change hota hai):`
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
            `ℹ️ Pehle apna app wala <b>Gmail</b> bhejein (ya ek saath likhein: <code>your@gmail.com ${codeOnlyMatch[0]}</code>).`
          );
          return res.status(200).json({ status: 'Missing pending email' });
        }

        if (!verifyConnectCode(session.pendingEmail, codeOnlyMatch[0])) {
          await sendTelegramMessage(
            chatId,
            `❌ <b>Code galat ya expire ho gaya hai.</b>\n` +
              `Code har 1 min me badalta hai — App me naya code dekh kar dobara bhejein.`
          );
          return res.status(200).json({ status: 'Invalid 2-step code' });
        }

        await linkTelegramUserToEmail(session.pendingEmail, message.from);
        await sendTelegramMessage(
          chatId,
          `✅ <b>Successfully Connected!</b>\n\n` +
            `📧 <b>Gmail:</b> <code>${session.pendingEmail}</code>\n\n` +
            `Ab aap mujhe koi bhi file ya video bhej sakte hain — main use save karke aapko LinkWala share link dunga!`
        );
        return res.status(200).json({ success: true, status: 'Connected 2-step', email: session.pendingEmail });
      }

      if (!text.startsWith('/stats')) {
        await sendTelegramMessage(
          chatId,
          REQUIRE_GMAIL_CONNECT
            ? `ℹ️ Connect karne ke liye <b>LinkWala App → Settings → Connect to Telegram</b> se Gmail aur 6-digit code aise bhejein:\n<code>your@gmail.com 123456</code>\n\nYa connected hone ke baad seedha file/video bhejein!`
            : `📤 Share link paane ke liye mujhe seedha koi bhi <b>video, photo, PDF, APK, ZIP ya document</b> bhejein!`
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
            `File upload karne ke liye pehle apna app Gmail connect karein:\n` +
            `1️⃣ Open <b>LinkWala App → Settings → Connect to Telegram</b>\n` +
            `2️⃣ Apna Gmail aur 1-minute code yahan bhejein (e.g. <code>your@gmail.com 123456</code>)`,
          { reply_to_message_id: message.message_id }
        );
        return res.status(200).json({ status: 'Unconnected upload rejected' });
      }

      try {
        const { telegramChannelId, telegramMessageId } = await copyFileToStorageChannel(
          chatId,
          message.message_id
        );

        const { file, isDuplicate } = await indexTelegramFileRecord({
          fileName: mediaMeta.fileName,
          fileSize: mediaMeta.fileSize,
          mimeType: mediaMeta.mimeType,
          fileType: mediaMeta.fileType,
          telegramChannelId,
          telegramMessageId,
          telegramFileId: mediaMeta.telegramFileId,
          telegramFileUniqueId: mediaMeta.telegramFileUniqueId,
          thumbnail: null,
          duration: mediaMeta.duration,
          uploadedByAdminId: !connectedUser?.email && isAdmin ? senderId : null,
          ownerEmail: connectedUser?.email || null,
          uploadedByTelegramId: senderId,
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
            (connectedUser?.email ? `📧 <b>Account:</b> ${connectedUser.email}\n` : '') +
            `📄 <b>File:</b> ${file.fileName}\n` +
            `📦 <b>Size:</b> ${sizeMb}\n` +
            `🏷️ <b>Type:</b> ${file.fileType.toUpperCase()}\n\n` +
            `🔗 <b>Share Link:</b>\n<code>${shareUrl}</code>`,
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
