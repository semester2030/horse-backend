'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resolveServicePublishFields } = require('./service_publish_policy');

describe('service publish policy — developer review exemption', () => {
  const prevPhones = process.env.PRIVILEGED_PHONES;

  before(() => {
    process.env.PRIVILEGED_PHONES = '+966500000001';
  });

  after(() => {
    if (prevPhones == null) delete process.env.PRIVILEGED_PHONES;
    else process.env.PRIVILEGED_PHONES = prevPhones;
  });

  it('approves immediately for privileged developer phone', () => {
    const fields = resolveServicePublishFields(
      { phone: '0500000001', countryCode: 'SA' },
      { status: 'pending' },
    );
    assert.equal(fields.status, 'approved');
    assert.equal(fields.reviewStatus, 'approved');
    assert.equal(fields.reviewBypass, 'developer');
    assert.ok(fields.approvedAt);
  });

  it('approves non-privileged create when no admin service queue exists', () => {
    const fields = resolveServicePublishFields(
      { phone: '0501111111', countryCode: 'SA' },
      { status: 'pending' },
    );
    assert.equal(fields.status, 'approved');
    assert.equal(fields.reviewStatus, 'approved');
    assert.equal(fields.reviewBypass, undefined);
  });
});
