'use strict';

function createServiceIndex({ store, saveStore, syncStableServiceToPlaces, geoDiscoveryApi }) {
  function indexServiceOnMap(service) {
    try {
      const result = syncStableServiceToPlaces(store, service);
      geoDiscoveryApi.bumpCache();
      return result;
    } catch (err) {
      console.error('[geo] indexServiceOnMap failed:', err && err.message ? err.message : err);
      return { ok: false, error: true };
    }
  }

  function rebuildGeoDiscoveryIndex({ persist = true } = {}) {
    try {
      const out = geoDiscoveryApi.rebuildGeoIndex();
      if (persist) saveStore();
      console.log(
        `[geo] rebuild places=${out.places} boarding=${out.boarding} other=${out.other} catalog=${out.catalog}`,
      );
      return out;
    } catch (err) {
      console.error('[geo] rebuild failed:', err && err.message ? err.message : err);
      return { ok: false };
    }
  }

  return { indexServiceOnMap, rebuildGeoDiscoveryIndex };
}

module.exports = { createServiceIndex };
