const DEFAULT_SHA256 =
  'FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C';

export default function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json');

  if (req.query?.wellKnown === 'assetlinks' || (req.url || '').includes('assetlinks.json')) {
    const fingerprints = (process.env.ANDROID_SHA256_FINGERPRINTS || DEFAULT_SHA256)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return res.status(200).json([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.linkwala.official',
          sha256_cert_fingerprints: fingerprints,
        },
      },
    ]);
  }

  return res.status(200).json({
    status: 'online',
    service: 'LinkWala Cloud API',
    endpoints: {
      videos: '/videos',
      verifyChannel: '/verify-channel',
      webhook: '/telegram-webhook',
    },
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  });
}
