import { escapeHtml, setSecurityHeaders } from './lib/security.js';

/**
 * Smart Universal Redirect Handler
 * Opens LinkWala app directly with sanitized code!
 */
export default function handler(req, res) {
  setSecurityHeaders(res);
  const rawCode = String(req.query?.code || 'VIRAL').trim().toUpperCase();
  const cleanCode = /^[A-Z0-9_-]{1,32}$/.test(rawCode) ? rawCode : 'VIRAL';
  const normalizedCode = encodeURIComponent(cleanCode);
  const safeCodeHtml = escapeHtml(cleanCode);

  const appSchemeUrl = `linkwala://join?code=${normalizedCode}`;
  const intentUrl = `intent://join?code=${normalizedCode}#Intent;scheme=linkwala;package=com.linkwala.official;end`;

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Opening LinkWala...</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f172a;
      color: #ffffff;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100vh;
      margin: 0;
      padding: 20px;
      text-align: center;
      box-sizing: border-box;
    }
    .card {
      background: #1e293b;
      padding: 30px;
      border-radius: 20px;
      max-width: 360px;
      width: 100%;
      border: 1px solid #334155;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5);
    }
    .btn {
      display: inline-block;
      width: 100%;
      background: #e60023;
      color: white;
      text-decoration: none;
      padding: 16px 0;
      border-radius: 14px;
      font-weight: 800;
      font-size: 17px;
      margin-top: 24px;
      box-sizing: border-box;
      box-shadow: 0 4px 14px rgba(230, 0, 35, 0.4);
    }
    .code-badge {
      background: #334155;
      padding: 6px 14px;
      border-radius: 8px;
      font-family: monospace;
      font-size: 18px;
      font-weight: bold;
      color: #38bdf8;
      display: inline-block;
      margin-top: 10px;
    }
  </style>
  <script>
    var INTENT_URL = ${JSON.stringify(intentUrl)};
    var SCHEME_URL = ${JSON.stringify(appSchemeUrl)};
    function triggerApp() {
      window.location.href = INTENT_URL;
      setTimeout(function() {
        window.location.href = SCHEME_URL;
      }, 500);
    }
    window.onload = triggerApp;
  </script>
</head>
<body>
  <div class="card">
    <h2>🚀 Launching LinkWala...</h2>
    <p>Unlocking channel with code:</p>
    <div class="code-badge">${safeCodeHtml}</div>
    <br/>
    <a href="${escapeHtml(intentUrl)}" class="btn" onclick="triggerApp(); return false;">Tap to Open LinkWala</a>
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(html);
}
