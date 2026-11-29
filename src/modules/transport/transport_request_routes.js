'use strict';

function registerTransportRequestRoutes(app, deps) {
  const { auth, domainStore, id, identityStore, requireSessionUser, store, transportRequestsApi, saveStore } = deps;

  app.post('/transport-requests', auth, requireSessionUser, async (req, res, next) => {
    try {
      const outcome = await transportRequestsApi.commitTransportRequest({
        store,
        domainStore,
        userId: req.authUserId,
        body: req.body,
        idFn: id,
        nowIso: new Date().toISOString(),
        saveStore,
      });
      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      next(err);
    }
  });

  app.get('/transport-requests/:requestId', auth, requireSessionUser, async (req, res, next) => {
    try {
      const owned = await transportRequestsApi.readOwnedTransportRequest({
        store,
        domainStore,
        requestId: req.params.requestId,
        userId: req.authUserId,
      });
      if (owned.status) return res.status(owned.status).json({ message: owned.message });
      res.json(owned.request);
    } catch (err) {
      next(err);
    }
  });

  app.get('/transport-requests/:requestId/providers', auth, requireSessionUser, async (req, res, next) => {
    try {
      const owned = await transportRequestsApi.readOwnedTransportRequest({
        store,
        domainStore,
        requestId: req.params.requestId,
        userId: req.authUserId,
      });
      if (owned.status) return res.status(owned.status).json({ message: owned.message });
      let usersById = null;
      if (identityStore) {
        const rows = await identityStore.listUsers();
        usersById = new Map(rows.map((row) => [String(row.user.id), row.user]));
      }
      const view = domainStore
        ? { ...store, services: await domainStore.readMap('services') }
        : store;
      res.json(transportRequestsApi.listProvidersForRequest(view, owned.request, usersById));
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerTransportRequestRoutes };
