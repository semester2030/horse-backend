'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerStreamCustomerRoutes(app, deps) {
  const {  } = deps;
app.get('/media/public/stream-customer-hash', (req, res) => {
    const h =
      (process.env.CLOUDFLARE_STREAM_CUSTOMER_HASH ||
        process.env.CLOUDFLARE_CUSTOMER_HASH ||
        '').trim();
    if (!h) {
      return res.status(404).json({
        message:
          'CLOUDFLARE_STREAM_CUSTOMER_HASH غير مُعرّف على الخادم — من لوحة Cloudflare Stream انسخ الجزء بعد customer- من أي رابط تشغيل.',
      });
    }
    res.json({ customerHash: h });
  });
}

module.exports = { registerStreamCustomerRoutes };
