import { connectDB } from './config/db.js';
import { setCorsHeaders, verifyAdminAuth, checkRateLimit, toPublicFileDto } from './lib/security.js';
import { classifyFileType, uploadBufferToStorageChannel } from './services/telegramStorageService.js';
import { indexTelegramFileRecord } from './services/fileProcessorService.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Minimal zero-dependency multipart/form-data parser for single/multiple file uploads
 */
function parseMultipartBuffer(buffer, contentType) {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) return { fields: {}, files: [] };
  const boundary = `--${boundaryMatch[1] || boundaryMatch[2]}`;
  const boundaryBuf = Buffer.from(boundary);

  const files = [];
  const fields = {};
  let pos = buffer.indexOf(boundaryBuf);

  while (pos !== -1) {
    const start = pos + boundaryBuf.length;
    if (buffer.slice(start, start + 2).toString() === '--') break;
    const headerStart = start + 2; // skip CRLF
    const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), headerStart);
    if (headerEnd === -1) break;

    const rawHeaders = buffer.slice(headerStart, headerEnd).toString('utf8');
    const nextBoundary = buffer.indexOf(boundaryBuf, headerEnd + 4);
    if (nextBoundary === -1) break;

    const partBody = buffer.slice(headerEnd + 4, nextBoundary - 2); // strip trailing CRLF
    const nameMatch = rawHeaders.match(/name="([^"]+)"/i);
    const fileMatch = rawHeaders.match(/filename="([^"]*)"/i);
    const typeMatch = rawHeaders.match(/Content-Type:\s*([^\r\n]+)/i);

    if (fileMatch && fileMatch[1]) {
      files.push({
        fieldName: nameMatch?.[1] || 'file',
        fileName: fileMatch[1],
        mimeType: (typeMatch?.[1] || 'application/octet-stream').trim(),
        buffer: partBody,
      });
    } else if (nameMatch?.[1]) {
      fields[nameMatch[1]] = partBody.toString('utf8');
    }

    pos = nextBoundary;
  }

  return { fields, files };
}

export default async function handler(req, res) {
  setCorsHeaders(res, req);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method Not Allowed' });

  const rl = checkRateLimit(req, { keyPrefix: 'upload', limit: 30, windowMs: 60000 });
  if (!rl.allowed) return res.status(429).json({ success: false, error: 'Rate limit exceeded.' });

  const auth = verifyAdminAuth(req);
  if (!auth.authorized) return res.status(auth.status).json({ success: false, error: auth.error });

  try {
    await connectDB();
    const contentType = req.headers['content-type'] || '';
    const rawBuffer = await readRawBody(req);

    const uploadedResults = [];

    if (contentType.includes('multipart/form-data')) {
      const { fields, files } = parseMultipartBuffer(rawBuffer, contentType);
      if (files.length === 0) {
        return res.status(400).json({ success: false, error: 'No files provided in multipart form.' });
      }

      for (const f of files) {
        const cleanName = String(f.fileName || 'file').replace(/[/\\]/g, '_').slice(0, 240);
        const fileType = classifyFileType(cleanName, f.mimeType);
        const tgMeta = await uploadBufferToStorageChannel(f.buffer, {
          fileName: cleanName,
          mimeType: f.mimeType,
          fileType,
          caption: fields.caption || cleanName,
        });

        const { file, isDuplicate } = await indexTelegramFileRecord({
          ...tgMeta,
          uploadedByAdminId: 'api_admin',
        });

        uploadedResults.push({
          ...toPublicFileDto(file, `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`),
          isDuplicate,
        });
      }
    } else if (contentType.includes('application/json')) {
      const payload = JSON.parse(rawBuffer.toString('utf8') || '{}');
      if (!payload.fileBase64 || !payload.fileName) {
        return res.status(400).json({
          success: false,
          error: 'Provide multipart/form-data or JSON { fileName, mimeType, fileBase64 }.',
        });
      }

      const buf = Buffer.from(payload.fileBase64, 'base64');
      const mimeType = payload.mimeType || 'application/octet-stream';
      const fileType = classifyFileType(payload.fileName, mimeType);
      const tgMeta = await uploadBufferToStorageChannel(buf, {
        fileName: payload.fileName,
        mimeType,
        fileType,
        caption: payload.caption || payload.fileName,
      });

      const { file, isDuplicate } = await indexTelegramFileRecord({
        ...tgMeta,
        uploadedByAdminId: 'api_admin',
      });

      uploadedResults.push({
        ...toPublicFileDto(file, `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`),
        isDuplicate,
      });
    } else {
      return res.status(415).json({ success: false, error: 'Unsupported Content-Type.' });
    }

    return res.status(200).json({
      success: true,
      count: uploadedResults.length,
      file: uploadedResults[0],
      files: uploadedResults,
    });
  } catch (err) {
    console.error('[api/telegram/upload] Error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Upload failed.' });
  }
}
