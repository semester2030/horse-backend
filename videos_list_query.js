'use strict';

/**
 * Pure helpers for GET /videos scope + pagination.
 * Keeps store browsing isolation off the hot path of ad-hoc client filtering.
 */

function videoOwnerId(video) {
  return String(video?.userId || video?.ownerId || '').trim();
}

/**
 * Restrict list to a single merchant/store owner (store-scoped feed).
 * Identity is userId/ownerId — never displayName.
 */
function filterVideosByOwner(list, ownerId) {
  const oid = ownerId != null ? String(ownerId).trim() : '';
  if (!oid) return list;
  return list.filter((v) => videoOwnerId(v) === oid);
}

/**
 * Slice with offset/limit. Returns page metadata for headers/clients.
 * When limit is absent/invalid, returns the full list (legacy behaviour).
 */
function paginateList(list, { limit, offset } = {}) {
  const { interpretListLimit, interpretListOffset, applyListWindow } = require('./src/shared/input_limits');
  const limitInfo = interpretListLimit(limit);
  const offsetInfo = interpretListOffset(offset);
  if (limitInfo.kind === 'invalid' || offsetInfo.kind === 'invalid') {
    return {
      items: [],
      total: Array.isArray(list) ? list.length : 0,
      offset: 0,
      limit: null,
      hasMore: false,
      invalid: true,
    };
  }
  return applyListWindow(list, limitInfo, offsetInfo);
}

module.exports = {
  videoOwnerId,
  filterVideosByOwner,
  paginateList,
};
