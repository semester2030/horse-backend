'use strict';

function createAdminOpsModel(ctx) {
  return async function adminOpsModel() {
    if (!ctx.domainStore) return ctx.store;
    const lists = new Set(['tripEvents', 'trackingHistory', 'trackingEvents', 'evidenceEvents']);
    const keys = ['trips', 'tripEvents', 'drivers', 'vehicles', 'bookings', 'trackingSessions', 'trackingHistory', 'trackingEvents', 'evidenceRecords', 'evidenceEvents'];
    const model = { ...ctx.store };
    for (const key of keys) {
      const rows = await ctx.domainStore.readMap(key);
      model[key] = lists.has(key) ? [...rows.values()] : rows;
    }
    return model;
  };
}

module.exports = { createAdminOpsModel };
