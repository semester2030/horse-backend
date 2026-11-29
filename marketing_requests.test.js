'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  createMarketingRequestsApi,
  ensureMarketingStore,
} = require('./marketing_requests');

describe('marketing_requests MVP', () => {
  it('ensureMarketingStore creates Map', () => {
    const store = {};
    const map = ensureMarketingStore(store);
    assert.ok(map instanceof Map);
    assert.equal(store.marketingRequests, map);
  });

  it('createMarketingRequestsApi exposes registerAppRoutes', () => {
    const api = createMarketingRequestsApi({
      store: { users: new Map(), videos: new Map(), horses: new Map(), marketingRequests: new Map(), idempotencyKeys: new Map() },
      saveStore: () => {},
      id: () => 'mkt-1',
      auth: (req, res, next) => next(),
      requireSessionUser: (req, res, next) => next(),
      identityStore: null,
    });
    assert.equal(typeof api.registerAppRoutes, 'function');
  });
});
