'use strict';

function createUserRecord({ store, getIdentityStore }) {
  async function userRecord(userId) {
    if (!userId) return null;
    const identityStore = getIdentityStore();
    if (identityStore) {
      const row = await identityStore.getUser(userId);
      return row ? row.user : null;
    }
    return store.users.get(String(userId)) || null;
  }
  return { userRecord };
}

module.exports = { createUserRecord };
