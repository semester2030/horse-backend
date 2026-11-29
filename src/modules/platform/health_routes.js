'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerHealthRoutes(app, deps) {
  const { ENABLE_AUCTIONS, commerceStore, getAuctionsPublicStatus, harajObs, isProductionEnv, otpDev, smsOtp, storagePersistenceStatus, store } = deps;
app.get('/health', (req, res) => {
    const persistenceInfo = storagePersistenceStatus();
    const payload = {
      ok: true,
      storage: {
        ...persistenceInfo,
        users: store.users.size,
        horses: store.horses.size,
        catalogItems: store.catalogItems.size,
        videos: store.videos.size,
      },
      sms: {
        configured: smsOtp.status().configured,
        provider: smsOtp.status().provider || null,
      },
      deployment: {
        singleInstanceRequired: true,
        reason:
          'JSON file store + in-process locks/rate-limits are not multi-instance safe. Do not claim HA readiness.',
        haReady: false,
        commerceCheckout: commerceStore ? 'postgresql' : 'store.json',
      },
      auctions: {
        ...getAuctionsPublicStatus(),
        // ENABLE_AUCTIONS mirrored for health isolation tests
        featureFlag: ENABLE_AUCTIONS,
      },
    };
    if (!isProductionEnv()) {
      payload.otpDev = otpDev.status();
      payload.smsDetail = smsOtp.status();
    }
    payload.liveness = true;
    payload.readiness = harajObs.getReadiness({
      auctionsReady: payload.auctions?.ready,
      dbConfigured: payload.auctions?.dbConfigured,
      schemaVersion: payload.auctions?.schemaVersion,
      migrationsReady: payload.auctions?.migrationsReady,
    });
    payload.version = harajObs.deployedVersion();
    payload.requestId = req.correlationId;
    res.json(payload);
  });
}

module.exports = { registerHealthRoutes };
