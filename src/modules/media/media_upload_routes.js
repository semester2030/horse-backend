'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerMediaUploadRoutes(app, deps) {
  const { auth, cfAccountId, cfApiToken, cfFetchJson, requireSessionUser, saveStore, store, token } = deps;
app.post('/media/stream/direct-upload', auth, async (req, res) => {
    const accountId = cfAccountId();
    if (!accountId || !cfApiToken()) {
      return res.status(503).json({
        message: 'الخادم لم يُكوَّن لـ Cloudflare Stream. اضبط CLOUDFLARE_ACCOUNT_ID و CLOUDFLARE_API_TOKEN على Render.',
      });
    }
    try {
      const data = await cfFetchJson(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/direct_upload`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            maxDurationSeconds: 3600,
            requireSignedURLs: false,
            allowedOrigins: ['*'],
          }),
        },
      );
      const result = data.result;
      if (!result?.uploadURL || !result?.uid) {
        return res.status(502).json({ message: 'استجابة Cloudflare غير متوقعة' });
      }
      return res.json({
        uploadURL: result.uploadURL,
        uid: result.uid,
      });
    } catch (e) {
      console.error('[media/stream/direct-upload]', e.message);
      return res.status(502).json({ message: e.message || 'فشل إنشاء جلسة الرفع' });
    }
  });

app.post('/media/images/direct-upload', auth, requireSessionUser, async (req, res) => {
    const accountId = cfAccountId();
    const token = cfApiToken();
    if (!accountId || !token) {
      return res.status(503).json({
        message: 'الخادم لم يُكوَّن لـ Cloudflare Images. اضبط المتغيرات على الخادم.',
      });
    }
    try {
      // استخدم FormData المدمج مع fetch (Node 18+) — حزمة `form-data` + fetch تعطي غالباً
      // "Bad request: incomplete multipart stream" من Cloudflare (كما في سجلات Render).
      const fd = new FormData();
      fd.append('requireSignedURLs', 'false');
      const r = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/images/v2/direct_upload`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
          },
          body: fd,
        },
      );
      const data = await r.json();
      if (!r.ok || data.success === false) {
        const msg = data.errors?.map((e) => e.message).join('; ') || data.message || `HTTP ${r.status}`;
        throw new Error(msg);
      }
      const result = data.result;
      if (!result?.uploadURL || !result?.id) {
        return res.status(502).json({ message: 'استجابة Cloudflare Images غير متوقعة' });
      }
      // PH-01 closure: bind image id to authenticated owner before client uploads bytes
      if (!store.imageAssets) store.imageAssets = new Map();
      store.imageAssets.set(String(result.id), {
        ownerUserId: String(req.authUserId),
        kind: 'image',
        createdAt: new Date().toISOString(),
      });
      saveStore();
      return res.json({
        uploadURL: result.uploadURL,
        id: result.id,
      });
    } catch (e) {
      console.error('[media/images/direct-upload]', e.message);
      return res.status(502).json({ message: e.message || 'فشل إنشاء جلسة رفع الصورة' });
    }
  });

app.get('/media/stream/:videoId', auth, async (req, res) => {
    const accountId = cfAccountId();
    const { videoId } = req.params;
    if (!accountId || !cfApiToken()) {
      return res.status(503).json({ message: 'تكوين Cloudflare غير مكتمل على الخادم' });
    }
    try {
      const data = await cfFetchJson(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/${videoId}`,
        { method: 'GET' },
      );
      return res.json(data.result || data);
    } catch (e) {
      console.error('[media/stream/:videoId]', e.message);
      return res.status(502).json({ message: e.message || 'فشل جلب الفيديو' });
    }
  });
}

module.exports = { registerMediaUploadRoutes };
