'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerFavoriteRoutes(app, deps) {
  const { auth, domainStore, readHorseIdItem, readHorseIdList, requireFavoritesOwner, requireSessionUser, saveStore, store } = deps;
app.get('/favorites/:userId', auth, requireSessionUser, requireFavoritesOwner, async (req, res, next) => {
    try {
      const row = domainStore ? await domainStore.getDoc('favorites', req.params.userId) : null;
      const fav = domainStore
        ? (row && row.payload) || { horseIds: [] }
        : store.favorites.get(req.params.userId) || { horseIds: [] };
      res.json({ horseIds: fav.horseIds || [], horse_ids: fav.horseIds || [] });
    } catch (err) {
      next(err);
    }
  });

app.patch('/favorites/:userId', auth, requireSessionUser, requireFavoritesOwner, async (req, res, next) => {
    try {
      const { userId } = req.params;
      const parsed = readHorseIdList(req.body);
      if (!parsed.ok) {
        return res.status(parsed.status).json({ message: parsed.message, code: 'INVALID_FAVORITES' });
      }
      const fav = { userId, horseIds: parsed.horseIds, updatedAt: new Date().toISOString() };
      if (domainStore) {
        await domainStore.withUnit(['favorites'], (local) => {
          local.favorites.set(userId, fav);
        }, { lock: `favorites:${userId}` });
      } else {
        store.favorites.set(userId, fav);
        saveStore();
      }
      res.json({ horseIds: parsed.horseIds });
    } catch (err) {
      next(err);
    }
  });

app.post('/favorites/:userId/items', auth, requireSessionUser, requireFavoritesOwner, async (req, res, next) => {
    try {
      const { userId } = req.params;
      const parsed = readHorseIdItem(req.body);
      if (!parsed.ok) {
        return res.status(parsed.status).json({ message: parsed.message, code: 'INVALID_FAVORITES' });
      }
      let horseIds;
      if (domainStore) {
        const saved = await domainStore.withUnit(['favorites'], (local) => {
          const fav = local.favorites.get(userId) || { horseIds: [] };
          if (fav.horseIds != null && !Array.isArray(fav.horseIds)) {
            const err = new Error('حالة المفضلة المخزنة ليست قائمة');
            err.status = 400;
            err.code = 'INVALID_FAVORITES_STATE';
            throw err;
          }
          const nextIds = [...(fav.horseIds || [])];
          if (!nextIds.includes(parsed.horseId)) nextIds.push(parsed.horseId);
          local.favorites.set(userId, { userId, horseIds: nextIds, updatedAt: new Date().toISOString() });
          return nextIds;
        }, { lock: `favorites:${userId}` });
        horseIds = saved;
      } else {
        const fav = store.favorites.get(userId) || { horseIds: [] };
        if (fav.horseIds != null && !Array.isArray(fav.horseIds)) {
          return res.status(400).json({
            message: 'حالة المفضلة المخزنة ليست قائمة',
            code: 'INVALID_FAVORITES_STATE',
          });
        }
        horseIds = [...(fav.horseIds || [])];
        if (!horseIds.includes(parsed.horseId)) horseIds.push(parsed.horseId);
        store.favorites.set(userId, { userId, horseIds, updatedAt: new Date().toISOString() });
        saveStore();
      }
      res.status(201).json({ horseIds });
    } catch (err) {
      next(err);
    }
  });

app.delete('/favorites/:userId/items/:horseId', auth, requireSessionUser, requireFavoritesOwner, async (req, res, next) => {
    try {
      const { userId, horseId } = req.params;
      let horseIds;
      if (domainStore) {
        horseIds = await domainStore.withUnit(['favorites'], (local) => {
          const fav = local.favorites.get(userId) || { horseIds: [] };
          const nextIds = (fav.horseIds || []).filter((item) => item !== horseId);
          local.favorites.set(userId, { userId, horseIds: nextIds, updatedAt: new Date().toISOString() });
          return nextIds;
        }, { lock: `favorites:${userId}` });
      } else {
        const fav = store.favorites.get(userId) || { horseIds: [] };
        horseIds = (fav.horseIds || []).filter((item) => item !== horseId);
        store.favorites.set(userId, { userId, horseIds, updatedAt: new Date().toISOString() });
        saveStore();
      }
      res.json({ horseIds });
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerFavoriteRoutes };
