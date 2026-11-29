/**
 * HTTP routes for T5C Evidence / POD / OTP.
 */
'use strict';

const evidence = require('./evidence_engine');
const journey = require('../journeys/journey_engine');

function registerEvidenceRoutes(app, ctx) {
  const { store, saveStore, id, auth, requireSessionUser, wsHub, notifyEvent, domainStore } =
    ctx;
  const KEYS = ['trips', 'evidenceRecords', 'evidenceEvents'];

  async function changeModel(fn, lock) {
    if (!domainStore) {
      const result = await fn(store);
      if (!(result && result.persist === false)) saveStore();
      return result;
    }
    return domainStore.withUnit(KEYS, async (local, client) => {
      local._evidenceEventSeq = (local.evidenceEvents || []).reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0);
      const result = await fn(local, client);
      return result;
    }, lock ? { lock } : {});
  }

  function emitLive(event) {
    if (!wsHub || typeof wsHub.publishNegotiation !== 'function') return;
    wsHub.publishNegotiation({
      ...event,
      requestId: event.requestId || `trip:${event.tripId}`,
    });
  }

  function loadTrip(model, req, res) {
    journey.ensureStoreMaps(model);
    evidence.ensureStoreMaps(model);
    const trip = model.trips.get(String(req.params.tripId));
    if (!trip) {
      res.status(404).json({ message: 'الرحلة غير موجودة' });
      return null;
    }
    return trip;
  }

  function ensureEvidence(model, trip, idFn) {
    let rec = evidence.findEvidenceByTripId(model, trip.id);
    if (!rec) {
      const created = evidence.createEvidenceForTrip({
        store: model,
        trip,
        idFn,
      });
      if (!created.ok) return created;
      rec = created.evidence;
    }
    return { ok: true, evidence: rec };
  }

  // Get or create evidence for trip
  app.get('/trips/:tripId/evidence', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => {
        const trip = loadTrip(model, req, res);
        if (!trip) return { persist: false, sent: true };
        const role = evidence.assertEvidenceRole({ customerId: trip.customerId, providerId: trip.providerId }, req.authUserId);
        if (!role) {
          res.status(403).json({ message: 'غير مصرح' });
          return { persist: false, sent: true };
        }
        const ensured = ensureEvidence(model, trip, id);
        if (!ensured.ok) return { ...ensured, persist: false };
        return { ok: true, view: evidence.getEvidenceView(model, ensured.evidence.id), role };
      }, `trip:${req.params.tripId}`);
      if (result.sent) return;
      if (!result.ok) return res.status(result.status).json({ message: result.message });
      res.json({ ...result.view, viewerRole: result.role });
    } catch (err) { next(err); }
  });

  app.get('/trips/:tripId/evidence/timeline', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => {
        const trip = loadTrip(model, req, res);
        if (!trip) return { persist: false, sent: true };
        const role = evidence.assertEvidenceRole({ customerId: trip.customerId, providerId: trip.providerId }, req.authUserId);
        if (!role) { res.status(403).json({ message: 'غير مصرح' }); return { persist: false, sent: true }; }
        const rec = evidence.findEvidenceByTripId(model, trip.id);
        if (!rec) { res.status(404).json({ message: 'لا توجد أدلة' }); return { persist: false, sent: true }; }
        return { ok: true, persist: false, body: { evidenceId: rec.id, timeline: evidence.listTimeline(model, rec.id) } };
      }, `trip:${req.params.tripId}`);
      if (!result.sent && result.ok) res.json(result.body);
    } catch (err) { next(err); }
  });

  // Generate OTP (provider)
  app.post('/trips/:tripId/evidence/otp/generate', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel(async (model, client) => {
        const trip = loadTrip(model, req, res);
        if (!trip) return { persist: false, sent: true };
        if (String(trip.providerId) !== String(req.authUserId)) {
          res.status(403).json({ message: 'المقدم فقط يولّد OTP' });
          return { persist: false, sent: true };
        }
        const ensured = ensureEvidence(model, trip, id);
        if (!ensured.ok) return { ...ensured, persist: false };
        const generated = evidence.generateOtp({
          store: model, evidenceId: ensured.evidence.id, kind: req.body?.kind || 'pickup',
          actorUserId: req.authUserId, actorRole: 'provider', idFn: id,
        });
        if (generated.ok && trip.customerId) {
          const kind = generated.otp.kind;
          const notice = {
            id: `notice:evidence_otp:${trip.id}:${kind}:${generated.otp.id}`,
            userId: trip.customerId,
            fromUserId: 'system',
            toUserId: trip.customerId,
            text: `رمز التحقق\nرمز ${kind}: ${generated.otp.code}`,
            kind: 'notification',
            meta: { type: 'evidence_otp', tripId: trip.id, kind, otpId: generated.otp.id || null },
            createdAt: new Date().toISOString(),
            read: false,
          };
          if (client) await domainStore.appendDoc(client, 'messages', notice.id, notice);
          else {
            if (!Array.isArray(model.messages)) model.messages = [];
            if (!model.messages.some((row) => row.id === notice.id)) model.messages.push(notice);
          }
        }
        return { ...generated, trip };
      }, `trip:${req.params.tripId}`);
      if (result.sent) return;
      if (!result.ok) return res.status(result.status).json({ message: result.message });
      emitLive({ type: 'evidence.otp_generated', tripId: result.trip.id, customerId: result.trip.customerId, providerId: result.trip.providerId, kind: result.otp.kind, at: new Date().toISOString() });
      res.status(201).json({ evidence: evidence.sanitizeEvidenceForViewer(result.evidence), otp: result.otp });
    } catch (err) { next(err); }
  });

  // Verify OTP (customer — or provider for ops)
  app.post('/trips/:tripId/evidence/otp/verify', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => {
        const trip = loadTrip(model, req, res);
        if (!trip) return { persist: false, sent: true };
        const role = evidence.assertEvidenceRole({ customerId: trip.customerId, providerId: trip.providerId }, req.authUserId);
        if (!role) { res.status(403).json({ message: 'غير مصرح' }); return { persist: false, sent: true }; }
        const rec = evidence.findEvidenceByTripId(model, trip.id);
        if (!rec) { res.status(404).json({ message: 'لا توجد أدلة' }); return { persist: false, sent: true }; }
        const verified = evidence.verifyOtp({
          store: model, evidenceId: rec.id, kind: req.body?.kind || 'pickup',
          code: req.body?.code || req.body?.otp, actorUserId: req.authUserId, actorRole: role, idFn: id, note: req.body?.note,
        });
        return { ...verified, trip, persist: verified.ok || verified.attemptsRemaining != null };
      }, `trip:${req.params.tripId}`);
      if (result.sent) return;
      if (!result.ok) return res.status(result.status).json({ message: result.message, code: result.code, attemptsRemaining: result.attemptsRemaining });
      emitLive({ type: 'evidence.verified', tripId: result.trip.id, customerId: result.trip.customerId, providerId: result.trip.providerId, status: result.evidence.status, kind: req.body?.kind || 'pickup', at: new Date().toISOString() });
      res.json({ evidence: evidence.sanitizeEvidenceForViewer(result.evidence), reused: !!result.reused });
    } catch (err) { next(err); }
  });

  // Add photo (provider) — metadata/ref only
  app.post('/trips/:tripId/evidence/photos', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => {
        const trip = loadTrip(model, req, res);
        if (!trip) return { persist: false, sent: true };
        if (String(trip.providerId) !== String(req.authUserId)) { res.status(403).json({ message: 'المقدم فقط يرفع الصور' }); return { persist: false, sent: true }; }
        const ensured = ensureEvidence(model, trip, id);
        if (!ensured.ok) return { ...ensured, persist: false };
        const added = evidence.addPhoto({
          store: model, evidenceId: ensured.evidence.id, kind: req.body?.kind || 'delivery',
          storageRef: req.body?.storageRef || req.body?.url, mimeType: req.body?.mimeType, caption: req.body?.caption,
          actorUserId: req.authUserId, actorRole: 'provider', idFn: id,
        });
        return { ...added, trip };
      }, `trip:${req.params.tripId}`);
      if (result.sent) return;
      if (!result.ok) return res.status(result.status).json({ message: result.message });
      emitLive({ type: 'evidence.photo_added', tripId: result.trip.id, customerId: result.trip.customerId, providerId: result.trip.providerId, photoId: result.photo.id, at: new Date().toISOString() });
      res.status(201).json({ photo: result.photo, evidence: evidence.sanitizeEvidenceForViewer(result.evidence) });
    } catch (err) { next(err); }
  });

  app.post('/trips/:tripId/evidence/attachments', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => {
        const trip = loadTrip(model, req, res);
        if (!trip) return { persist: false, sent: true };
        if (String(trip.providerId) !== String(req.authUserId)) { res.status(403).json({ message: 'المقدم فقط يضيف المرفقات' }); return { persist: false, sent: true }; }
        const ensured = ensureEvidence(model, trip, id);
        if (!ensured.ok) return { ...ensured, persist: false };
        const added = evidence.addAttachment({
          store: model, evidenceId: ensured.evidence.id, storageRef: req.body?.storageRef || req.body?.url,
          mimeType: req.body?.mimeType, fileName: req.body?.fileName, actorUserId: req.authUserId, actorRole: 'provider', idFn: id,
        });
        return { ...added, trip };
      }, `trip:${req.params.tripId}`);
      if (result.sent) return;
      if (!result.ok) return res.status(result.status).json({ message: result.message });
      res.status(201).json({ attachment: result.attachment, evidence: evidence.sanitizeEvidenceForViewer(result.evidence) });
    } catch (err) { next(err); }
  });

  app.post('/trips/:tripId/evidence/signature', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => {
        const trip = loadTrip(model, req, res);
        if (!trip) return { persist: false, sent: true };
        if (String(trip.providerId) !== String(req.authUserId)) { res.status(403).json({ message: 'المقدم فقط يلتقط التوقيع' }); return { persist: false, sent: true }; }
        const ensured = ensureEvidence(model, trip, id);
        if (!ensured.ok) return { ...ensured, persist: false };
        const captured = evidence.captureSignature({
          store: model, evidenceId: ensured.evidence.id, kind: req.body?.kind || 'delivery',
          storageRef: req.body?.storageRef || req.body?.url, actorUserId: req.authUserId, actorRole: 'provider', idFn: id,
        });
        return { ...captured, trip };
      }, `trip:${req.params.tripId}`);
      if (result.sent) return;
      if (!result.ok) return res.status(result.status).json({ message: result.message });
      emitLive({ type: 'evidence.signature_captured', tripId: result.trip.id, customerId: result.trip.customerId, providerId: result.trip.providerId, kind: req.body?.kind || 'delivery', at: new Date().toISOString() });
      res.json({ evidence: evidence.sanitizeEvidenceForViewer(result.evidence) });
    } catch (err) { next(err); }
  });

  app.post('/trips/:tripId/evidence/complete', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => {
        const trip = loadTrip(model, req, res);
        if (!trip) return { persist: false, sent: true };
        if (String(trip.providerId) !== String(req.authUserId)) { res.status(403).json({ message: 'المقدم فقط يكمل الأدلة' }); return { persist: false, sent: true }; }
        const rec = evidence.findEvidenceByTripId(model, trip.id);
        if (!rec) { res.status(404).json({ message: 'لا توجد أدلة' }); return { persist: false, sent: true }; }
        const completed = evidence.completeEvidence({
          store: model, evidenceId: rec.id, actorUserId: req.authUserId, actorRole: 'provider', idFn: id, note: req.body?.note,
        });
        return { ...completed, trip };
      }, `trip:${req.params.tripId}`);
      if (result.sent) return;
      if (!result.ok) return res.status(result.status).json({ message: result.message, from: result.from, allowed: result.allowed });
      emitLive({ type: 'evidence.completed', tripId: result.trip.id, customerId: result.trip.customerId, providerId: result.trip.providerId, status: result.evidence.status, at: new Date().toISOString() });
      res.json({ evidence: evidence.sanitizeEvidenceForViewer(result.evidence), reused: !!result.reused });
    } catch (err) { next(err); }
  });
}

module.exports = { registerEvidenceRoutes };
