'use strict';

const path = require('path');

function createStorageLifecycle(deps) {
  const {
    fs,
    dataDir,
    dataFile,
    legacyDataFile,
    persistentDataDir,
    verificationDir,
    store,
    fileState,
    getOptions,
    getCommerceStore,
    getIdentityStore,
    getDomainStore,
    newId,
    saveStore,
    loadStore,
    otpCodes,
    setupTokens,
  } = deps;

  function isPersistentProductionStorage() {
    return path.resolve(dataDir) === path.resolve(persistentDataDir);
  }

  function storagePersistenceStatus() {
    const inProduction = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    const persistent = isPersistentProductionStorage();
    return {
      dataDir,
      dataFile,
      dataFileExists: fs.existsSync(dataFile),
      persistent,
      inProduction,
      warning: inProduction && !persistent
        ? 'البيانات تُحفظ في مسار مؤقت — كل نشر جديد يمسح المستخدمين والفيديوهات. فعّل DATA_DIR=/var/data وقرصاً دائماً على Render (خطة Starter).'
        : null,
    };
  }

  function ensureDataMigrated() {
    if (fs.existsSync(dataFile)) return;
    if (path.resolve(dataFile) === path.resolve(legacyDataFile)) return;
    if (!fs.existsSync(legacyDataFile)) return;
    try {
      if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
      fs.copyFileSync(legacyDataFile, dataFile);
      console.log(`[store] نسخ البيانات: ${legacyDataFile} → ${dataFile}`);
    } catch (e) {
      console.warn('[store] تعذر نسخ البيانات القديمة:', e.message);
    }
  }

  let domainImported = null;
  function ensureDomainReady() {
    const domainStore = getDomainStore();
    if (!domainStore) return Promise.resolve();
    if (!domainImported) {
      domainImported = domainStore.ready()
        .then(() => domainStore.importFromMemory(store))
        .catch((err) => {
          domainImported = null;
          throw err;
        });
    }
    return domainImported;
  }

  let commerceHydrated = null;
  function ensureCommerceHydrated() {
    const commerceStore = getCommerceStore();
    if (!commerceStore) return Promise.resolve();
    if (!commerceHydrated) {
      commerceHydrated = (async () => {
        await commerceStore.ready();
        const before = await commerceStore.counts();
        if (before.catalog === 0 && store.catalogItems.size > 0) {
          try {
            await commerceStore.importFromStore(store);
          } catch (e) {
            fileState.commerceHydrateFailed = true;
            throw e;
          }
        }
        const snap = await commerceStore.loadAll();
        store.catalogItems = snap.catalogItems;
        store.carts = snap.carts;
        store.orders = snap.orders;
        store.checkoutAttempts = snap.checkoutAttempts;
      })().catch((e) => {
        commerceHydrated = null;
        throw e;
      });
    }
    return commerceHydrated;
  }

  let identityReady = null;
  function ensureIdentityReady() {
    const identityStore = getIdentityStore();
    const options = getOptions();
    if (!identityStore) return Promise.resolve();
    if (!identityReady) {
      identityReady = (async () => {
        await identityStore.ready();
        const imported = await identityStore.importFromMemory(store);
        if (!imported || imported.status !== 'complete') {
          const err = new Error('ترحيل الهوية غير مكتمل');
          err.status = 503;
          err.code = 'IDENTITY_IMPORT_INCOMPLETE';
          throw err;
        }
        const after = await identityStore.counts();
        if (options.seedAdmin) {
          const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
          const password = String(process.env.ADMIN_PASSWORD || '').trim();
          if (!email || !password) {
            if (after.admins === 0) {
              console.warn('[admin] تخطي تهيئة المدير: عند PostgreSQL يلزم ADMIN_EMAIL وADMIN_PASSWORD، بلا كلمة افتراضية');
            }
          } else {
            const { hashPassword } = require('../../admin/auth');
            const { permissionsForRole, ADMIN_ROLES } = require('../../admin/permissions');
            const { salt, hash } = hashPassword(password);
            const now = new Date().toISOString();
            const existing = await identityStore.findAdminByEmail(email);
            if (existing && existing.admin) {
              const admin = {
                ...existing.admin,
                passwordSalt: salt,
                passwordHash: hash,
                active: true,
                updatedAt: now,
              };
              await identityStore.saveAdmin(admin, existing.version);
              console.log(`[admin] تم مزامنة كلمة مرور المدير من البيئة (PostgreSQL): ${email}`);
            } else if (after.admins === 0) {
              await identityStore.bootstrapAdmin({
                id: newId(),
                email,
                name: 'مدير النظام',
                role: ADMIN_ROLES.super_admin,
                permissions: permissionsForRole(ADMIN_ROLES.super_admin),
                passwordSalt: salt,
                passwordHash: hash,
                active: true,
                createdAt: now,
                updatedAt: now,
              });
              console.log(`[admin] تم إنشاء مدير من البيئة (PostgreSQL): ${email}`);
            }
          }
        }
        const { resumePendingDeletions } = require('../../account_lifecycle');
        const domainStore = getDomainStore();
        if (domainStore) await ensureDomainReady();
        await resumePendingDeletions({
          store,
          saveStore,
          loadStore,
          identityStore,
          commerceStore: getCommerceStore(),
          domainStore,
          otpCodes,
          setupTokens,
          verificationDir,
        });
      })().catch((err) => {
        identityReady = null;
        throw err;
      });
    }
    return identityReady;
  }

  return {
    storagePersistenceStatus,
    ensureDataMigrated,
    ensureDomainReady,
    ensureCommerceHydrated,
    ensureIdentityReady,
    resetCommerceHydration() {
      commerceHydrated = null;
    },
  };
}

module.exports = { createStorageLifecycle };
