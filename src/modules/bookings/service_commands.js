'use strict';

const { mergeServiceProducts } = require('../../storage/domain_http');
const { resolveServicePublishFields } = require('../../../service_publish_policy');

async function createServiceRecord(ctx) {
  const {
    store,
    domainStore,
    user,
    userId,
    body,
    newId,
    saveStore,
    roles,
    detailMedia,
    matchingEngine,
    geoDiscoveryApi,
  } = ctx;
  const serviceType = String(body?.type || body?.serviceType || '').trim();
  const denied = roles.assertServiceCreate(user, serviceType);
  if (denied) return { status: 403, body: { message: denied } };
  const verifyErr = roles.assertMerchantVerified(user);
  if (verifyErr) return { status: 403, body: { message: verifyErr } };
  const mediaApplied = detailMedia.applyDetailMediaToBody(body || {}, { maxItems: 15 });
  if (!mediaApplied.ok) return { status: 400, body: { message: mediaApplied.message } };
  const nextBody = { ...mediaApplied.body };
  if (serviceType === 'transportation') {
    const species = matchingEngine.normalizeApplicableSpecies(nextBody.applicableSpecies);
    if (species.length === 0) {
      return {
        status: 400,
        body: { message: 'يجب تحديد نوع واحد على الأقل من الأنواع المنقولة (خيل / إبل / صقور)' },
      };
    }
    nextBody.applicableSpecies = species;
  }
  const publish = resolveServicePublishFields(user, nextBody);
  Object.assign(nextBody, publish);
  if (publish.reviewBypass === 'developer') {
    delete nextBody.pendingReview;
  }
  const serviceId = newId();
  const service = {
    ...nextBody,
    id: serviceId,
    type: serviceType || nextBody?.type,
    providerId: userId,
    createdAt: publish.approvedAt || new Date().toISOString(),
  };
  if (domainStore) {
    await domainStore.withUnit(['services'], (local) => {
      if (local.services.has(serviceId)) {
        const err = new Error('معرّف الخدمة موجود');
        err.status = 409;
        err.code = 'SERVICE_ID_CONFLICT';
        throw err;
      }
      local.services.set(serviceId, service);
    }, { lock: `service:${serviceId}` });
  } else {
    store.services.set(serviceId, service);
    saveStore();
  }
  const geo = await geoDiscoveryApi.indexService(service);
  return { status: 201, body: { ...service, geoIndexed: Boolean(geo && geo.ok) } };
}

async function patchServiceRecord(ctx) {
  const {
    store,
    domainStore,
    userId,
    serviceId,
    body,
    saveStore,
    detailMedia,
    matchingEngine,
    geoDiscoveryApi,
  } = ctx;
  const mediaApplied = detailMedia.applyDetailMediaToBody(body || {}, { maxItems: 15 });
  if (!mediaApplied.ok) return { status: 400, body: { message: mediaApplied.message } };
  const applyPatch = (existing) => {
    if (!existing) return { missing: true };
    if (String(existing.providerId || '') !== userId) return { forbidden: true };
    const products = Array.isArray(mediaApplied.body.products)
      ? mergeServiceProducts(existing.products, mediaApplied.body.products)
      : existing.products;
    const updated = {
      ...existing,
      ...mediaApplied.body,
      id: serviceId,
      providerId: existing.providerId,
      products,
      updatedAt: new Date().toISOString(),
    };
    const effectiveType = String(updated.type || existing.type || '').trim();
    if (effectiveType === 'transportation') {
      if (Object.prototype.hasOwnProperty.call(mediaApplied.body, 'applicableSpecies') ||
          Object.prototype.hasOwnProperty.call(body || {}, 'applicableSpecies')) {
        updated.applicableSpecies = matchingEngine.normalizeApplicableSpecies(updated.applicableSpecies);
      }
    }
    return { updated };
  };
  let outcome;
  if (domainStore) {
    outcome = await domainStore.withUnit(['services'], (local) => {
      const applied = applyPatch(local.services.get(serviceId));
      if (applied.updated) local.services.set(serviceId, applied.updated);
      return applied;
    }, { lock: `service:${serviceId}` });
  } else {
    outcome = applyPatch(store.services.get(serviceId));
    if (outcome.updated) {
      store.services.set(serviceId, outcome.updated);
      saveStore();
    }
  }
  if (outcome.missing) return { status: 404, body: { message: 'الخدمة غير موجودة' } };
  if (outcome.forbidden) return { status: 403, body: { message: 'غير مصرح بتعديل هذه الخدمة' } };
  const geo = await geoDiscoveryApi.indexService(outcome.updated);
  return { status: 200, body: { ...outcome.updated, geoIndexed: Boolean(geo && geo.ok) } };
}

async function deleteServiceRecord(ctx) {
  const { store, domainStore, userId, serviceId, saveStore, geoDiscoveryApi } = ctx;
  const decide = (existing, bookings) => {
    if (!existing) return { status: 404, body: { message: 'الخدمة غير موجودة' } };
    if (String(existing.providerId || '') !== userId) {
      return { status: 403, body: { message: 'غير مصرح بحذف هذه الخدمة' } };
    }
    const open = (bookings || []).filter((booking) => (
      String(booking.serviceId || '') === serviceId &&
      !['cancelled', 'canceled', 'expired', 'rejected', 'completed'].includes(String(booking.status || ''))
    ));
    if (open.length) {
      return { status: 409, body: { code: 'SERVICE_HAS_BOOKINGS', message: 'لا يمكن حذف خدمة لها حجوزات قائمة' } };
    }
    return { status: 200 };
  };
  let outcome;
  if (domainStore) {
    outcome = await domainStore.withUnit(['services', 'bookings'], (local) => {
      const decision = decide(local.services.get(serviceId), [...local.bookings.values()]);
      if (decision.status === 200) local.services.delete(serviceId);
      return decision;
    }, { lock: `service:${serviceId}`, barrier: process.env.DOMAIN_FLUSH_WAIT === '1' });
  } else {
    outcome = decide(store.services.get(serviceId), [...store.bookings.values()]);
    if (outcome.status === 200) {
      store.services.delete(serviceId);
      saveStore();
    }
  }
  if (outcome.status !== 200) return outcome;
  try {
    geoDiscoveryApi.removePlacesForServiceId(serviceId);
    geoDiscoveryApi.bumpCache();
  } catch (_) {
    /* ignore */
  }
  return { status: 200, empty: true };
}

module.exports = { createServiceRecord, patchServiceRecord, deleteServiceRecord };
