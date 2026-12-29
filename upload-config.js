import { setCorsHeaders, verifyAdminAuth } from './lib/security.js';

/**
 * Configuration Endpoint for LinkWala
 * Public calls receive ONLY non-sensitive bridge readiness status & worker URL.
 * Full Telegram config is restricted to authenticated admin calls.
 */
export default function handler(req, res) {
  setCorsHeaders(res, req);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const streamBaseUrl =
    process.env.CLOUDFLARE_STREAM_URL || 'https://linkwala.solankipriyanshu94.workers.dev';

  const adminCheck = verifyAdminAuth(req);
  if (adminCheck.authorized) {
    return res.status(200).json({
      success: true,
      bridgeReady: Boolean(botToken),
      botToken: botToken || null,
      dumpChatId: process.env.TELEGRAM_DUMP_CHAT_ID || process.env.TELEGRAM_CHANNEL_ID || null,
      streamBaseUrl,
    });
  }

  return res.status(200).json({
    success: true,
    bridgeReady: Boolean(botToken),
    streamBaseUrl,
  });
}
