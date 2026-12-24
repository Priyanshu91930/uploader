import { connectDB } from './config/db.js';
import User from './models/User.js';
import {
  setCorsHeaders,
  checkRateLimit,
  normalizeEmail,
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
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const rl = checkRateLimit(req, { keyPrefix: 'tg_connect', limit: 90, windowMs: 60000 });
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: 'Too many requests.' });
  }

  try {
    await connectDB();

    if (req.method === 'GET') {
      if (req.query.action === 'webhook-status') {
        const token = process.env.TELEGRAM_BOT_TOKEN;
        if (!token) return res.status(500).json({ success: false, error: 'Missing TELEGRAM_BOT_TOKEN' });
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

      const email = normalizeEmail(req.query.email || '');
      if (!email) {
        return res.status(400).json({ success: false, error: 'Valid Gmail / email is required.' });
      }

      const [{ code, expiresInSeconds }, user, botUsername] = await Promise.all([
        Promise.resolve(generateConnectCode(email)),
        User.findOne({ email }).lean(),
        resolveBotUsername(),
      ]);

      return res.status(200).json({
        success: true,
        email,
        code,
        expiresInSeconds,
        botUsername: botUsername || null,
        botUrl: botUsername ? `https://t.me/${botUsername}` : 'https://t.me',
        connected: Boolean(user?.telegramUserId),
        telegramUserId: user?.telegramUserId || null,
        telegramUsername: user?.telegramUsername || null,
        telegramConnectedAt: user?.telegramConnectedAt || null,
      });
    }

    if (req.method === 'POST') {
      const { action, email: rawEmail } = req.body || {};

      if (action === 'register-webhook') {
        const token = process.env.TELEGRAM_BOT_TOKEN;
        if (!token) return res.status(500).json({ success: false, error: 'Missing TELEGRAM_BOT_TOKEN' });
        const publicOrigin = (
          process.env.APP_PUBLIC_URL ||
          `https://${req.headers.host || 'uploader-zwsb.vercel.app'}`
        )
          .trim()
          .replace(/\/+$/, '');
        const webhookUrl = `${publicOrigin}/telegram-webhook`;
        const setRes = await fetch(
          `${getBotApiBase()}/bot${token}/setWebhook?url=${encodeURIComponent(webhookUrl)}&drop_pending_updates=false`
        );
        const setJson = await setRes.json();
        return res.status(setJson?.ok ? 200 : 500).json({
          success: Boolean(setJson?.ok),
          webhookUrl,
          telegram: setJson,
        });
      }

      const email = normalizeEmail(rawEmail || '');
      if (!email) {
        return res.status(400).json({ success: false, error: 'Valid email is required.' });
      }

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
    return res.status(500).json({ success: false, error: err.message || 'Server error.' });
  }
}
