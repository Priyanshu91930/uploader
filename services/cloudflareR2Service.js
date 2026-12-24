/**
 * Cloudflare R2 Integration Service
 * Uses Cloudflare R2 REST API with CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN,
 * CLOUDFLARE_R2_BUCKET, and optional CLOUDFLARE_PUBLIC_DOMAIN.
 */

export function getR2Config() {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
  const apiToken = process.env.CLOUDFLARE_API_TOKEN || '';
  const bucket = process.env.CLOUDFLARE_R2_BUCKET || '';
  const publicDomain = (process.env.CLOUDFLARE_PUBLIC_DOMAIN || '').replace(/\/+$/, '');
  const deliveryStrategy = process.env.DELIVERY_STRATEGY || 'auto_r2_fallback'; // 'telegram_only' | 'r2_only' | 'auto_r2_fallback'

  return {
    configured: Boolean(accountId && apiToken && bucket),
    accountId,
    apiToken,
    bucket,
    publicDomain,
    deliveryStrategy,
  };
}

function getR2ObjectApiUrl(objectKey) {
  const { accountId, bucket } = getR2Config();
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${encodeURIComponent(
    bucket
  )}/objects/${encodeURIComponent(objectKey)}`;
}

/**
 * Mirror a readable stream or Buffer directly into Cloudflare R2
 */
export async function uploadObjectToR2(objectKey, bodyStreamOrBuffer, mimeType = 'application/octet-stream') {
  const cfg = getR2Config();
  if (!cfg.configured) {
    throw new Error('Cloudflare R2 is not configured (missing CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, or CLOUDFLARE_R2_BUCKET).');
  }

  const res = await fetch(getR2ObjectApiUrl(objectKey), {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${cfg.apiToken}`,
      'Content-Type': mimeType,
    },
    body: bodyStreamOrBuffer,
    duplex: 'half',
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Cloudflare R2 upload failed (${res.status}): ${text || res.statusText}`);
  }

  const publicUrl = cfg.publicDomain ? `${cfg.publicDomain}/${objectKey}` : null;
  return {
    r2Key: objectKey,
    r2Url: publicUrl,
  };
}

/**
 * Fetch an object stream from Cloudflare R2 with HTTP Range support
 */
export async function fetchObjectFromR2(objectKey, rangeHeader = null) {
  const cfg = getR2Config();
  if (!cfg.configured) {
    throw new Error('Cloudflare R2 is not configured.');
  }

  const headers = {
    Authorization: `Bearer ${cfg.apiToken}`,
  };
  if (rangeHeader) {
    headers.Range = rangeHeader;
  }

  return fetch(getR2ObjectApiUrl(objectKey), { headers });
}

export async function deleteObjectFromR2(objectKey) {
  const cfg = getR2Config();
  if (!cfg.configured || !objectKey) return false;

  try {
    const res = await fetch(getR2ObjectApiUrl(objectKey), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${cfg.apiToken}` },
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

export async function getR2Health() {
  const cfg = getR2Config();
  if (!cfg.configured) {
    return { configured: false, ok: false, deliveryStrategy: cfg.deliveryStrategy };
  }
  try {
    const url = `https://api.cloudflare.com/client/v4/accounts/${cfg.accountId}/r2/buckets/${encodeURIComponent(
      cfg.bucket
    )}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${cfg.apiToken}` },
    });
    return {
      configured: true,
      ok: res.ok,
      bucket: cfg.bucket,
      deliveryStrategy: cfg.deliveryStrategy,
    };
  } catch (err) {
    return { configured: true, ok: false, error: err.message, deliveryStrategy: cfg.deliveryStrategy };
  }
}
