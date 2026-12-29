import crypto from 'node:crypto';
import { connectDB } from './config/db.js';
import User from './models/User.js';
import {
  setCorsHeaders,
  checkRateLimit,
  normalizeEmail,
  hashPassword,
  verifyPassword,
  signJwt,
  setAuthCookie,
  clearAuthCookie,
  authenticateUser,
  extractRequestToken,
  verifyJwt,
} from './lib/security.js';

const LOCK_THRESHOLD = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;

function sanitizeUserResponse(user) {
  return {
    email: user.email,
    name: user.name || user.email.split('@')[0],
    photo: user.photo || '',
    role: user.role || 'user',
    telegramConnected: Boolean(user.telegramUserId),
    telegramUsername: user.telegramUsername || null,
    walletBalanceUsd: Number((user.walletBalanceUsd || 0).toFixed(2)),
  };
}

export default async function handler(req, res) {
  setCorsHeaders(res, req);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const action = String(req.query.action || 'me').trim().toLowerCase();

  try {
    await connectDB();

    // GET /api/auth/me (verify JWT cookie or Bearer token)
    if (req.method === 'GET' && action === 'me') {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      const auth = await authenticateUser(req, User);
      if (!auth.authenticated) {
        return res.status(401).json({ authenticated: false, error: auth.error });
      }
      return res.status(200).json({
        authenticated: true,
        user: sanitizeUserResponse(auth.user),
      });
    }

    // POST /api/auth/logout (server-side token revocation + cookie wipe)
    if (req.method === 'POST' && action === 'logout') {
      const token = extractRequestToken(req);
      const check = verifyJwt(token);
      if (check.valid && check.payload?.email) {
        await User.updateOne(
          { email: normalizeEmail(check.payload.email) },
          { $set: { tokenValidAfter: new Date() } }
        ).catch(() => {});
      }
      clearAuthCookie(res, req);
      return res.status(200).json({ success: true, loggedOut: true });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    // Strict rate limit for auth mutations
    const rl = checkRateLimit(req, { keyPrefix: `auth_${action}`, limit: 15, windowMs: 60000 });
    if (!rl.allowed) {
      return res.status(429).json({ success: false, error: 'Too many authentication attempts. Try again later.' });
    }

    // POST /api/auth/register
    if (action === 'register') {
      const { name = '', email: rawEmail = '', password = '' } = req.body || {};
      const email = normalizeEmail(rawEmail);
      const cleanName = String(name || '').trim().slice(0, 80);

      if (!email) {
        return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
      }
      if (typeof password !== 'string' || password.length < 8) {
        return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });
      }

      const existing = await User.findOne({ email }).select('+passwordHash').lean();
      if (existing && existing.passwordHash) {
        return res.status(409).json({ success: false, error: 'Unable to register with this email.' });
      }

      const passwordHash = hashPassword(password);
      const user = await User.findOneAndUpdate(
        { email },
        {
          $set: {
            email,
            name: cleanName || existing?.name || email.split('@')[0],
            passwordHash,
            failedLoginAttempts: 0,
            lockUntil: null,
          },
          $setOnInsert: {
            deviceId: `email:${email}`,
            role: 'user',
          },
        },
        { upsert: true, new: true }
      ).lean();

      const token = signJwt({ sub: String(user._id), email: user.email, role: user.role || 'user' });
      setAuthCookie(res, req, token);
      return res.status(201).json({ success: true, token, user: sanitizeUserResponse(user) });
    }

    // POST /api/auth/login
    if (action === 'login') {
      const { email: rawEmail = '', password = '' } = req.body || {};
      const email = normalizeEmail(rawEmail);
      if (!email || typeof password !== 'string' || !password) {
        return res.status(400).json({ success: false, error: 'Email and password are required.' });
      }

      const user = await User.findOne({ email }).select('+passwordHash');
      if (!user || !user.passwordHash) {
        // Uniform error prevents account enumeration
        return res.status(401).json({ success: false, error: 'Invalid email or password.' });
      }

      if (user.lockUntil && user.lockUntil.getTime() > Date.now()) {
        return res.status(429).json({
          success: false,
          error: 'Account temporarily locked due to failed attempts. Try again in 15 minutes.',
        });
      }

      const ok = verifyPassword(password, user.passwordHash);
      if (!ok) {
        const attempts = (user.failedLoginAttempts || 0) + 1;
        user.failedLoginAttempts = attempts;
        if (attempts >= LOCK_THRESHOLD) {
          user.lockUntil = new Date(Date.now() + LOCK_DURATION_MS);
          user.failedLoginAttempts = 0;
        }
        await user.save();
        return res.status(401).json({ success: false, error: 'Invalid email or password.' });
      }

      user.failedLoginAttempts = 0;
      user.lockUntil = null;
      await user.save();

      const token = signJwt({ sub: String(user._id), email: user.email, role: user.role || 'user' });
      setAuthCookie(res, req, token);
      return res.status(200).json({ success: true, token, user: sanitizeUserResponse(user) });
    }

    // POST /api/auth/google (Verify Google or Firebase ID Token server-side & issue JWT)
    if (action === 'google') {
      const { idToken = '' } = req.body || {};
      if (!idToken || typeof idToken !== 'string') {
        return res.status(400).json({ success: false, error: 'Google ID token is required.' });
      }

      const tokenParts = idToken.split('.');
      let verifiedProfile = null;

      // Path A: Try verifying as Firebase Auth ID Token (RS256 JWT signed by securetoken@system.gserviceaccount.com)
      if (tokenParts.length === 3) {
        try {
          const header = JSON.parse(Buffer.from(tokenParts[0], 'base64url').toString('utf8'));
          const payload = JSON.parse(Buffer.from(tokenParts[1], 'base64url').toString('utf8'));
          const fbProjectId = process.env.FIREBASE_PROJECT_ID || 'linkwala-458f5';
          const expectedIss = `https://securetoken.google.com/${fbProjectId}`;

          if (header.alg === 'RS256' && header.kid && payload.iss === expectedIss && payload.aud === fbProjectId) {
            const certsRes = await fetch(
              'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'
            );
            const certs = await certsRes.json();
            const certPem = certs?.[header.kid];
            const nowSec = Math.floor(Date.now() / 1000);
            if (certPem && payload.exp > nowSec && payload.sub) {
              const verifier = crypto.createVerify('RSA-SHA256');
              verifier.update(`${tokenParts[0]}.${tokenParts[1]}`);
              if (verifier.verify(certPem, Buffer.from(tokenParts[2], 'base64url'))) {
                verifiedProfile = {
                  email: payload.email,
                  emailVerified: Boolean(payload.email_verified),
                  name: payload.name,
                  picture: payload.picture,
                };
              }
            }
          }
        } catch (_) {}
      }

      // Path B: Fallback to Google OAuth2 tokeninfo (Native Android Google Sign-In)
      if (!verifiedProfile) {
        const verifyRes = await fetch(
          `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
        );
        if (!verifyRes.ok) {
          return res.status(401).json({ success: false, error: 'Invalid or expired Google token.' });
        }
        const gInfo = await verifyRes.json();
        const allowedClients = (
          process.env.GOOGLE_ALLOWED_CLIENT_IDS ||
          process.env.GOOGLE_WEB_CLIENT_ID ||
          ''
        )
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (allowedClients.length > 0 && !allowedClients.includes(String(gInfo.aud || ''))) {
          return res.status(401).json({ success: false, error: 'Google token audience mismatch.' });
        }
        verifiedProfile = {
          email: gInfo.email,
          emailVerified: gInfo.email_verified === 'true' || gInfo.email_verified === true,
          name: gInfo.name,
          picture: gInfo.picture,
        };
      }

      const email = normalizeEmail(verifiedProfile?.email || '');
      if (!email || !verifiedProfile?.emailVerified) {
        return res.status(401).json({ success: false, error: 'Google email is not verified.' });
      }

      const user = await User.findOneAndUpdate(
        { email },
        {
          $set: {
            email,
            name: String(verifiedProfile.name || '').trim() || email.split('@')[0],
            photo: String(verifiedProfile.picture || '').trim(),
          },
          $setOnInsert: {
            deviceId: `email:${email}`,
            role: 'user',
          },
        },
        { upsert: true, new: true }
      ).lean();

      const token = signJwt({ sub: String(user._id), email: user.email, role: user.role || 'user' });
      setAuthCookie(res, req, token);
      return res.status(200).json({ success: true, token, user: sanitizeUserResponse(user) });
    }

    return res.status(400).json({ success: false, error: 'Unsupported auth action.' });
  } catch (err) {
    console.error('[api/auth] Error:', err);
    return res.status(500).json({ success: false, error: 'Authentication service error.' });
  }
}
