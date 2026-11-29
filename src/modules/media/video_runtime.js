'use strict';

/**
 * Video location rules, durable video writes, and the Cloudflare JSON client.
 * create_app only wires this module into the media routes.
 */

const VIDEO_SA_LAT_MIN = 16.0;
const VIDEO_SA_LAT_MAX = 32.5;
const VIDEO_SA_LNG_MIN = 34.5;
const VIDEO_SA_LNG_MAX = 56.0;
const VIDEO_MAX_ACCURACY_M = 150;
const VIDEO_MAX_CAPTURE_AGE_MS = 30 * 60 * 1000;

function parseVideoLocationRaw(body) {
  const loc = body?.location;
  if (!loc || typeof loc !== 'object') return null;
  const lat = parseFloat(loc.lat ?? loc.latitude);
  const lng = parseFloat(loc.lng ?? loc.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    lat,
    lng,
    city: String(loc.city || body.city || '').trim(),
    address: String(loc.address || '').trim(),
    accuracyM: parseFloat(loc.accuracyM),
    capturedAt: loc.capturedAt || null,
    source: String(loc.source || 'gps_confirmed').trim(),
  };
}

function validateVideoLocation(body) {
  const parsed = parseVideoLocationRaw(body);
  if (!parsed) {
    return 'الموقع إلزامي — فعّل GPS وحدّد موقع التصوير على الخريطة';
  }
  if (
    parsed.lat < VIDEO_SA_LAT_MIN ||
    parsed.lat > VIDEO_SA_LAT_MAX ||
    parsed.lng < VIDEO_SA_LNG_MIN ||
    parsed.lng > VIDEO_SA_LNG_MAX
  ) {
    return 'الإحداثيات خارج نطاق المملكة';
  }
  if (Number.isFinite(parsed.accuracyM) && parsed.accuracyM > VIDEO_MAX_ACCURACY_M) {
    return `دقة GPS ضعيفة (${Math.round(parsed.accuracyM)}م) — انتقل لمكان مفتوح وحاول مجدداً`;
  }
  if (parsed.capturedAt) {
    const ts = new Date(parsed.capturedAt).getTime();
    if (Number.isFinite(ts) && Date.now() - ts > VIDEO_MAX_CAPTURE_AGE_MS) {
      return 'انتهت صلاحية موقع التصوير — حدّد الموقع مجدداً';
    }
  }
  return null;
}

function normalizeVideoLocation(body) {
  const parsed = parseVideoLocationRaw(body);
  if (!parsed) return null;
  const trust =
    Number.isFinite(parsed.accuracyM) && parsed.accuracyM <= 50
      ? 'verified'
      : 'approximate';
  return {
    lat: parsed.lat,
    lng: parsed.lng,
    city: parsed.city || String(body.city || '').trim(),
    address: parsed.address,
    accuracyM: Number.isFinite(parsed.accuracyM)
      ? Math.round(parsed.accuracyM)
      : null,
    capturedAt: parsed.capturedAt || new Date().toISOString(),
    source: parsed.source || 'gps_confirmed',
    locationTrust: trust,
  };
}

function createVideoRuntime({ store, saveStore, getDomainStore, haversineKm, cfApiToken }) {
  function videoProviderCoords(video, owner, resolved) {
    const loc = video.location;
    if (loc && typeof loc === 'object') {
      const lat = parseFloat(loc.lat ?? loc.latitude);
      const lng = parseFloat(loc.lng ?? loc.longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    }
    const u = resolved ? owner : (owner || store.users.get(video.userId));
    if (u && u.location && typeof u.location === 'object') {
      const lat = parseFloat(u.location.lat);
      const lng = parseFloat(u.location.lng);
      if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    }
    return null;
  }

  function enrichVideoDistance(video, clientLat, clientLng, owner, resolved) {
    const out = { ...video };
    const coords = videoProviderCoords(video, owner, resolved);
    if (
      coords &&
      Number.isFinite(clientLat) &&
      Number.isFinite(clientLng)
    ) {
      out.distanceKm =
        Math.round(
          haversineKm(clientLat, clientLng, coords.lat, coords.lng) * 10,
        ) / 10;
    }
    return out;
  }

  async function loadVideoRow(videoId) {
    const domainStore = getDomainStore();
    if (!domainStore) return store.videos.get(videoId) || null;
    const row = await domainStore.getDoc('videos', videoId);
    return row && row.payload ? row.payload : null;
  }

  async function writeVideo(videoId, mutate) {
    const domainStore = getDomainStore();
    if (!domainStore) {
      const video = store.videos.get(videoId);
      if (!video) return { missing: true };
      const updated = mutate({ ...video });
      if (!updated || updated.reject) return updated || { missing: true };
      store.videos.set(videoId, updated);
      saveStore();
      return { video: updated };
    }
    return domainStore.withUnit(['videos'], (local) => {
      const video = local.videos.get(videoId);
      if (!video) return { missing: true };
      const updated = mutate({ ...video });
      if (!updated || updated.reject) return updated || { missing: true };
      local.videos.set(videoId, { ...updated, id: videoId });
      return { video: updated };
    }, { lock: `video:${videoId}` });
  }

  async function cfFetchJson(url, options = {}) {
    const token = cfApiToken();
    if (!token) throw new Error('CLOUDFLARE_API_TOKEN غير مضبوط');
    const r = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
    });
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`استجابة غير JSON من Cloudflare (${r.status})`);
    }
    if (!r.ok || data.success === false) {
      const msg = data.errors?.map((e) => e.message).join('; ') || data.message || `HTTP ${r.status}`;
      throw new Error(msg);
    }
    return data;
  }

  return {
    validateVideoLocation,
    normalizeVideoLocation,
    enrichVideoDistance,
    loadVideoRow,
    writeVideo,
    cfFetchJson,
  };
}

module.exports = { createVideoRuntime };
