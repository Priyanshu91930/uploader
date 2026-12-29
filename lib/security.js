import crypto from 'node:crypto';

const rateBuckets = new Map();

const DEFAULT_ALLOWED_ORIGINS = [
  'https://uploader-zwsb.vercel.app',
  'https://linkwala.cloud',
  'https://www.linkwala.cloud',
  'http://localhost:3000',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://127.0.0.1:3000',
];

function getAllowedOrigins() {
  const extra = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pub = (process.env.APP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const set = new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
  if (pub) set.add(pub);
  return set;
}

export function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

export function setCorsHeaders(res, req = null) {
  setSecurityHeaders(res);
  const origin = req?.headers?.origin ? String(req.headers.origin).trim() : '';
  const allowed = getAllowedOrigins();

  if (origin && (allowed.has(origin) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  } else if (!origin) {
    // Native mobile apps / server-to-server calls without browser Origin header
    res.setHeader('Access-Control-Allow-Origin', '*');
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Admin-Key, X-Worker-Secret, Range'
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Range, Content-Length, Accept-Ranges, Content-Disposition'
  );
}

export function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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

  if (rateBuckets.size > 5000) {
    const firstKey = rateBuckets.keys().next().value;
    rateBuckets.delete(firstKey);
  }

  return { allowed: true, remaining: limit - timestamps.length };
}

/**
 * Timing-safe admin key verification
 */
export function verifyAdminAuth(req) {
  const configuredKey = process.env.ADMIN_API_KEY;
  if (!configuredKey) {
    return { authorized: false, status: 500, error: 'ADMIN_API_KEY is not configured on server.' };
  }

  const headerKey = String(
    req.headers['x-admin-key'] ||
      (req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.slice(7).trim()
        : '')
  );

  const a = Buffer.from(headerKey, 'utf8');
  const b = Buffer.from(String(configuredKey), 'utf8');
  if (!headerKey || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { authorized: false, status: 401, error: 'Unauthorized: Invalid or missing admin credentials.' };
  }

  return { authorized: true };
}

/**
 * Verify Admin Panel access:
 * - ALWAYS requires a valid Admin Password / Key (`X-Admin-Key` matching ADMIN_PANEL_PASSWORD or ADMIN_API_KEY).
 * - If a browser JWT is provided (or no pure API key), also enforces Owner/Admin Gmail check.
 */
export async function verifyAdminAccess(req, UserModel) {
  const configuredPwd = process.env.ADMIN_PANEL_PASSWORD || process.env.ADMIN_API_KEY;
  if (!configuredPwd) {
    return {
      authorized: false,
      status: 500,
      error: 'Set ADMIN_PANEL_PASSWORD (or ADMIN_API_KEY) in Vercel Environment Variables.',
    };
  }

  const submittedKey = String(req.headers['x-admin-key'] || '').trim();
  if (!submittedKey) {
    return { authorized: false, status: 401, error: 'Admin password is required.' };
  }

  const a = Buffer.from(submittedKey, 'utf8');
  const b = Buffer.from(String(configuredPwd), 'utf8');
  const matchesPrimary = a.length === b.length && crypto.timingSafeEqual(a, b);

  const apiKey = process.env.ADMIN_API_KEY ? String(process.env.ADMIN_API_KEY) : '';
  const c = Buffer.from(apiKey, 'utf8');
  const matchesApiKey = Boolean(apiKey) && a.length === c.length && crypto.timingSafeEqual(a, c);

  if (!matchesPrimary && !matchesApiKey) {
    return { authorized: false, status: 401, error: 'Incorrect Admin Password.' };
  }

  // If pure server-to-server ADMIN_API_KEY without browser Origin, allow
  if (matchesApiKey && !req.headers?.origin && !extractRequestToken(req)) {
    return { authorized: true, via: 'api_key' };
  }

  // Browser Admin Panel calls MUST ALSO carry verified Owner/Admin Google JWT
  const jwtAuth = await authenticateUser(req, UserModel);
  if (!jwtAuth.authenticated) {
    return { authorized: false, status: 401, error: jwtAuth.error || 'Owner Google Sign-In required.' };
  }

  const adminEmails = (process.env.ADMIN_EMAILS || 'solankipriyanshu94@gmail.com')
    .split(',')
    .map((s) => normalizeEmail(s))
    .filter(Boolean);

  const isRoleAdmin = jwtAuth.user.role === 'admin';
  const isOwnerEmail = Boolean(jwtAuth.user.email && adminEmails.includes(jwtAuth.user.email));
  if (!isRoleAdmin && !isOwnerEmail) {
    return { authorized: false, status: 403, error: 'Forbidden: Owner or admin privileges required.' };
  }

  return { authorized: true, via: 'jwt+password', user: jwtAuth.user };
}

/**
 * Password hashing via Node native scrypt (salt + 64-byte derived key)
 */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexKey] = parts;
  const keyBuf = Buffer.from(hexKey, 'hex');
  const derived = crypto.scryptSync(String(password), salt, 64);
  if (keyBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(keyBuf, derived);
}

/**
 * Ephemeral-free JWT secret resolution (never hardcoded literal)
 */
function getJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const seed = process.env.ADMIN_API_KEY || process.env.URL_SIGNING_SECRET || process.env.TELEGRAM_BOT_TOKEN;
  if (!seed) {
    throw new Error('Server JWT secret is not configured (set JWT_SECRET).');
  }
  return crypto.createHmac('sha256', seed).update('linkwala-jwt-signing-key-v1').digest('hex');
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

export function signJwt(payload, expiresInSeconds = 7 * 24 * 60 * 60) {
  const secret = getJwtSecret();
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    jti: crypto.randomBytes(8).toString('hex'),
    iat: nowSec,
    exp: nowSec + expiresInSeconds,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncode(JSON.stringify(fullPayload));
  const data = `${headerB64}.${payloadB64}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyJwt(token) {
  if (!token || typeof token !== 'string') {
    return { valid: false, error: 'Missing authentication token.' };
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, error: 'Malformed token.' };
  }
  try {
    const secret = getJwtSecret();
    const [headerB64, payloadB64, sigB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64url');

    const a = Buffer.from(sigB64, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, error: 'Invalid token signature.' };
    }

    const header = JSON.parse(base64UrlDecode(headerB64));
    if (header.alg !== 'HS256') {
      return { valid: false, error: 'Unsupported token algorithm.' };
    }

    const payload = JSON.parse(base64UrlDecode(payloadB64));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < nowSec) {
      return { valid: false, error: 'Session expired. Please sign in again.' };
    }
    return { valid: true, payload };
  } catch (e) {
    return { valid: false, error: 'Invalid authentication token.' };
  }
}

export function parseCookies(req) {
  const raw = req.headers?.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function setAuthCookie(res, req, token, maxAgeSeconds = 7 * 24 * 60 * 60) {
  const isHttps =
    req?.headers?.['x-forwarded-proto'] === 'https' ||
    String(req?.headers?.host || '').includes('vercel.app') ||
    String(req?.headers?.host || '').includes('linkwala.cloud');
  const attrs = [
    `lw_session=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
    isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax',
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export function clearAuthCookie(res, req) {
  const isHttps =
    req?.headers?.['x-forwarded-proto'] === 'https' ||
    String(req?.headers?.host || '').includes('vercel.app') ||
    String(req?.headers?.host || '').includes('linkwala.cloud');
  const attrs = [
    'lw_session=',
    'HttpOnly',
    'Path=/',
    'Max-Age=0',
    isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax',
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
}

export function extractRequestToken(req) {
  const authHeader = req.headers?.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const tok = authHeader.slice(7).trim();
    if (tok) return tok;
  }
  const cookies = parseCookies(req);
  return cookies.lw_session || '';
}

/**
 * Authenticate a user via JWT (Bearer or HttpOnly cookie) and check server-side revocation
 */
export async function authenticateUser(req, UserModel) {
  const token = extractRequestToken(req);
  const check = verifyJwt(token);
  if (!check.valid) {
    return { authenticated: false, status: 401, error: check.error };
  }

  const email = normalizeEmail(check.payload?.email || '');
  if (!email) {
    return { authenticated: false, status: 401, error: 'Invalid token subject.' };
  }

  const user = await UserModel.findOne({ email }).lean();
  if (!user) {
    return { authenticated: false, status: 401, error: 'Account no longer exists.' };
  }

  if (user.tokenValidAfter) {
    const issuedMs = (check.payload.iat || 0) * 1000;
    if (issuedMs < new Date(user.tokenValidAfter).getTime()) {
      return { authenticated: false, status: 401, error: 'Session was logged out or revoked.' };
    }
  }

  return { authenticated: true, user, payload: check.payload };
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

  const deliveryOrigin = (
    process.env.CLOUDFLARE_PUBLIC_DOMAIN ||
    process.env.CLOUDFLARE_STREAM_URL ||
    'https://linkwala.solankipriyanshu94.workers.dev'
  ).replace(/\/+$/, '');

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
    viewsCount: Number(doc.viewsCount) || 0,
    qualifiedViews: Number(doc.qualifiedViews) || 0,
    downloadsCount: Number(doc.downloadsCount) || 0,
    earnedUsd: Number((doc.earnedUsd || 0).toFixed(4)),
    ownerTelegramUsername: doc.ownerTelegramUsername
      ? `@${String(doc.ownerTelegramUsername).replace(/^@/, '')}`
      : null,
    shareUrl,
    watchUrl,
    downloadUrl,
    createdAt: doc.createdAt,
  };
}
