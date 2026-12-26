const DEFAULT_BACKEND_ORIGIN = 'https://uploader-zwsb.vercel.app';
const DEFAULT_BOT_TOKEN = '9101429365:AAFo0XZSMgnJP4TQyep8ofKfoSWNOkZK12w';
const DEFAULT_WORKER_SECRET = '805fab271d2409175232644065f8981fdcb726b7b3cd3e126b2bf7d1cc9b4680';


/**
 * Cloudflare Worker for High-Speed Telegram Video Streaming, Downloads & R2 Edge Delivery
 *
 * Supported Routes:
 * - /watch/:fileId         -> Video streaming with HTTP Range & Edge Cache
 * - /download/:fileId      -> Direct download with Content-Disposition & Range
 * - /stream?path=...       -> Legacy Telegram stream proxy
 * - /image?path=...        -> Legacy Telegram image CDN proxy
 *
 * Worker Environment Variables / Bindings:
 * - BACKEND_ORIGIN (e.g. https://uploader-zwsb.vercel.app)
 * - TELEGRAM_BOT_TOKEN (for legacy /stream & /image)
 * - R2_BUCKET (optional Cloudflare R2 Bucket binding)
 */

async function resolveWorkerSecret(env) {
  if (env.WORKER_SHARED_SECRET) return env.WORKER_SHARED_SECRET;
  if (!env.TELEGRAM_BOT_TOKEN) return '';
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(env.TELEGRAM_BOT_TOKEN),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode('linkwala-worker-resolve'));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range, Content-Type, Authorization',
        },
      });
    }

    // 1. Cloud Storage Watch & Download routes: /watch/:fileId or /download/:fileId
    const watchMatch = url.pathname.match(/^\/watch\/([^/]+)$/);
    const downloadMatch = url.pathname.match(/^\/download\/([^/]+)$/);

    if (watchMatch || downloadMatch) {
      const fileId = decodeURIComponent((watchMatch || downloadMatch)[1]);
      const mode = watchMatch ? 'watch' : 'download';
      const backendOrigin = (env.BACKEND_ORIGIN || 'https://uploader-zwsb.vercel.app').replace(/\/+$/, '');
      const rangeHeader = request.headers.get('Range');

      // Optional direct R2 binding fast-path if R2_BUCKET is bound to this Worker
      if (env.R2_BUCKET) {
        try {
          const metaRes = await fetch(`${backendOrigin}/api/files/${encodeURIComponent(fileId)}/metadata`);
          if (metaRes.ok) {
            const metaJson = await metaRes.json();
            const meta = metaJson?.metadata;
            if (meta?.r2Mirrored) {
              const safeName = (meta.fileName || fileId).replace(/[^\w.\-]/g, '_');
              const objectKey = `files/${fileId}/${safeName}`;
              const r2Obj = await env.R2_BUCKET.get(objectKey, rangeHeader ? { range: request.headers } : undefined);
              if (r2Obj) {
                const headers = new Headers();
                r2Obj.writeHttpMetadata(headers);
                headers.set('Accept-Ranges', 'bytes');
                headers.set('Access-Control-Allow-Origin', '*');
                headers.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Content-Disposition');
                headers.set(
                  'Content-Disposition',
                  mode === 'download'
                    ? `attachment; filename="${meta.fileName || fileId}"`
                    : `inline; filename="${meta.fileName || fileId}"`
                );
                if (r2Obj.range) {
                  const start = r2Obj.range.offset || 0;
                  const len = r2Obj.range.length || r2Obj.size;
                  headers.set('Content-Range', `bytes ${start}-${start + len - 1}/${r2Obj.size}`);
                  headers.set('Content-Length', String(len));
                  return new Response(r2Obj.body, { status: 206, headers });
                }
                headers.set('Content-Length', String(r2Obj.size));
                return new Response(r2Obj.body, { status: 200, headers });
              }
            }
          }
        } catch (e) {
          // Fall through cleanly to backend delivery proxy
        }
      }

      // Direct Telegram / MTProto -> Cloudflare Edge streaming (0 bytes video bandwidth on Vercel!)
      const workerSecret = await resolveWorkerSecret(env);
      if (!env.TELEGRAM_BOT_TOKEN) {
        return new Response(
          JSON.stringify({ success: false, error: 'TELEGRAM_BOT_TOKEN missing in Cloudflare Worker Variables' }),
          { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
        );
      }

      if (workerSecret) {
        try {
          const resolveRes = await fetch(
            `${backendOrigin}/api/files/${encodeURIComponent(fileId)}/resolve`,
            { headers: { 'X-Worker-Secret': workerSecret } }
          );

          if (resolveRes.ok) {
            const resolveJson = await resolveRes.json();
            const info = resolveJson?.resolve;

            // For >20MB files (up to 2GB/4GB), stream via Render/HF MTProto Range bridge (0 Vercel bandwidth)
            const hfBase = (env.STREAMER_URL || env.HF_STREAMER_URL || 'https://priyanshu91933-linkwala.hf.space').trim().replace(/\/+$/, '');
            const isOver20Mb = Number(info?.fileSize || 0) > 20 * 1024 * 1024;
            if (isOver20Mb && hfBase && info?.telegramChannelId && info?.telegramMessageId) {
              const hfUrl =
                `${hfBase}/stream?channelId=${encodeURIComponent(info.telegramChannelId)}` +
                `&messageId=${encodeURIComponent(info.telegramMessageId)}` +
                `&fileName=${encodeURIComponent(info.fileName || fileId)}` +
                `&mimeType=${encodeURIComponent(info.mimeType || 'application/octet-stream')}` +
                `&mode=${mode}`;
              const hfHeaders = new Headers({ 'X-Worker-Secret': workerSecret });
              if (rangeHeader) hfHeaders.set('Range', rangeHeader);

              const hfRes = await fetch(hfUrl, {
                method: request.method,
                headers: hfHeaders,
              });
              if (hfRes.ok || hfRes.status === 206) {
                const outHeaders = new Headers(hfRes.headers);
                outHeaders.set('Access-Control-Allow-Origin', '*');
                outHeaders.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Content-Disposition');
                return new Response(hfRes.body, {
                  status: hfRes.status,
                  statusText: hfRes.statusText,
                  headers: outHeaders,
                });
              }
              return new Response(
                JSON.stringify({ success: false, error: `MTProto streamer returned ${hfRes.status}` }),
                { status: hfRes.status || 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
              );
            }

            if (info?.telegramFileId) {
              const tgApiBase = (env.TELEGRAM_BOT_API_SERVER || 'https://api.telegram.org').replace(/\/+$/, '');
              const getFileRes = await fetch(
                `${tgApiBase}/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(info.telegramFileId)}`
              );
              const getFileData = await getFileRes.json();

              if (getFileData.ok && getFileData.result?.file_path) {
                const filePath = getFileData.result.file_path;
                const tgFileUrl = filePath.startsWith('http')
                  ? filePath
                  : `${tgApiBase}/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`;

                const tgHeaders = new Headers();
                if (rangeHeader) tgHeaders.set('Range', rangeHeader);

                const tgRes = await fetch(tgFileUrl, {
                  method: request.method,
                  headers: tgHeaders,
                });

                const outHeaders = new Headers(tgRes.headers);
                const safeName = (info.fileName || fileId).replace(/["\r\n]/g, '');
                outHeaders.set('Content-Type', info.mimeType || outHeaders.get('Content-Type') || 'application/octet-stream');
                outHeaders.set('Accept-Ranges', 'bytes');
                outHeaders.set('Access-Control-Allow-Origin', '*');
                outHeaders.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Content-Disposition');
                outHeaders.set(
                  'Content-Disposition',
                  mode === 'download'
                    ? `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
                    : `inline; filename="${safeName}"`
                );
                outHeaders.set('Cache-Control', mode === 'download' ? 'private, max-age=3600' : 'public, max-age=86400');

                return new Response(tgRes.body, {
                  status: tgRes.status,
                  statusText: tgRes.statusText,
                  headers: outHeaders,
                });
              }
            }
          } else {
            return new Response(
              JSON.stringify({ success: false, error: `Backend resolve failed (${resolveRes.status})` }),
              { status: resolveRes.status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
            );
          }
        } catch (directErr) {
          return new Response(
            JSON.stringify({ success: false, error: directErr?.message || 'Direct stream failed' }),
            { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
          );
        }
      }

      // Never fall back to Vercel media proxy so Vercel bandwidth stays 0
      return new Response(
        JSON.stringify({ success: false, error: 'Media unavailable via Cloudflare/MTProto (Vercel fallback disabled).' }),
        { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
      );
    }

    // 2. Legacy /stream and /image endpoints (preserved)
    if (url.pathname !== '/stream' && url.pathname !== '/image') {
      return new Response('Endpoints: /watch/:fileId, /download/:fileId, /stream?path=..., /image?path=...', {
        status: 404,
      });
    }

    const filePath = url.searchParams.get('path');
    if (!filePath) {
      return new Response('Missing "path" query parameter', { status: 400 });
    }

    const botToken = env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      return new Response('Server configuration error: TELEGRAM_BOT_TOKEN is missing', { status: 500 });
    }

    const telegramFileUrl = `https://api.telegram.org/file/bot${botToken}/${filePath}`;
    const isImage = url.pathname === '/image';
    const rangeHeader = request.headers.get('Range');
    const headers = new Headers();
    if (rangeHeader) {
      headers.set('Range', rangeHeader);
    }

    const cache = caches.default;
    const cacheKey = new Request(url.toString(), {
      headers: request.headers,
      method: 'GET',
    });

    let response;
    if (!rangeHeader) {
      response = await cache.match(cacheKey);
    }

    if (!response) {
      const tgResponse = await fetch(telegramFileUrl, { headers });
      const newHeaders = new Headers(tgResponse.headers);
      newHeaders.set('Access-Control-Allow-Origin', '*');
      newHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      newHeaders.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');

      if (isImage) {
        newHeaders.set('Cache-Control', 'public, max-age=2592000, s-maxage=2592000');
        newHeaders.set('Content-Type', tgResponse.headers.get('Content-Type') || 'image/jpeg');
      } else {
        newHeaders.set('Cache-Control', 'public, max-age=604800, s-maxage=604800');
      }

      response = new Response(tgResponse.body, {
        status: tgResponse.status,
        statusText: tgResponse.statusText,
        headers: newHeaders,
      });

      if (tgResponse.status === 200 && !rangeHeader) {
        ctx.waitUntil(cache.put(cacheKey, response.clone()));
      }
    }

    return response;
  },
};
