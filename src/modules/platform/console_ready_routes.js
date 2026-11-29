'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerConsoleReadyRoutes(app, deps) {
  const { adminConsoleDir, express, fs, getAuctionsPublicStatus, harajObs, path } = deps;
if (fs.existsSync(adminConsoleDir)) {
    app.use('/console', express.static(adminConsoleDir));
    app.get('/console/*', (req, res) => {
      res.sendFile(path.join(adminConsoleDir, 'index.html'));
    });
  }

app.get('/ready', (req, res) => {
    const auctions = getAuctionsPublicStatus();
    const readiness = harajObs.getReadiness({
      auctionsReady: auctions.ready,
      dbConfigured: auctions.dbConfigured,
      schemaVersion: auctions.schemaVersion,
      migrationsReady: auctions.migrationsReady,
    });
    res.status(readiness.ready ? 200 : 503).json({
      ...readiness,
      requestId: req.correlationId,
      auctions,
    });
  });
}

module.exports = { registerConsoleReadyRoutes };
