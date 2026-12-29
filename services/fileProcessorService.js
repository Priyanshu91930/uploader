import crypto from 'node:crypto';
import File from '../models/File.js';
import { fetchTelegramFileStream } from './telegramStorageService.js';
import { getR2Config, uploadObjectToR2 } from './cloudflareR2Service.js';

export function generateUniqueFileId() {
  return crypto.randomBytes(6).toString('hex');
}

/**
 * Persist uploaded/received Telegram file metadata in MongoDB with duplicate detection
 */
export async function indexTelegramFileRecord({
  fileName,
  fileSize,
  mimeType,
  fileType,
  telegramChannelId,
  telegramMessageId,
  backupChannelId = null,
  backupMessageId = null,
  telegramFileId,
  telegramFileUniqueId,
  thumbnail = null,
  duration = null,
  uploadedByAdminId = null,
  ownerEmail = null,
  uploadedByTelegramId = null,
  ownerTelegramUsername = null,
}) {
  const cleanOwnerEmail = ownerEmail ? String(ownerEmail).trim().toLowerCase() : null;
  const cleanTgUsername = ownerTelegramUsername
    ? String(ownerTelegramUsername).replace(/^@/, '').trim()
    : null;

  // Duplicate check scoped per-user (ownerEmail or guest telegram ID)
  const idMatch = telegramFileUniqueId
    ? { $or: [{ telegramFileUniqueId }, { telegramFileId }] }
    : { telegramFileId };
  const dupQuery = {
    ...idMatch,
    ownerEmail: cleanOwnerEmail,
    ...(!cleanOwnerEmail && uploadedByTelegramId
      ? { uploadedByTelegramId: String(uploadedByTelegramId) }
      : {}),
    status: { $ne: 'deleted' },
  };

  const existing = await File.findOne(dupQuery);
  if (existing) {
    return {
      file: existing,
      isDuplicate: true,
    };
  }

  const fileId = generateUniqueFileId();
  const doc = await File.create({
    fileId,
    fileName,
    fileSize: Number(fileSize) || 0,
    mimeType: mimeType || 'application/octet-stream',
    fileType: fileType || 'other',
    telegramChannelId: String(telegramChannelId),
    telegramMessageId: Number(telegramMessageId),
    backupChannelId: backupChannelId ? String(backupChannelId) : null,
    backupMessageId: backupMessageId ? Number(backupMessageId) : null,
    telegramFileId,
    telegramFileUniqueId: telegramFileUniqueId || '',
    thumbnail,
    duration,
    status: 'active',
    uploadedByAdminId: uploadedByAdminId ? String(uploadedByAdminId) : null,
    ownerEmail: cleanOwnerEmail,
    uploadedByTelegramId: uploadedByTelegramId ? String(uploadedByTelegramId) : null,
    ownerTelegramUsername: cleanTgUsername,
  });

  // Optional auto-mirror ONLY if explicitly enabled via AUTO_MIRROR_R2=true
  if (process.env.AUTO_MIRROR_R2 === 'true' && getR2Config().configured) {
    try {
      await mirrorFileDocToR2(doc);
    } catch (err) {
      console.warn('[FileProcessor] Optional R2 auto-mirror failed:', err.message);
    }
  }

  return {
    file: doc,
    isDuplicate: false,
  };
}

/**
 * Mirror an existing MongoDB File document from Telegram storage into Cloudflare R2
 */
export async function mirrorFileDocToR2(fileDoc) {
  if (!fileDoc) throw new Error('File document not found.');
  const cfg = getR2Config();
  if (!cfg.configured) {
    throw new Error('Cloudflare R2 credentials are not configured.');
  }

  const tgRes = await fetchTelegramFileStream(fileDoc.telegramFileId);
  if (!tgRes.ok || !tgRes.body) {
    throw new Error(`Failed to retrieve file from Telegram (${tgRes.status}).`);
  }

  const safeName = (fileDoc.fileName || 'file').replace(/[^\w.\-]/g, '_');
  const objectKey = `files/${fileDoc.fileId}/${safeName}`;
  const { r2Key, r2Url } = await uploadObjectToR2(objectKey, tgRes.body, fileDoc.mimeType);

  fileDoc.r2Mirrored = true;
  fileDoc.r2Key = r2Key;
  fileDoc.r2Url = r2Url;
  fileDoc.status = 'active';
  fileDoc.errorMessage = null;
  await fileDoc.save();

  return fileDoc;
}
