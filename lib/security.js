import crypto from 'node:crypto';

const rateBuckets = new Map();

export function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Key, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Content-Disposition');
}

export function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

/**
 * Sliding-window in-memory rate limiter
 */
export function checkRateLimit(req, { keyPrefix = 'global', limit = 120, windowMs = 60000 } = {}) {
  const ip = getClientIp(req);
  const key = `${keyPrefix}:${ip}`;
  const now = Date.now();

  let timestamps = rateBuckets.get(key) || [];
  timestamps = timestamps.filter((t) => now - t < windowMs);

  if (timestamps.length >= limit) {
    rateBuckets.set(key, timestamps);
    return { allowed: false, remaining: 0 };
  }

  timestamps.push(now);
  rateBuckets.set(key, timestamps);

  // Prevent unbounded memory growth
  if (rateBuckets.size > 5000) {
    const firstKey = rateBuckets.keys().next().value;
    rateBuckets.delete(firstKey);
  }

  return { allowed: true, remaining: limit - timestamps.length };
}

/**
 * Validate admin API key for administrative & direct upload endpoints
 */
export function verifyAdminAuth(req) {
  const configuredKey = process.env.ADMIN_API_KEY;
  if (!configuredKey) {
    return { authorized: false, status: 500, error: 'ADMIN_API_KEY is not configured on server.' };
  }

  const headerKey =
    req.headers['x-admin-key'] ||
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7).trim()
      : '');

  if (!headerKey || headerKey !== configuredKey) {
    return { authorized: false, status: 401, error: 'Unauthorized: Invalid or missing admin credentials.' };
  }

  return { authorized: true };
}

/**
 * Check if a Telegram user ID is an authorized uploader/admin
 */
export function isAuthorizedTelegramAdmin(telegramUserId) {
  const raw = process.env.TELEGRAM_ADMIN_IDS || '';
  const allowed = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (allowed.length === 0) return false;
  return allowed.includes(String(telegramUserId));
}

/**
 * Sign & verify temporary watch/download URLs when URL_SIGNING_SECRET is configured
 */
export function signFileDeliveryPath(fileId, mode = 'watch', expiresInSeconds = 14400) {
  const secret = process.env.URL_SIGNING_SECRET;
  if (!secret) return '';

  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const payload = `${fileId}:${mode}:${exp}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `exp=${exp}&sig=${sig}`;
}

export function verifySignedDeliveryQuery(fileId, mode, query = {}) {
  const secret = process.env.URL_SIGNING_SECRET;
  if (!secret) return { valid: true };

  const { exp, sig } = query;
  if (!exp || !sig) {
    return { valid: false, error: 'Missing URL signature.' };
  }

  const expNum = parseInt(exp, 10);
  if (!Number.isFinite(expNum) || expNum < Math.floor(Date.now() / 1000)) {
    return { valid: false, error: 'Signed URL has expired.' };
  }

  const payload = `${fileId}:${mode}:${expNum}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const sigBuf = Buffer.from(String(sig), 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');

  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, error: 'Invalid URL signature.' };
  }

  return { valid: true };
}

/**
 * Normalize & validate an email address
 */
export function normalizeEmail(raw = '') {
  const clean = String(raw || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return '';
  return clean;
}

/**
 * Generate a 6-digit code bound to email & current 1-minute time bucket
 */
export function generateConnectCode(email, windowOffset = 0, nowMs = Date.now()) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) throw new Error('Valid email is required.');
  const secret =
    process.env.CONNECT_CODE_SECRET ||
    process.env.TELEGRAM_BOT_TOKEN ||
    'linkwala-connect-secret';
  const bucket = Math.floor(nowMs / 60000) + windowOffset;
  const hmac = crypto.createHmac('sha256', secret).update(`${cleanEmail}:${bucket}`).digest();
  const num = hmac.readUInt32BE(0) % 1000000;
  const secInMinute = Math.floor(nowMs / 1000) % 60;
  return {
    code: String(num).padStart(6, '0'),
    expiresInSeconds: 60 - secInMinute,
    bucket,
  };
}

/**
 * Verify 6-digit 1-minute rotating code (allows 5s boundary grace at minute rollover)
 */
export function verifyConnectCode(email, submittedCode, nowMs = Date.now()) {
  const cleanEmail = normalizeEmail(email);
  const cleanCode = String(submittedCode || '').replace(/\s+/g, '');
  if (!cleanEmail || !/^\d{6}$/.test(cleanCode)) return false;

  const current = generateConnectCode(cleanEmail, 0, nowMs).code;
  if (crypto.timingSafeEqual(Buffer.from(cleanCode), Buffer.from(current))) {
    return true;
  }

  const secInMinute = Math.floor(nowMs / 1000) % 60;
  if (secInMinute < 5) {
    const prev = generateConnectCode(cleanEmail, -1, nowMs).code;
    return crypto.timingSafeEqual(Buffer.from(cleanCode), Buffer.from(prev));
  }

  return false;
}

/**
 * Sanitize public file response: NEVER expose telegramChannelId, telegramFileId, Cloudflare links, or raw Telegram links
 */
export function toPublicFileDto(doc, baseUrl = '') {
  const isRawCloudflare = (u = '') => /workers\.dev|r2\.dev|cloudflare/i.test(u);

  // Delivery origin routes video watch & downloads through Cloudflare Edge (0 video bandwidth on Vercel)
  const deliveryOrigin = (
    process.env.CLOUDFLARE_PUBLIC_DOMAIN ||
    process.env.CLOUDFLARE_STREAM_URL ||
    'https://linkwala.solankipriyanshu94.workers.dev'
  ).replace(/\/+$/, '');

  // Share origin uses Vercel LinkWala domain so Cloudflare links are never exposed and Android App Links verify cleanly
  const rawShareOrigin = (
    process.env.APP_PUBLIC_URL ||
    (!isRawCloudflare(baseUrl) ? baseUrl : '') ||
    'https://uploader-zwsb.vercel.app'
  ).replace(/\/+$/, '');
  const shareOrigin = isRawCloudflare(rawShareOrigin) ? 'https://uploader-zwsb.vercel.app' : rawShareOrigin;
  const sharePath = (process.env.APP_SHARE_PATH || '/s').replace(/\/+$/, '');

  const qsWatch = signFileDeliveryPath(doc.fileId, 'watch');
  const qsDl = signFileDeliveryPath(doc.fileId, 'download');

  const shareUrl = `${shareOrigin}${sharePath}/${encodeURIComponent(doc.fileId)}`;
  const watchUrl = `${deliveryOrigin}/watch/${encodeURIComponent(doc.fileId)}${qsWatch ? `?${qsWatch}` : ''}`;
  const downloadUrl = `${deliveryOrigin}/download/${encodeURIComponent(doc.fileId)}${qsDl ? `?${qsDl}` : ''}`;

  return {
    fileId: doc.fileId,
    fileName: doc.fileName,
    fileSize: doc.fileSize,
    mimeType: doc.mimeType,
    fileType: doc.fileType,
    thumbnail: doc.thumbnail && !isRawCloudflare(doc.thumbnail) ? doc.thumbnail : null,
    duration: doc.duration || null,
    status: doc.status,
    r2Mirrored: Boolean(doc.r2Mirrored),
    shareUrl,
    watchUrl,
    downloadUrl,
    createdAt: doc.createdAt,
  };
}
