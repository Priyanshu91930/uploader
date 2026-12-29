/**
 * Telegram Cloud Storage Service
 * Supports standard Telegram Bot API and self-hosted Bot API / MTProto gateway
 * via TELEGRAM_BOT_API_SERVER for large files (>20MB up to 2GB).
 */

export function getBotApiBase() {
  const custom = process.env.TELEGRAM_BOT_API_SERVER;
  if (custom && custom.trim().startsWith('http')) {
    return custom.trim().replace(/\/+$/, '');
  }
  return 'https://api.telegram.org';
}

export function getTelegramCredentials() {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const channelId = process.env.TELEGRAM_CHANNEL_ID;
  if (!botToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  if (!channelId) throw new Error('TELEGRAM_CHANNEL_ID is not configured.');
  return { botToken, channelId };
}

export function classifyFileType(fileName = '', mimeType = '') {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const mime = (mimeType || '').toLowerCase();

  if (
    ['mp4', 'mkv', 'mov', 'avi', 'webm', '3gp', 'flv', 'm4v', 'ts'].includes(ext) ||
    mime.startsWith('video/')
  ) {
    return 'video';
  }
  if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic'].includes(ext) || mime.startsWith('image/')) {
    return 'image';
  }
  if (ext === 'apk' || mime.includes('android.package-archive')) {
    return 'apk';
  }
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext) || mime.includes('zip') || mime.includes('rar')) {
    return 'zip';
  }
  if (['mp3', 'wav', 'aac', 'm4a', 'flac', 'ogg'].includes(ext) || mime.startsWith('audio/')) {
    return 'audio';
  }
  if (
    ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv'].includes(ext) ||
    mime.includes('pdf') ||
    mime.includes('document') ||
    mime.includes('text/')
  ) {
    return 'document';
  }
  return 'other';
}

/**
 * Extract structured metadata from a Telegram message payload
 */
export function extractTelegramMediaMeta(message) {
  if (!message) return null;

  if (message.video) {
    const v = message.video;
    const fileName = v.file_name || `video_${Date.now()}.mp4`;
    const mimeType = v.mime_type || 'video/mp4';
    return {
      telegramFileId: v.file_id,
      telegramFileUniqueId: v.file_unique_id || '',
      fileName,
      fileSize: v.file_size || 0,
      mimeType,
      fileType: classifyFileType(fileName, mimeType),
      duration: v.duration || null,
      thumbnailFileId: v.thumbnail?.file_id || v.thumb?.file_id || null,
    };
  }

  if (message.document) {
    const d = message.document;
    const fileName = d.file_name || `file_${Date.now()}`;
    const mimeType = d.mime_type || 'application/octet-stream';
    return {
      telegramFileId: d.file_id,
      telegramFileUniqueId: d.file_unique_id || '',
      fileName,
      fileSize: d.file_size || 0,
      mimeType,
      fileType: classifyFileType(fileName, mimeType),
      duration: null,
      thumbnailFileId: d.thumbnail?.file_id || d.thumb?.file_id || null,
    };
  }

  if (message.audio) {
    const a = message.audio;
    const fileName = a.file_name || `${a.title || 'audio'}_${Date.now()}.mp3`;
    const mimeType = a.mime_type || 'audio/mpeg';
    return {
      telegramFileId: a.file_id,
      telegramFileUniqueId: a.file_unique_id || '',
      fileName,
      fileSize: a.file_size || 0,
      mimeType,
      fileType: 'audio',
      duration: a.duration || null,
      thumbnailFileId: a.thumbnail?.file_id || null,
    };
  }

  if (message.animation) {
    const anim = message.animation;
    const fileName = anim.file_name || `animation_${Date.now()}.mp4`;
    const mimeType = anim.mime_type || 'video/mp4';
    return {
      telegramFileId: anim.file_id,
      telegramFileUniqueId: anim.file_unique_id || '',
      fileName,
      fileSize: anim.file_size || 0,
      mimeType,
      fileType: 'video',
      duration: anim.duration || null,
      thumbnailFileId: anim.thumbnail?.file_id || null,
    };
  }

  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const best = message.photo[message.photo.length - 1];
    return {
      telegramFileId: best.file_id,
      telegramFileUniqueId: best.file_unique_id || '',
      fileName: `image_${Date.now()}.jpg`,
      fileSize: best.file_size || 0,
      mimeType: 'image/jpeg',
      fileType: 'image',
      duration: null,
      thumbnailFileId: best.file_id,
    };
  }

  return null;
}

/**
 * Copy a received message cleanly (without forward header) into the private storage channel
 */
export async function copyFileToStorageChannel(fromChatId, messageId, caption = '') {
  const { botToken, channelId } = getTelegramCredentials();
  const base = getBotApiBase();

  const payload = {
    chat_id: channelId,
    from_chat_id: fromChatId,
    message_id: messageId,
  };
  if (caption) {
    payload.caption = String(caption).slice(0, 1000);
  }

  const res = await fetch(`${base}/bot${botToken}/copyMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = await res.json();
  if (!data.ok || !data.result?.message_id) {
    throw new Error(data.description || 'Failed to copy file to private storage channel.');
  }

  return {
    telegramChannelId: String(channelId),
    telegramMessageId: data.result.message_id,
  };
}

/**
 * Upload raw file buffer from backend API directly into private Telegram storage channel
 */
export async function uploadBufferToStorageChannel(buffer, { fileName, mimeType, fileType, caption = '' }) {
  const { botToken, channelId } = getTelegramCredentials();
  const base = getBotApiBase();

  const method =
    fileType === 'video' ? 'sendVideo' : fileType === 'image' ? 'sendPhoto' : 'sendDocument';
  const field =
    fileType === 'video' ? 'video' : fileType === 'image' ? 'photo' : 'document';

  const form = new FormData();
  form.append('chat_id', String(channelId));
  if (caption) form.append('caption', caption);
  if (method === 'sendVideo') form.append('supports_streaming', 'true');

  const blob = new Blob([buffer], { type: mimeType || 'application/octet-stream' });
  form.append(field, blob, fileName || `upload_${Date.now()}`);

  const res = await fetch(`${base}/bot${botToken}/${method}`, {
    method: 'POST',
    body: form,
  });

  const data = await res.json();
  if (!data.ok || !data.result) {
    throw new Error(data.description || 'Telegram Bot API upload failed.');
  }

  const meta = extractTelegramMediaMeta(data.result);
  return {
    ...meta,
    telegramChannelId: String(channelId),
    telegramMessageId: data.result.message_id,
  };
}

/**
 * Resolve a fresh temporary download URL on-demand via getFile.
 * Never store this URL permanently in MongoDB or expose it to clients.
 */
export async function resolveFreshTelegramDownloadUrl(telegramFileId) {
  const { botToken } = getTelegramCredentials();
  const base = getBotApiBase();

  const res = await fetch(
    `${base}/bot${botToken}/getFile?file_id=${encodeURIComponent(telegramFileId)}`
  );
  const data = await res.json();

  if (!data.ok || !data.result?.file_path) {
    const desc = data.description || 'Unable to resolve Telegram file path.';
    if (desc.toLowerCase().includes('file is too big')) {
      throw new Error(
        'File exceeds standard 20MB Telegram Bot API limit. Configure TELEGRAM_BOT_API_SERVER (self-hosted Bot API / MTProto) or Cloudflare R2 mirroring.'
      );
    }
    throw new Error(desc);
  }

  const filePath = data.result.file_path;
  // Self-hosted Bot API servers sometimes return absolute local paths
  const downloadUrl = filePath.startsWith('http')
    ? filePath
    : `${base}/file/bot${botToken}/${filePath}`;

  return {
    filePath,
    downloadUrl,
    fileSize: data.result.file_size || null,
  };
}

/**
 * Stream file bytes directly from Telegram with Range support (no full-file RAM buffering)
 */
export async function fetchTelegramFileStream(telegramFileId, rangeHeader = null) {
  const { downloadUrl } = await resolveFreshTelegramDownloadUrl(telegramFileId);
  const headers = {};
  if (rangeHeader) {
    headers.Range = rangeHeader;
  }
  return fetch(downloadUrl, { headers });
}

/**
 * Delete a message from the private Telegram channel
 */
export async function deleteTelegramChannelMessage(channelId, messageId) {
  const { botToken } = getTelegramCredentials();
  const base = getBotApiBase();
  try {
    const res = await fetch(`${base}/bot${botToken}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: channelId, message_id: messageId }),
    });
    const data = await res.json();
    return Boolean(data.ok);
  } catch (e) {
    return false;
  }
}

export async function sendTelegramReply(chatId, text, replyToMessageId = null) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !chatId) return;
  const base = getBotApiBase();
  try {
    await fetch(`${base}/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      }),
    });
  } catch (e) {}
}

export async function getTelegramStorageHealth() {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const channelId = process.env.TELEGRAM_CHANNEL_ID;
  const base = getBotApiBase();

  if (!botToken || !channelId) {
    return { ok: false, error: 'Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHANNEL_ID' };
  }

  try {
    const [meRes, chatRes] = await Promise.all([
      fetch(`${base}/bot${botToken}/getMe`),
      fetch(`${base}/bot${botToken}/getChat?chat_id=${encodeURIComponent(channelId)}`),
    ]);
    const me = await meRes.json();
    const chat = await chatRes.json();

    return {
      ok: Boolean(me.ok && chat.ok),
      botUsername: me.result?.username || null,
      channelAccessible: Boolean(chat.ok),
      usingCustomBotApiServer: Boolean(process.env.TELEGRAM_BOT_API_SERVER),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
