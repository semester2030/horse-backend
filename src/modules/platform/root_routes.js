'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerRootRoutes(app, deps) {
  const { PORT } = deps;
app.get('/', (req, res) => {
    res.json({ ok: true, message: 'باك اند العاديات - يعمل', port: PORT });
  });
}

module.exports = { registerRootRoutes };
