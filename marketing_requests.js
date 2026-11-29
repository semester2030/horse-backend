'use strict';

/**
 * طلبات التسويق (MarketingRequest) — MVP لمسار «اطلب تسويق»
 * حالات: submitted → accepted | declined | cancelled
 * الملاحظة الخاصة لا تُعرض للعامة.
 */

const OPEN_STATUSES = new Set(['submitted', 'under_review']);
const TERMINAL = new Set(['accepted', 'declined', 'cancelled']);

function ensureMarketingStore(store) {
  if (!store.marketingRequests || !(store.marketingRequests instanceof Map)) {
    store.marketingRequests = new Map();
  }
  return store.marketingRequests;
}

function publicPartyView(row, { viewerUserId, includePrivateNote } = {}) {
  if (!row) return null;
  const viewer = String(viewerUserId || '');
  const isParty =
    viewer &&
    (viewer === String(row.ownerUserId) || viewer === String(row.celebrityUserId));
  const noteOk = includePrivateNote === true || isParty;
  return {
    id: row.id,
    status: row.status,
    ownerUserId: row.ownerUserId,
    celebrityUserId: row.celebrityUserId,
    celebrityDisplayName: row.celebrityDisplayName || null,
    ownerDisplayName: row.ownerDisplayName || null,
    sourceListingId: row.sourceListingId || null,
    sourceListingTitle: row.sourceListingTitle || null,
    title: row.title || null,
    privateNote: noteOk ? row.privateNote || null : undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    decidedAt: row.decidedAt || null,
  };
}

function createMarketingRequestsApi({
  store,
  saveStore,
  id,
  auth,
  requireSessionUser,
  identityStore,
}) {
  async function loadUser(userId) {
    if (identityStore && typeof identityStore.readUser === 'function') {
      try {
        const row = await identityStore.readUser(userId);
        if (row?.user) return row.user;
        if (row && row.id) return row;
      } catch (_) { /* fall through */ }
    }
    return store.users.get(String(userId)) || null;
  }

  function findVideoOwnedBy(ownerId, listingId) {
    const vid = store.videos?.get(String(listingId));
    if (vid) {
      const oid = String(vid.userId || vid.ownerId || vid.sellerId || '');
      if (oid === String(ownerId)) return vid;
    }
    const horse = store.horses?.get(String(listingId));
    if (horse) {
      const oid = String(horse.userId || horse.ownerId || horse.sellerId || '');
      if (oid === String(ownerId)) return horse;
    }
    return null;
  }

  function registerAppRoutes(app) {
    app.post('/marketing-requests', auth, requireSessionUser, async (req, res, next) => {
      try {
        const ownerId = String(req.authUserId);
        const celebrityUserId = String(req.body?.celebrityUserId || '').trim();
        if (!celebrityUserId) {
          return res.status(400).json({ message: 'celebrityUserId مطلوب' });
        }
        if (celebrityUserId === ownerId) {
          return res.status(400).json({ message: 'لا يمكن طلب التسويق من حسابك نفسه' });
        }

        const celebrity = await loadUser(celebrityUserId);
        if (!celebrity || celebrity.celebrityStatus !== 'approved') {
          return res.status(404).json({ message: 'المشهور غير موجود أو غير معتمد' });
        }

        const sourceListingId = String(req.body?.sourceListingId || '').trim() || null;
        let sourceListingTitle = null;
        if (sourceListingId) {
          const owned = findVideoOwnedBy(ownerId, sourceListingId);
          if (!owned) {
            return res.status(403).json({
              message: 'العرض المختار ليس ملكك',
              code: 'LISTING_NOT_OWNED',
            });
          }
          sourceListingTitle =
            owned.title || owned.name || owned.horseName || sourceListingId;
        }

        const title = String(req.body?.title || sourceListingTitle || 'طلب تسويق').trim().slice(0, 120);
        const privateNote = String(req.body?.privateNote || '').trim().slice(0, 2000) || null;

        const idemRaw = String(
          req.get('Idempotency-Key') || req.body?.idempotencyKey || '',
        ).trim();
        const map = ensureMarketingStore(store);
        if (idemRaw) {
          const idemKey = `mkt:${ownerId}:${idemRaw}`;
          if (!store.idempotencyKeys) store.idempotencyKeys = new Map();
          const prev = store.idempotencyKeys.get(idemKey);
          if (prev?.response) {
            return res.status(prev.status || 201).json(prev.response);
          }
        }

        // منع تكرار مفتوح لنفس المالك+مشهور+عرض
        for (const row of map.values()) {
          if (
            String(row.ownerUserId) === ownerId &&
            String(row.celebrityUserId) === celebrityUserId &&
            String(row.sourceListingId || '') === String(sourceListingId || '') &&
            OPEN_STATUSES.has(row.status)
          ) {
            return res.status(409).json({
              message: 'لديك طلب مفتوح لهذا المشهور والعرض',
              code: 'DUPLICATE_OPEN_REQUEST',
              request: publicPartyView(row, { viewerUserId: ownerId }),
            });
          }
        }

        const owner = await loadUser(ownerId);
        const now = new Date().toISOString();
        const row = {
          id: id(),
          status: 'submitted',
          ownerUserId: ownerId,
          ownerDisplayName: owner?.name || null,
          celebrityUserId,
          celebrityDisplayName:
            celebrity.celebrityApplication?.displayName || celebrity.name || null,
          sourceListingId,
          sourceListingTitle,
          title,
          privateNote,
          createdAt: now,
          updatedAt: now,
          decidedAt: null,
        };
        map.set(row.id, row);
        const response = publicPartyView(row, { viewerUserId: ownerId });
        if (idemRaw) {
          const idemKey = `mkt:${ownerId}:${idemRaw}`;
          store.idempotencyKeys.set(idemKey, { status: 201, response, at: now });
        }
        saveStore();
        return res.status(201).json(response);
      } catch (err) {
        next(err);
      }
    });

    app.get('/marketing-requests/mine', auth, requireSessionUser, async (req, res, next) => {
      try {
        const ownerId = String(req.authUserId);
        const map = ensureMarketingStore(store);
        const items = [...map.values()]
          .filter((r) => String(r.ownerUserId) === ownerId)
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .map((r) => publicPartyView(r, { viewerUserId: ownerId }));
        res.json({ items, total: items.length });
      } catch (err) {
        next(err);
      }
    });

    app.get('/marketing-requests/inbox', auth, requireSessionUser, async (req, res, next) => {
      try {
        const celebId = String(req.authUserId);
        const me = await loadUser(celebId);
        if (!me || me.celebrityStatus !== 'approved') {
          return res.status(403).json({ message: 'صندوق الوارد للمشاهير المعتمدين فقط' });
        }
        const map = ensureMarketingStore(store);
        const items = [...map.values()]
          .filter((r) => String(r.celebrityUserId) === celebId)
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .map((r) => publicPartyView(r, { viewerUserId: celebId }));
        res.json({ items, total: items.length });
      } catch (err) {
        next(err);
      }
    });

    app.get('/marketing-requests/:id', auth, requireSessionUser, async (req, res, next) => {
      try {
        const map = ensureMarketingStore(store);
        const row = map.get(String(req.params.id));
        if (!row) return res.status(404).json({ message: 'الطلب غير موجود' });
        const viewer = String(req.authUserId);
        if (
          viewer !== String(row.ownerUserId) &&
          viewer !== String(row.celebrityUserId)
        ) {
          return res.status(403).json({ message: 'غير مصرح' });
        }
        res.json(publicPartyView(row, { viewerUserId: viewer }));
      } catch (err) {
        next(err);
      }
    });

    async function transition(req, res, next, { to, actor }) {
      try {
        const map = ensureMarketingStore(store);
        const row = map.get(String(req.params.id));
        if (!row) return res.status(404).json({ message: 'الطلب غير موجود' });
        const viewer = String(req.authUserId);
        if (actor === 'owner' && viewer !== String(row.ownerUserId)) {
          return res.status(403).json({ message: 'مالك الطلب فقط' });
        }
        if (actor === 'celebrity' && viewer !== String(row.celebrityUserId)) {
          return res.status(403).json({ message: 'المشهور المستلم فقط' });
        }
        if (TERMINAL.has(row.status)) {
          return res.status(409).json({ message: 'الطلب مغلق ولا يمكن تغييره', status: row.status });
        }
        if (!OPEN_STATUSES.has(row.status) && row.status !== 'submitted') {
          return res.status(409).json({ message: 'حالة غير صالحة للانتقال' });
        }
        if (to === 'cancelled' && row.status !== 'submitted' && row.status !== 'under_review') {
          return res.status(409).json({ message: 'لا يمكن الإلغاء بعد القرار' });
        }
        const now = new Date().toISOString();
        row.status = to;
        row.updatedAt = now;
        if (to === 'accepted' || to === 'declined' || to === 'cancelled') {
          row.decidedAt = now;
        }
        map.set(row.id, row);
        saveStore();
        res.json(publicPartyView(row, { viewerUserId: viewer }));
      } catch (err) {
        next(err);
      }
    }

    app.post('/marketing-requests/:id/cancel', auth, requireSessionUser, (req, res, next) =>
      transition(req, res, next, { to: 'cancelled', actor: 'owner' }),
    );
    app.post('/marketing-requests/:id/accept', auth, requireSessionUser, (req, res, next) =>
      transition(req, res, next, { to: 'accepted', actor: 'celebrity' }),
    );
    app.post('/marketing-requests/:id/decline', auth, requireSessionUser, (req, res, next) =>
      transition(req, res, next, { to: 'declined', actor: 'celebrity' }),
    );
  }

  return { registerAppRoutes, ensureMarketingStore, publicPartyView };
}

module.exports = {
  createMarketingRequestsApi,
  ensureMarketingStore,
  publicPartyView,
  OPEN_STATUSES,
};
