'use strict';

const { haversineKm } = require('../../shared/haversine');

function parseSpeciesList(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const s = String(raw).trim().toLowerCase();
  if (!s || s === 'all') return ['horse', 'camel', 'falcon'];
  return [s];
}

function catalogMatchesSpecies(item, species) {
  if (!species || species === 'all') return true;
  const list = parseSpeciesList(item.applicableSpecies);
  if (list.length === 0) return true;
  return list.includes(species) || list.includes('all');
}

function catalogLocation(item, seller, resolved, store) {
  const loc = item.location || {};
  const lat = parseFloat(loc.lat);
  const lng = parseFloat(loc.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng, city: loc.city || '' };
  if (!resolved) seller = seller || store.users.get(String(item.sellerId || ''));
  if (seller && seller.location) {
    const sl = seller.location;
    const slat = parseFloat(sl.lat);
    const slng = parseFloat(sl.lng);
    if (Number.isFinite(slat) && Number.isFinite(slng)) {
      return { lat: slat, lng: slng, city: sl.city || seller.city || '' };
    }
  }
  return null;
}

function enrichCatalogItem(item, clientLat, clientLng, seller, resolved, store) {
  const out = { ...item };
  const loc = catalogLocation(item, seller, resolved, store);
  if (loc) {
    out.location = { ...out.location, lat: loc.lat, lng: loc.lng, city: loc.city || out.location?.city };
    if (clientLat != null && clientLng != null) {
      out.distanceKm = Math.round(haversineKm(clientLat, clientLng, loc.lat, loc.lng) * 10) / 10;
    }
  }
  return out;
}

function catalogPatchFromBody(mediaBody, body, marketplaceCommerce) {
  const patch = {};
  if (mediaBody.name != null) patch.name = String(mediaBody.name).trim();
  if (mediaBody.description != null) patch.description = String(mediaBody.description).trim();
  if (mediaBody.subCategory != null) patch.subCategory = String(mediaBody.subCategory).trim();
  if (mediaBody.price != null) patch.price = mediaBody.price;
  if (mediaBody.unit != null) patch.unit = String(mediaBody.unit).trim();
  if (mediaBody.currency != null) patch.currency = mediaBody.currency;
  if (mediaBody.images != null && Array.isArray(mediaBody.images)) {
    patch.images = mediaBody.images.map(String);
  }
  if (Object.prototype.hasOwnProperty.call(mediaBody, 'detailMedia')) {
    patch.detailMedia = mediaBody.detailMedia;
    if (mediaBody.videoUrl != null) patch.videoUrl = mediaBody.videoUrl || '';
    if (mediaBody.videoId != null) patch.videoId = mediaBody.videoId || '';
  }
  if (mediaBody.location != null && typeof mediaBody.location === 'object') {
    patch.location = mediaBody.location;
  }
  if (mediaBody.contactPhone != null) patch.contactPhone = String(mediaBody.contactPhone);
  if (mediaBody.contactWhatsapp != null) patch.contactWhatsapp = String(mediaBody.contactWhatsapp);
  if (mediaBody.condition != null) patch.condition = String(mediaBody.condition);
  if (mediaBody.status != null) {
    const st = String(mediaBody.status).trim();
    if (st === 'active' || st === 'inactive') patch.status = st;
  }
  if (mediaBody.stockQuantity !== undefined) {
    patch.stockQuantity = marketplaceCommerce.normalizeStockQuantity(mediaBody.stockQuantity);
  }
  if (mediaBody.inStock !== undefined && mediaBody.stockQuantity === undefined) {
    patch.inStock = body.inStock !== false;
  }
  if (body.applicableSpecies != null) {
    patch.applicableSpecies = parseSpeciesList(body.applicableSpecies);
  }
  return patch;
}

function syncCatalogPlaces(item, { store, syncCatalogItemToPlaces, removeCatalogItemPlace, bumpCache }) {
  try {
    if (String(item.status || 'active') === 'inactive') removeCatalogItemPlace(store, item.id);
    else syncCatalogItemToPlaces(store, item);
    bumpCache();
  } catch (_) {
    /* geo index best-effort */
  }
}

module.exports = {
  parseSpeciesList,
  catalogMatchesSpecies,
  catalogLocation,
  enrichCatalogItem,
  catalogPatchFromBody,
  syncCatalogPlaces,
};
