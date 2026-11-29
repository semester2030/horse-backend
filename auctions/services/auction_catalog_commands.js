'use strict';

const { assertSpecies } = require('../domain/species');
const { isAuctionDeveloperUserId } = require('../dev_testing');
const {
  validateAuctionAssetOwnership,
  validateIndependentAuctionCreate,
} = require('./ownership_validation');
const {
  isHarajChannel,
  assertNoOwnershipSpoof,
  applyHarajCreateDefaults,
  validateHarajSellerPayload,
  normalizeInspection,
  rejectForbiddenSellerControls,
  mergeDescriptionWithInspection,
} = require('./haraj_seller_submission');
const {
  createAuctionDraft,
  updateSellerDraft,
  transitionAuction,
  mapAuctionRow,
  appendEvent,
} = require('./auction_service');
const { getHostByUserId } = require('./host_service');
const { scheduleAuctionIfEligible, approveAuctionReview } = require('./approval_flow');
const { assertOwnerForLifecycle, assertManualGoLiveTimeAllowed } = require('./lifecycle_auth');
const auctionRowReads = require('./auction_row_reads');

function httpResult(status, message, code) {
  return { ok: false, status, message, code };
}

function planAuctionCreate({ rawBody, actorUserId, store, requireAuctionOwnerLocation, requireListingLocationSnapshot }) {
  const bodyInput = rawBody || {};
  const haraj = isHarajChannel(bodyInput);
  const spoof = assertNoOwnershipSpoof(bodyInput, actorUserId, {
    allowHostProxyOwner: bodyInput.createdByRole === 'host_proxy' && !haraj,
  });
  if (!spoof.ok) return httpResult(spoof.status, spoof.message, spoof.code);

  const body = haraj ? applyHarajCreateDefaults(bodyInput) : { ...bodyInput };
  let harajMeta = null;
  if (haraj) {
    const hv = validateHarajSellerPayload(body);
    if (!hv.ok) return httpResult(hv.status, hv.message, hv.code);
    harajMeta = hv;
    body.title = hv.title;
    body.description = hv.description;
    body.species = hv.species;
  }

  const species = assertSpecies(body.species);
  const createdByRole = haraj
    ? 'seller'
    : body.createdByRole === 'host_proxy'
      ? 'host_proxy'
      : 'seller';
  const ownerUserId = createdByRole === 'host_proxy'
    ? String(body.ownerUserId || '')
    : actorUserId;
  if (!ownerUserId) return httpResult(400, 'ownerUserId required');

  if (createdByRole === 'seller' && String(ownerUserId) !== String(actorUserId)) {
    return httpResult(403, 'Seller auctions must be created for your own listings', 'AUCTION_OWNER_FORBIDDEN');
  }
  if (createdByRole === 'host_proxy') {
    if (!body.ownerConsentRef) {
      return httpResult(400, 'ownerConsentRef required for host_proxy', 'AUCTION_OWNER_CONSENT_REQUIRED');
    }
    if (String(ownerUserId) === String(actorUserId)) {
      return httpResult(403, 'Host proxy cannot target own account as owner', 'HOST_PROXY_OWNER_MISMATCH');
    }
  }

  const listingId = String(body.listingId || '').trim();
  const videoId = String(body.videoId || '').trim();
  const independentMode = haraj
    || body.independent === true
    || body.mode === 'independent'
    || (!listingId && !videoId);

  let locResult;
  let media = null;
  if (independentMode) {
    const independent = validateIndependentAuctionCreate({ ...body, ownerUserId, species });
    if (!independent.ok) return httpResult(independent.status, independent.message, independent.code);
    media = independent.media;
    locResult = requireAuctionOwnerLocation(body);
    if (!locResult.ok) return httpResult(locResult.status, locResult.message, locResult.code);
  } else {
    const ownership = validateAuctionAssetOwnership(store, {
      listingId,
      videoId,
      species,
      ownerUserId,
    });
    if (!ownership.ok) return httpResult(ownership.status, ownership.message, ownership.code);
    const listing = store.horses.get(listingId);
    locResult = requireListingLocationSnapshot(listing);
    if (!locResult.ok) return httpResult(locResult.status, locResult.message, locResult.code);
  }

  return {
    ok: true,
    body,
    haraj,
    harajMeta,
    species,
    createdByRole,
    ownerUserId,
    independentMode,
    listingId,
    videoId,
    media,
    locationSnapshot: locResult.snapshot,
    requiresHost: haraj ? false : body.requiresHost === true,
  };
}

async function commitAuctionCreate(client, plan, actorUserId) {
  if (plan.createdByRole === 'host_proxy') {
    const host = await getHostByUserId(client, actorUserId);
    if (!host || host.status !== 'active' || !host.verifiedAt) {
      const err = new Error('Host must be verified and active for Path B');
      err.code = 'HOST_NOT_ACTIVE';
      err.status = 403;
      throw err;
    }
  }
  const created = await createAuctionDraft(client, {
    listingId: plan.independentMode ? null : plan.listingId,
    videoId: plan.independentMode ? null : plan.videoId,
    species: plan.species,
    title: plan.body.title,
    description: plan.body.description,
    breed: plan.body.breed,
    gender: plan.body.gender,
    color: plan.body.color,
    ageLabel: plan.body.ageLabel || plan.body.age,
    ownerUserId: plan.ownerUserId,
    createdByUserId: actorUserId,
    createdByRole: plan.createdByRole,
    ownerConsentRef: plan.body.ownerConsentRef,
    startingPrice: plan.body.startingPrice,
    minimumIncrement: plan.body.minimumIncrement,
    reservePrice: plan.body.reservePrice,
    startAt: plan.body.startAt,
    endAt: plan.body.endAt,
    antiSnipingSeconds: plan.body.antiSnipingSeconds,
    requiresHost: plan.requiresHost,
    locationSnapshot: plan.locationSnapshot,
    media: plan.media,
  });
  if (plan.haraj && plan.harajMeta) {
    await appendEvent(client, {
      auctionId: created.id,
      eventType: 'haraj.seller.draft_created',
      payload: {
        channel: 'haraj',
        inspection: plan.harajMeta.inspection,
        commercialAuthority: {
          startingPrice: 'SELLER',
          reservePrice: 'SELLER_OPTIONAL',
          minimumIncrement: 'SYSTEM',
          startAtEndAt: 'SYSTEM_PLACEHOLDER_NOT_ROOM',
          currentPrice: 'SYSTEM',
          roomQueue: 'NOT_SUPPORTED',
        },
      },
      actorUserId,
    });
  }
  return created;
}

function planDraftPatch({ body, actorUserId, requireAuctionOwnerLocation }) {
  const spoof = assertNoOwnershipSpoof(body, actorUserId);
  if (!spoof.ok) return httpResult(spoof.status, spoof.message, spoof.code);
  const forbidden = rejectForbiddenSellerControls(body);
  if (!forbidden.ok) return httpResult(forbidden.status, forbidden.message, forbidden.code);

  let locationSnapshot;
  if (body.location) {
    const locResult = requireAuctionOwnerLocation(body);
    if (!locResult.ok) return httpResult(locResult.status, locResult.message, locResult.code);
    locationSnapshot = locResult.snapshot;
  }

  let media;
  if (body.mediaVideoHlsUrl || body.mediaVideoCloudflareId) {
    const independent = validateIndependentAuctionCreate({
      ...body,
      ownerUserId: actorUserId,
      species: body.species || 'horse',
    });
    if (!independent.ok) return httpResult(independent.status, independent.message, independent.code);
    media = independent.media;
  } else if (Array.isArray(body.mediaImages)) {
    media = { mediaImages: body.mediaImages };
  }

  let description = body.description;
  if (body.inspection) {
    const parsed = normalizeInspection(body.inspection);
    if (parsed.error) return httpResult(parsed.error.status, parsed.error.message, parsed.error.code);
    description = mergeDescriptionWithInspection(body.description, parsed.value);
  }

  return {
    ok: true,
    patch: {
      title: body.title,
      description,
      breed: body.breed,
      gender: body.gender,
      color: body.color,
      ageLabel: body.ageLabel || body.age,
      startingPrice: body.startingPrice,
      reservePrice: body.reservePrice,
      locationSnapshot,
      media,
    },
  };
}

async function updateOwnedDraft(client, { auctionId, actorUserId, patch }) {
  return updateSellerDraft(client, { auctionId, actorUserId, patch });
}

async function submitOwnedAuction(client, { auctionId, actorUserId, submitBody }) {
  const row = await assertOwnerForLifecycle(client, auctionId, actorUserId);
  const beforeStatus = row.status;
  let result;
  if (row.status === 'draft') {
    result = await transitionAuction(client, auctionId, 'review', { actorUserId });
  } else if (row.status === 'review') {
    const fresh = await auctionRowReads.selectAuctionWithLot(client, auctionId);
    result = mapAuctionRow(fresh);
  } else {
    const err = new Error('Auction not in draft or review status');
    err.code = 'AUCTION_REVIEW_INVALID';
    err.status = 409;
    throw err;
  }

  if (String(row.owner_user_id) === String(actorUserId) && isAuctionDeveloperUserId(row.owner_user_id)) {
    result = await approveAuctionReview(client, auctionId, actorUserId, {
      bypass: 'developer',
      reason: 'owner_developer_exemption',
    });
  }

  if (isHarajChannel(submitBody) || submitBody.inspection) {
    let inspection = null;
    if (submitBody.inspection) {
      const parsed = normalizeInspection(submitBody.inspection);
      if (parsed.error) {
        const err = new Error(parsed.error.message);
        err.code = parsed.error.code;
        err.status = parsed.error.status;
        throw err;
      }
      inspection = parsed.value;
    }
    await appendEvent(client, {
      auctionId,
      eventType: 'haraj.seller.submitted',
      payload: {
        channel: 'haraj',
        fromStatus: beforeStatus,
        toStatus: result.status,
        inspection,
      },
      actorUserId,
    });
  }
  return { auction: result, beforeStatus };
}

async function scheduleOwnedAuction(client, { auctionId, actorUserId }) {
  const row = await assertOwnerForLifecycle(client, auctionId, actorUserId);
  const auction = await scheduleAuctionIfEligible(client, auctionId, actorUserId);
  return { auction, beforeStatus: row.status };
}

async function goLiveOwnedAuction(client, { auctionId, actorUserId }) {
  const row = await assertOwnerForLifecycle(client, auctionId, actorUserId);
  assertManualGoLiveTimeAllowed(row);
  await transitionAuction(client, auctionId, 'live', { actorUserId });
  const fresh = await auctionRowReads.selectAuctionWithLot(client, auctionId);
  return { auction: mapAuctionRow(fresh), beforeStatus: row.status };
}

module.exports = {
  planAuctionCreate,
  commitAuctionCreate,
  planDraftPatch,
  updateOwnedDraft,
  submitOwnedAuction,
  scheduleOwnedAuction,
  goLiveOwnedAuction,
};
