import crypto from 'node:crypto';
import { connectDB } from './config/db.js';
import User from './models/User.js';
import TelegramConnectSession from './models/TelegramConnectSession.js';
import {
  setCorsHeaders,
  checkRateLimit,
  verifyAdminAuth,
  authenticateUser,
  generateConnectCode,
} from './lib/security.js';
import { getBotApiBase } from './services/telegramStorageService.js';

let cachedBotUsername = null;

async function resolveBotUsername() {
  if (process.env.TELEGRAM_BOT_USERNAME) {
    return String(process.env.TELEGRAM_BOT_USERNAME).replace(/^@/, '').trim();
  }
  if (cachedBotUsername) return cachedBotUsername;
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return '';
  try {
    const res = await fetch(`${getBotApiBase()}/bot${token}/getMe`);
    const json = await res.json();
    if (json?.ok && json?.result?.username) {
      cachedBotUsername = json.result.username;
      return cachedBotUsername;
    }
  } catch (e) {}
  return '';
}

export default async function handler(req, res) {
  setCorsHeaders(res, req);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const rl = checkRateLimit(req, { keyPrefix: 'tg_connect', limit: 60, windowMs: 60000 });
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: 'Too many requests.' });
  }

  try {
    await connectDB();

    // Admin-only bot webhook inspection & registration
    if (
      (req.method === 'GET' && req.query.action === 'webhook-status') ||
      (req.method === 'POST' && req.body?.action === 'register-webhook')
    ) {
      const adminAuth = verifyAdminAuth(req);
      if (!adminAuth.authorized) {
        return res.status(adminAuth.status).json({ success: false, error: adminAuth.error });
      }
      const token = process.env.TELEGRAM_BOT_TOKEN;
      if (!token) return res.status(500).json({ success: false, error: 'Missing TELEGRAM_BOT_TOKEN' });

      if (req.method === 'GET') {
        const infoRes = await fetch(`${getBotApiBase()}/bot${token}/getWebhookInfo`);
        const infoJson = await infoRes.json();
        return res.status(200).json({
          success: Boolean(infoJson?.ok),
          webhook: infoJson?.result
            ? {
                url: infoJson.result.url || '',
                pending_update_count: infoJson.result.pending_update_count || 0,
                last_error_message: infoJson.result.last_error_message || null,
                last_error_date: infoJson.result.last_error_date || null,
              }
            : null,
        });
      }

      const publicOrigin = (
        process.env.APP_PUBLIC_URL ||
        `https://${req.headers.host || 'uploader-zwsb.vercel.app'}`
      )
        .trim()
        .replace(/\/+$/, '');
      const webhookUrl = `${publicOrigin}/telegram-webhook`;
      const secretParam = process.env.TELEGRAM_WEBHOOK_SECRET
        ? `&secret_token=${encodeURIComponent(process.env.TELEGRAM_WEBHOOK_SECRET)}`
        : '';
      const setRes = await fetch(
        `${getBotApiBase()}/bot${token}/setWebhook?url=${encodeURIComponent(webhookUrl)}&drop_pending_updates=false${secretParam}`
      );
      const setJson = await setRes.json();
      return res.status(setJson?.ok ? 200 : 500).json({
        success: Boolean(setJson?.ok),
        webhookUrl,
        telegram: setJson,
      });
    }

    // All user connect-code & disconnect operations require verified JWT authentication
    const auth = await authenticateUser(req, User);
    if (!auth.authenticated) {
      return res.status(auth.status).json({ success: false, error: auth.error });
    }
    const email = auth.user.email;

    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      const [{ code, expiresInSeconds }, user, botUsername] = await Promise.all([
        Promise.resolve(generateConnectCode(email)),
        User.findOne({ email }).lean(),
        resolveBotUsername(),
      ]);

      const startToken = `lw_${crypto.randomBytes(6).toString('hex')}`;
      await TelegramConnectSession.findOneAndUpdate(
        { telegramUserId: `tok_${startToken}` },
        {
          telegramUserId: `tok_${startToken}`,
          startToken,
          pendingEmail: email,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
        { upsert: true, new: true }
      );

      const baseBotUrl = botUsername ? `https://t.me/${botUsername}` : 'https://t.me';

      return res.status(200).json({
        success: true,
        email,
        code,
        expiresInSeconds,
        botUsername: botUsername || null,
        botUrl: baseBotUrl,
        connectBotUrl: `${baseBotUrl}?start=${startToken}`,
        connected: Boolean(user?.telegramUserId),
        telegramUserId: user?.telegramUserId || null,
        telegramUsername: user?.telegramUsername || null,
        telegramConnectedAt: user?.telegramConnectedAt || null,
        walletBalanceUsd: Number((user?.walletBalanceUsd || 0).toFixed(2)),
      });
    }

    if (req.method === 'POST') {
      const { action } = req.body || {};
      if (action === 'disconnect') {
        await User.updateOne(
          { email },
          {
            $set: {
              telegramUserId: null,
              telegramUsername: null,
              telegramFirstName: null,
              telegramConnectedAt: null,
            },
          }
        );
        return res.status(200).json({ success: true, connected: false, email });
      }

      return res.status(400).json({ success: false, error: 'Unsupported action.' });
    }

    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[api/telegram/connect-code] Error:', err);
    return res.status(500).json({ success: false, error: 'Server error.' });
  }
}
