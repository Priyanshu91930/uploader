import { connectDB } from './config/db.js';
import File from './models/File.js';
import joinHandler from './join.js';

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSize(bytes = 0) {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

/**
 * Smart Universal Share Redirect Handler for LinkWala
 * Opens LinkWala app directly without exposing storage/CDN URLs.
 */
export default async function handler(req, res) {
  if (req.query?.join === '1') {
    return joinHandler(req, res);
  }
  const { url = '', title = 'Shared Video', fileId = '' } = req.query;

  let displayTitle = title || 'Shared Media';
  let subtitleMeta = 'Open in LinkWala App to stream or download securely';
  let appSchemeUrl = '';
  let intentUrl = '';

  if (fileId) {
    const cleanId = String(fileId).trim();
    try {
      await connectDB();
      const doc = await File.findOne({ fileId: cleanId, status: 'active' }).lean();
      if (!doc) {
        return res.status(404).send('File not found or has been removed.');
      }
      displayTitle = doc.fileName || 'Shared File';
      const sizeStr = formatSize(doc.fileSize);
      const typeStr = (doc.fileType || 'FILE').toUpperCase();
      subtitleMeta = sizeStr ? `${typeStr} • ${sizeStr}` : typeStr;
    } catch (err) {
      return res.status(500).send('Unable to load file info.');
    }

    const encodedId = encodeURIComponent(cleanId);
    appSchemeUrl = `linkwala://file?id=${encodedId}`;
    intentUrl = `intent://file?id=${encodedId}#Intent;scheme=linkwala;package=com.linkwala.official;end`;
  } else {
    if (!url) {
      return res.status(400).send('Missing "url" or "fileId" query parameter');
    }
    const encodedUrl = encodeURIComponent(url.trim());
    const encodedTitle = encodeURIComponent((title || 'Shared Video').trim());
    appSchemeUrl = `linkwala://watch?url=${encodedUrl}&title=${encodedTitle}`;
    intentUrl = `intent://watch?url=${encodedUrl}&title=${encodedTitle}#Intent;scheme=linkwala;package=com.linkwala.official;end`;
  }

  const safeTitle = escapeHtml(displayTitle);
  const safeMeta = escapeHtml(subtitleMeta);

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle} - LinkWala</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0f172a;
      color: #ffffff;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 20px;
      text-align: center;
    }
    .card {
      background: #1e293b;
      padding: 28px;
      border-radius: 20px;
      max-width: 420px;
      width: 100%;
      border: 1px solid #334155;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5);
    }
    .badge {
      display: inline-block;
      background: #fee2e2;
      color: #e60023;
      padding: 6px 14px;
      border-radius: 20px;
      font-weight: 700;
      font-size: 13px;
      margin-bottom: 14px;
    }
    h1 {
      font-size: 20px;
      margin: 0 0 10px 0;
      color: #f8fafc;
      line-height: 1.4;
    }
    p {
      color: #94a3b8;
      font-size: 14px;
      margin: 0 0 20px 0;
    }
    .btn {
      display: block;
      width: 100%;
      background: #e60023;
      color: white;
      text-decoration: none;
      padding: 16px 0;
      border-radius: 14px;
      font-weight: 800;
      font-size: 16px;
      box-shadow: 0 4px 14px rgba(230, 0, 35, 0.4);
      margin-bottom: 12px;
    }
    .btn:active {
      transform: scale(0.98);
    }
    .sub-btn {
      display: block;
      width: 100%;
      background: rgba(255, 255, 255, 0.08);
      color: #cbd5e1;
      text-decoration: none;
      padding: 12px 0;
      border-radius: 12px;
      font-weight: 600;
      font-size: 14px;
      border: 1px solid rgba(255, 255, 255, 0.12);
    }
    .app-lock-box {
      width: 100%;
      border-radius: 14px;
      background: #0f172a;
      border: 1px dashed #475569;
      padding: 28px 16px;
      margin-bottom: 20px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
    }
    .lock-icon {
      font-size: 38px;
      margin-bottom: 8px;
    }
    .lock-title {
      font-size: 15px;
      font-weight: 700;
      color: #f1f5f9;
      margin-bottom: 4px;
    }
    .lock-subtitle {
      font-size: 13px;
      color: #94a3b8;
    }
  </style>
  <script>
    function triggerApp() {
      // Try Intent first (Chrome on Android)
      window.location.href = "${intentUrl}";
      
      // Fallback to direct scheme
      setTimeout(function() {
        window.location.href = "${appSchemeUrl}";
      }, 500);
    }

    // Auto-launch app on page load
    window.onload = function() {
      setTimeout(triggerApp, 300);
    };
  </script>
</head>
<body>
  <div class="card">
    <div class="badge">🎬 LinkWala App Exclusive</div>
    <h1>${safeTitle}</h1>
    <p>${safeMeta}</p>

    <div class="app-lock-box">
      <div class="lock-icon">🔒</div>
      <div class="lock-title">Stream Locked in Browser</div>
      <div class="lock-subtitle">Open in LinkWala App to watch in HD</div>
    </div>

    <a href="${intentUrl}" onclick="triggerApp(); return false;" class="btn">
      ▶ Open in LinkWala App
    </a>

    <a href="https://play.google.com/store/apps/details?id=com.linkwala.official" class="sub-btn">
      📥 Get LinkWala on Play Store
    </a>
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(html);
}

