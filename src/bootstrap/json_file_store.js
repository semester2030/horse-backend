'use strict';

const fs = require('fs');

/**
 * JSON file load and save. create_app owns when this runs; this module owns the snapshot shape.
 * Domain, identity, and commerce stores are read at save time so their rows are not duplicated into the file.
 */
function createJsonFileStore({ store, dataFile, dataDir, getOptions, getBackends, state, ensureModerationStore }) {
  function backends() { return getBackends(); }
  function applyStoreSnapshot(data, sourceLabel) {
    if (!data || typeof data !== 'object') {
      throw new Error('ملف البيانات غير صالح');
    }
    if (data.users && typeof data.users === 'object') {
      store.users = new Map(Object.entries(data.users));
    }
    if (data.horses && typeof data.horses === 'object') {
      store.horses = new Map(Object.entries(data.horses));
    }
    if (data.favorites && typeof data.favorites === 'object') {
      store.favorites = new Map(Object.entries(data.favorites));
    }
    if (data.bookings && typeof data.bookings === 'object') {
      store.bookings = new Map(Object.entries(data.bookings));
    }
    if (data.transportRequests && typeof data.transportRequests === 'object') {
      store.transportRequests = new Map(Object.entries(data.transportRequests));
    }
    if (data.negotiations && typeof data.negotiations === 'object') {
      store.negotiations = new Map(Object.entries(data.negotiations));
    } else {
      store.negotiations = new Map();
    }
    if (data.offers && typeof data.offers === 'object') {
      store.offers = new Map(Object.entries(data.offers));
    } else {
      store.offers = new Map();
    }
    store.negotiationEvents = Array.isArray(data.negotiationEvents)
      ? data.negotiationEvents
      : [];
    if (data.trips && typeof data.trips === 'object') {
      store.trips = new Map(Object.entries(data.trips));
    } else {
      store.trips = new Map();
    }
    store.tripEvents = Array.isArray(data.tripEvents) ? data.tripEvents : [];
    if (data.drivers && typeof data.drivers === 'object') {
      store.drivers = new Map(Object.entries(data.drivers));
    } else {
      store.drivers = new Map();
    }
    if (data.vehicles && typeof data.vehicles === 'object') {
      store.vehicles = new Map(Object.entries(data.vehicles));
    } else {
      store.vehicles = new Map();
    }
    if (data.trackingSessions && typeof data.trackingSessions === 'object') {
      store.trackingSessions = new Map(Object.entries(data.trackingSessions));
    } else {
      store.trackingSessions = new Map();
    }
    store.trackingHistory = Array.isArray(data.trackingHistory)
      ? data.trackingHistory
      : [];
    store.trackingEvents = Array.isArray(data.trackingEvents)
      ? data.trackingEvents
      : [];
    if (data.evidenceRecords && typeof data.evidenceRecords === 'object') {
      store.evidenceRecords = new Map(Object.entries(data.evidenceRecords));
    } else {
      store.evidenceRecords = new Map();
    }
    store.evidenceEvents = Array.isArray(data.evidenceEvents)
      ? data.evidenceEvents
      : [];
    if (data.servicePlaces && typeof data.servicePlaces === 'object') {
      store.servicePlaces = new Map(Object.entries(data.servicePlaces));
    } else {
      store.servicePlaces = new Map();
    }
    if (data.services && typeof data.services === 'object') {
      store.services = new Map(Object.entries(data.services));
    }
    if (data.catalogItems && typeof data.catalogItems === 'object') {
      store.catalogItems = new Map(Object.entries(data.catalogItems));
    }
    if (data.carts && typeof data.carts === 'object') {
      store.carts = new Map(Object.entries(data.carts));
    }
    if (data.orders && typeof data.orders === 'object') {
      store.orders = new Map(Object.entries(data.orders));
    }
    if (data.videos && typeof data.videos === 'object') {
      store.videos = new Map(Object.entries(data.videos));
    }
    if (data.videoComments && typeof data.videoComments === 'object') {
      store.videoComments = data.videoComments;
    }
    if (Array.isArray(data.messages)) {
      store.messages = data.messages;
    } else {
      store.messages = [];
    }
    if (Array.isArray(data.contentReports)) {
      store.contentReports = data.contentReports;
    } else {
      store.contentReports = [];
    }
    if (data.accessTokens && typeof data.accessTokens === 'object') {
      store.accessTokens = new Map(
        Object.entries(data.accessTokens).map(([k, v]) => [
          k,
          typeof v === 'object' && v && v.userId
            ? { userId: String(v.userId), expiresAt: v.expiresAt || null, issuedAt: v.issuedAt || null }
            : { userId: '' },
        ]),
      );
    } else {
      store.accessTokens = new Map();
    }
    if (data.adminUsers && typeof data.adminUsers === 'object') {
      store.adminUsers = new Map(Object.entries(data.adminUsers));
    } else {
      store.adminUsers = new Map();
    }
    if (Array.isArray(data.auditEvents)) {
      store.auditEvents = data.auditEvents;
    } else {
      store.auditEvents = [];
    }
    if (data.refreshTokens && typeof data.refreshTokens === 'object') {
      store.refreshTokens = new Map(Object.entries(data.refreshTokens));
    } else if (!store.refreshTokens) {
      store.refreshTokens = new Map();
    }
    if (data.passwordResets && typeof data.passwordResets === 'object') {
      store.passwordResets = new Map(Object.entries(data.passwordResets));
    } else if (!store.passwordResets) {
      store.passwordResets = new Map();
    }
    if (data.idempotencyKeys && typeof data.idempotencyKeys === 'object') {
      store.idempotencyKeys = new Map(Object.entries(data.idempotencyKeys));
    } else {
      store.idempotencyKeys = new Map();
    }
    store.verificationOps = data.verificationOps && typeof data.verificationOps === 'object'
      ? data.verificationOps
      : { keys: {}, audits: [], notices: [] };
    if (!store.verificationOps.keys || typeof store.verificationOps.keys !== 'object') {
      store.verificationOps.keys = {};
    }
    if (data.apiMetrics && typeof data.apiMetrics === 'object') {
      store.apiMetrics = data.apiMetrics;
    }
    if (data.experts && typeof data.experts === 'object') {
      store.experts = new Map(Object.entries(data.experts));
    } else {
      store.experts = new Map();
    }
    if (data.professionalEntities && typeof data.professionalEntities === 'object') {
      store.professionalEntities = new Map(Object.entries(data.professionalEntities));
    } else {
      store.professionalEntities = new Map();
    }
    if (data.entityListingRelations && typeof data.entityListingRelations === 'object') {
      store.entityListingRelations = new Map(Object.entries(data.entityListingRelations));
    } else {
      store.entityListingRelations = new Map();
    }
    if (data.entityWeeklyCollections && typeof data.entityWeeklyCollections === 'object') {
      store.entityWeeklyCollections = new Map(Object.entries(data.entityWeeklyCollections));
    } else {
      store.entityWeeklyCollections = new Map();
    }
    if (data.imageAssets && typeof data.imageAssets === 'object') {
      store.imageAssets = new Map(Object.entries(data.imageAssets));
    } else {
      store.imageAssets = new Map();
    }
    if (data.celebrityProofAssets && typeof data.celebrityProofAssets === 'object') {
      store.celebrityProofAssets = new Map(Object.entries(data.celebrityProofAssets));
    } else {
      store.celebrityProofAssets = new Map();
    }
    if (data.marketingRequests && typeof data.marketingRequests === 'object') {
      store.marketingRequests = new Map(Object.entries(data.marketingRequests));
    } else {
      store.marketingRequests = new Map();
    }
    store.celebrityOperatorAudit = Array.isArray(data.celebrityOperatorAudit)
      ? data.celebrityOperatorAudit
      : [];
    if (data.expertRequests && typeof data.expertRequests === 'object') {
      store.expertRequests = new Map(Object.entries(data.expertRequests));
    } else {
      store.expertRequests = new Map();
    }
    if (data.expertRatings && typeof data.expertRatings === 'object') {
      store.expertRatings = new Map(Object.entries(data.expertRatings));
    } else {
      store.expertRatings = new Map();
    }
    if (data.contactLeads && typeof data.contactLeads === 'object') {
      store.contactLeads = new Map(Object.entries(data.contactLeads));
    } else if (!store.contactLeads) {
      store.contactLeads = new Map();
    }
    if (data.storeOfferAttempts && typeof data.storeOfferAttempts === 'object') {
      store.storeOfferAttempts = new Map(Object.entries(data.storeOfferAttempts));
    }
    if (data.checkoutAttempts && typeof data.checkoutAttempts === 'object') {
      store.checkoutAttempts = new Map(Object.entries(data.checkoutAttempts));
    }
    if (data.cartMutations && typeof data.cartMutations === 'object') {
      store.cartMutations = new Map(Object.entries(data.cartMutations));
    }
    ensureModerationStore(store);
    const catalogN = store.catalogItems.size;
    const videoN = store.videos.size;
    console.log(
      `[store] محمّل من ${sourceLabel}: ${store.users.size} مستخدم، ${store.horses.size} خيل، ${catalogN} كتالوج، ${videoN} فيديو`,
    );
  }

  function loadStore() {
    state.storeLoadFailed = false;
    try {
      if (!fs.existsSync(dataFile)) return;
      const raw = fs.readFileSync(dataFile, 'utf8');
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        state.storeLoadFailed = true;
        console.error('[store] JSON تالف — لن يُستبدل الملف:', e.message);
        return;
      }
      applyStoreSnapshot(parsed, dataFile);
    } catch (e) {
      state.storeLoadFailed = true;
      console.error('[store] فشل القراءة — لن يُستبدل الملف:', e.message);
    }
  }

  function persistFailure(e) {
    const err = new Error(e && e.message ? e.message : 'تعذر حفظ البيانات');
    err.code = e && e.code === 'STORE_LOAD_FAILED' ? 'STORE_LOAD_FAILED' : 'STORE_PERSIST_FAILED';
    return err;
  }

  function saveStore() {
    if (state.storeLoadFailed || state.commerceHydrateFailed) {
      const err = new Error('رفض الحفظ: فشلت القراءة أو الترحيل ولن يُستبدل الملف');
      err.code = 'STORE_LOAD_FAILED';
      throw err;
    }
    try {
      if (typeof getOptions().beforePersist === 'function') getOptions().beforePersist();
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      const data = {
        users: Object.fromEntries(store.users),
        horses: Object.fromEntries(store.horses),
        favorites: Object.fromEntries(store.favorites),
        bookings: Object.fromEntries(store.bookings),
        transportRequests: Object.fromEntries(store.transportRequests || []),
        negotiations: Object.fromEntries(store.negotiations || []),
        offers: Object.fromEntries(store.offers || []),
        negotiationEvents: store.negotiationEvents || [],
        trips: Object.fromEntries(store.trips || []),
        tripEvents: store.tripEvents || [],
        drivers: Object.fromEntries(store.drivers || []),
        vehicles: Object.fromEntries(store.vehicles || []),
        trackingSessions: Object.fromEntries(store.trackingSessions || []),
        trackingHistory: store.trackingHistory || [],
        trackingEvents: store.trackingEvents || [],
        evidenceRecords: Object.fromEntries(store.evidenceRecords || []),
        evidenceEvents: store.evidenceEvents || [],
        servicePlaces: Object.fromEntries(store.servicePlaces || []),
        services: Object.fromEntries(store.services),
        catalogItems: Object.fromEntries(store.catalogItems),
        carts: Object.fromEntries(store.carts),
        orders: Object.fromEntries(store.orders),
        videos: Object.fromEntries(store.videos),
        videoComments: store.videoComments,
        messages: store.messages,
        accessTokens: Object.fromEntries(store.accessTokens),
        refreshTokens: Object.fromEntries(store.refreshTokens || []),
        passwordResets: Object.fromEntries(store.passwordResets || []),
        adminUsers: Object.fromEntries(store.adminUsers),
        auditEvents: store.auditEvents,
        idempotencyKeys: Object.fromEntries(store.idempotencyKeys || []),
        verificationOps: store.verificationOps || { keys: {}, audits: [], notices: [] },
        apiMetrics: store.apiMetrics,
        contentReports: store.contentReports,
        experts: Object.fromEntries(store.experts),
        expertRequests: Object.fromEntries(store.expertRequests),
        expertRatings: Object.fromEntries(store.expertRatings),
        professionalEntities: Object.fromEntries(store.professionalEntities || []),
        entityListingRelations: Object.fromEntries(store.entityListingRelations || []),
        entityWeeklyCollections: Object.fromEntries(store.entityWeeklyCollections || []),
        imageAssets: Object.fromEntries(store.imageAssets || []),
        celebrityProofAssets: Object.fromEntries(store.celebrityProofAssets || []),
        marketingRequests: Object.fromEntries(store.marketingRequests || []),
        celebrityOperatorAudit: store.celebrityOperatorAudit || [],
        contactLeads: Object.fromEntries(store.contactLeads || []),
        storeOfferAttempts: Object.fromEntries(store.storeOfferAttempts || []),
        checkoutAttempts: Object.fromEntries(store.checkoutAttempts || []),
        cartMutations: Object.fromEntries(store.cartMutations || []),
      };
      if (backends().commerceStore) {
        delete data.carts;
        delete data.orders;
        delete data.catalogItems;
        delete data.checkoutAttempts;
      }
      if (backends().identityStore) {
        delete data.users;
        delete data.accessTokens;
        delete data.adminUsers;
      }
      if (backends().domainStore) {
        for (const key of backends().domainStore.collectionKeys()) delete data[key];
      }
      const tmp = `${dataFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, dataFile);
      state.storeGeneration += 1;
    } catch (e) {
      if (e && (e.code === 'STORE_LOAD_FAILED' || e.code === 'STORE_PERSIST_FAILED')) throw e;
      throw persistFailure(e);
    }
  }

  function saveStoreAuxiliary() {
    try {
      saveStore();
      return { ok: true };
    } catch (err) {
      console.error('[store] حفظ مساند بعد اعتماد القاعدة:', err && err.message ? err.message : err);
      return { ok: false };
    }
  }
  return { applyStoreSnapshot, loadStore, saveStore, saveStoreAuxiliary };
}

module.exports = { createJsonFileStore };
