'use strict';

const bookingOccupancy = require('../modules/bookings/booking_occupancy');
const verticalTxnPrimitives = require('../../vertical_txn_primitives');
const verticalTrainingCapacity = require('../../vertical_training_capacity');
const verticalFeedStock = require('../../vertical_feed_stock');
const verticalEquipmentRental = require('../../vertical_equipment_rental');
const verticalTxnRelease = require('../../vertical_txn_release');

const UNIT_KEYS = [
  'bookings', 'services', 'idempotencyKeys', 'auditEvents', 'messages', 'servicePlaces',
];

const MIRRORED_FIELDS = [
  'quantity', 'productId', 'equipmentId', 'programId', 'startDate', 'endDate',
  'bookingDate', 'appointmentTime', 'spacesRequested',
];

function normalizeBookingInput(raw) {
  const body = raw && typeof raw === 'object' ? { ...raw } : {};
  const details = body.details && typeof body.details === 'object' ? { ...body.details } : {};
  for (const key of MIRRORED_FIELDS) {
    const top = body[key];
    const nested = details[key];
    const topSet = top != null && top !== '';
    const nestedSet = nested != null && nested !== '';
    if (topSet && nestedSet && String(top) !== String(nested)) return { conflict: key };
    const value = nestedSet ? nested : top;
    if (value != null && value !== '') {
      body[key] = value;
      details[key] = value;
    }
  }
  if (body.type && body.serviceType && String(body.type) !== String(body.serviceType)) {
    return { conflict: 'type' };
  }
  delete body.id;
  delete body.userId;
  delete body.status;
  delete body.createdAt;
  delete body.updatedAt;
  delete body.stockDeducted;
  delete body.stockReserved;
  delete body.stockRestored;
  body.details = details;
  return { body };
}

function fingerprintOf(body) {
  const details = body && body.details && typeof body.details === 'object' ? body.details : {};
  return JSON.stringify({
    type: body.type || body.serviceType || '',
    serviceId: body.serviceId || '',
    startDate: details.startDate || '',
    endDate: details.endDate || '',
    quantity: details.quantity != null ? details.quantity : '',
    productId: details.productId || '',
    equipmentId: details.equipmentId || '',
    programId: details.programId || '',
    spacesRequested: details.spacesRequested || '',
    bookingDate: details.bookingDate || body.bookingDate || '',
    appointmentTime: details.appointmentTime || '',
  });
}

function idemId(userId, key) {
  return `${userId}::${key}`;
}

function httpError(status, code, message, extra) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function rememberAudit(local, entry) {
  if (!Array.isArray(local.auditEvents)) local.auditEvents = [];
  local.auditEvents.unshift({
    id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    at: new Date().toISOString(),
    ...entry,
  });
}

function rememberMessage(local, userId, title, body, meta) {
  if (!userId) return;
  if (!Array.isArray(local.messages)) local.messages = [];
  local.messages.push({
    id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    fromUserId: 'system',
    toUserId: String(userId),
    text: body ? `${title}\n${body}` : title,
    kind: 'notification',
    meta: meta || {},
    createdAt: new Date().toISOString(),
    read: false,
  });
}

function createBooking(domainStore, input) {
  const normalized = normalizeBookingInput(input.body);
  if (normalized.conflict) {
    return {
      status: 400,
      body: { code: 'FIELD_CONFLICT', message: `تعارض في الحقل ${normalized.conflict}` },
    };
  }
  const body = normalized.body;
  const kind = String(body.type || body.serviceType || '').trim().toLowerCase();
  const serviceId = String(body.serviceId || '').trim();
  const fingerprint = fingerprintOf(body);
  return domainStore.withUnit(UNIT_KEYS, (local) => {
    if (input.idemKey) {
      const hit = local.idempotencyKeys.get(idemId(input.userId, input.idemKey));
      if (hit) {
        if (hit.operation !== 'booking.create' || hit.fingerprint !== fingerprint) {
          throw httpError(409, 'IDEMPOTENCY_PAYLOAD_MISMATCH', 'مفتاح إعادة المحاولة مستخدم بمحتوى مختلف');
        }
        const existing = local.bookings.get(String(hit.bookingId));
        if (!existing) {
          throw httpError(409, 'IDEMPOTENCY_RESULT_MISSING', 'نتيجة المفتاح المحفوظة غير موجودة');
        }
        return { status: 200, body: existing };
      }
    }

    let payload = { ...body };
    const bookings = [...local.bookings.values()];
    const service = serviceId ? local.services.get(serviceId) : null;

    if (kind === 'stable' || kind === 'boarding') {
      if (!serviceId) return { status: 400, body: { message: 'serviceId مطلوب لحجز الإيواء' } };
      if (!service) return { status: 404, body: { message: 'خدمة الإيواء غير موجودة' } };
      if (!bookingOccupancy.isStableService(service)) {
        return { status: 400, body: { message: 'الخدمة ليست مرفق إيواء' } };
      }
      payload = bookingOccupancy.normalizeStableBookingPayload(body, service);
      const occupancy = bookingOccupancy.evaluateStableOccupancy({
        service,
        bookings,
        startDate: payload.startDate,
        endDate: payload.endDate,
        spacesRequested: payload.spacesRequested,
      });
      if (!occupancy.ok) {
        return { status: 409, body: { code: 'OCCUPANCY_FULL', message: occupancy.message || 'الفترة غير متاحة' } };
      }
    } else if (kind === 'transportation' || kind === 'transport') {
      if (!service) return { status: 404, body: { message: 'خدمة النقل غير موجودة' } };
      payload = bookingOccupancy.normalizeTransportationBookingPayload(body);
      payload.serviceId = serviceId;
      payload.providerId = payload.providerId || service.providerId;
      const origin = payload.details && payload.details.origin;
      const destination = payload.details && payload.details.destination;
      if (
        origin == null ||
        destination == null ||
        origin.latitude == null ||
        origin.longitude == null ||
        destination.latitude == null ||
        destination.longitude == null
      ) {
        return { status: 400, body: { message: 'نقطة البداية والوجهة (إحداثيات) مطلوبتان لحجز النقل' } };
      }
      const cap = bookingOccupancy.evaluateTransportCapacity({
        service,
        bookings,
        unitsRequested: bookingOccupancy.unitsRequestedOf(payload),
        bookingDate: payload.bookingDate || payload.startDate || new Date().toISOString(),
      });
      if (!cap.ok) {
        return { status: 409, body: { code: 'TRANSPORT_CAPACITY', message: cap.message || 'سعة النقل غير كافية' } };
      }
    } else if (kind === 'veterinary' || kind === 'vet') {
      if (!service) return { status: 404, body: { message: 'العيادة غير موجودة' } };
      payload.type = 'veterinary';
      payload.serviceType = 'veterinary';
      payload.serviceId = serviceId;
      payload.providerId = payload.providerId || service.providerId;
      const bookingDate = payload.bookingDate || (payload.details && payload.details.bookingDate) || payload.startDate;
      if (!bookingDate) return { status: 400, body: { message: 'تاريخ الموعد مطلوب' } };
      payload.bookingDate = bookingDate;
      const vetCheck = bookingOccupancy.evaluateVetAvailability({
        service,
        bookings,
        bookingDate,
        appointmentTime: payload.appointmentTime || '',
      });
      if (!vetCheck.ok) {
        return { status: 409, body: { code: vetCheck.code || 'VET_UNAVAILABLE', message: vetCheck.message || 'الموعد غير متاح' } };
      }
    } else if (kind === 'feed' || kind === 'nutrition' || kind === 'forage') {
      if (!service) return { status: 404, body: { message: 'خدمة الأعلاف غير موجودة' } };
      payload.type = 'feed';
      payload.serviceType = 'feed';
      payload.serviceId = serviceId;
      payload.providerId = payload.providerId || service.providerId;
      const details = payload.details && typeof payload.details === 'object' ? { ...payload.details } : {};
      const productId = String(details.productId || payload.productId || '').trim();
      const quantity = Math.floor(Number(details.quantity ?? payload.quantity ?? 0));
      if (!productId) return { status: 400, body: { message: 'productId مطلوب لطلب الأعلاف' } };
      if (!Number.isFinite(quantity) || quantity < 1) return { status: 400, body: { message: 'كمية غير صالحة' } };
      details.productId = productId;
      details.quantity = quantity;
      payload.details = details;
      payload.quantity = quantity;
      const stock = verticalFeedStock.reserveFeedStock({ service, productId, quantity });
      if (!stock.ok) {
        return { status: 409, body: { code: stock.code || 'OUT_OF_STOCK', message: stock.message || 'المخزون غير كافٍ' } };
      }
      payload.stockDeducted = true;
      payload.stockReserved = true;
      payload.stockReservedQty = stock.reserved;
      local.services.set(serviceId, service);
    } else if (kind === 'equipment' || kind === 'rental') {
      if (!service) return { status: 404, body: { message: 'خدمة المعدات غير موجودة' } };
      payload.type = 'equipment';
      payload.serviceType = 'equipment';
      payload.serviceId = serviceId;
      payload.providerId = payload.providerId || service.providerId;
      const details = payload.details && typeof payload.details === 'object' ? { ...payload.details } : {};
      const equipmentId = String(details.equipmentId || payload.equipmentId || '').trim();
      if (!equipmentId) return { status: 400, body: { message: 'equipmentId مطلوب' } };
      const quantity = Math.floor(Number(details.quantity ?? payload.quantity ?? 1));
      details.equipmentId = equipmentId;
      details.quantity = Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
      payload.details = details;
      const gate = verticalEquipmentRental.evaluateAndAuthorizeEquipmentRental({
        service,
        bookings,
        equipmentId,
        startDate: payload.startDate || details.startDate,
        endDate: payload.endDate || details.endDate || payload.startDate || details.startDate,
        quantity: details.quantity,
        body: { ...body, details },
      });
      if (!gate.ok) {
        return { status: 409, body: { code: gate.code || 'RENTAL_CONFLICT', message: gate.message || 'الفترة غير متاحة' } };
      }
      payload.transactionKind = gate.transactionKind || 'rental';
    } else if (kind === 'training' || kind === 'trainer') {
      if (!service) return { status: 404, body: { message: 'خدمة التدريب غير موجودة' } };
      payload.type = 'training';
      payload.serviceType = 'training';
      payload.serviceId = serviceId;
      payload.providerId = payload.providerId || service.providerId;
      const details = payload.details && typeof payload.details === 'object' ? { ...payload.details } : {};
      const programId = String(details.programId || payload.programId || '').trim();
      if (programId) details.programId = programId;
      payload.details = details;
      const cap = verticalTrainingCapacity.evaluateTrainingCapacity({ service, bookings, programId });
      if (!cap.ok) {
        return { status: 409, body: { code: cap.code || 'CAPACITY_FULL', message: cap.message || 'لا توجد مقاعد متاحة حاليًا' } };
      }
    }

    const now = new Date().toISOString();
    const booking = {
      ...payload,
      id: String(input.newId),
      userId: String(input.userId),
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };
    if (local.bookings.has(booking.id)) {
      throw httpError(409, 'BOOKING_ID_CONFLICT', 'معرّف الحجز موجود ولا يُستبدل');
    }
    local.bookings.set(booking.id, booking);
    if (input.idemKey) {
      local.idempotencyKeys.set(idemId(input.userId, input.idemKey), {
        bookingId: booking.id,
        userId: String(input.userId),
        key: String(input.idemKey),
        operation: 'booking.create',
        fingerprint,
        at: now,
      });
    }
    rememberAudit(local, {
      actorUserId: input.userId,
      action: 'booking.create',
      targetType: 'booking',
      targetId: booking.id,
      serviceType: booking.serviceType || booking.type,
    });
    if (booking.providerId) {
      rememberMessage(local, booking.providerId, 'حجز جديد', 'بانتظار القبول', {
        type: 'booking',
        bookingId: booking.id,
      });
    }
    return { status: 201, body: booking };
  }, { lock: serviceId ? `service:${serviceId}` : `booking:${input.userId}` });
}

async function patchBooking(domainStore, input) {
  const preview = await domainStore.getDoc('bookings', input.id);
  const serviceLock = preview && preview.payload && preview.payload.serviceId
    ? `service:${preview.payload.serviceId}`
    : `booking:${input.id}`;
  return domainStore.withUnit(UNIT_KEYS, (local) => {
    const existing = local.bookings.get(input.id);
    if (!existing) return { status: 404, body: { message: 'الحجز غير موجود' } };
    const isProvider = String(existing.providerId || '') === String(input.userId);
    const isCustomer = String(existing.userId || '') === String(input.userId);
    if (!isProvider && !isCustomer) return { status: 403, body: { message: 'غير مصرح بتعديل هذا الحجز' } };
    const body = input.body && typeof input.body === 'object' ? input.body : {};
    const nextStatus = body.status != null ? String(body.status) : null;
    const prevStatus = String(existing.status || 'pending');
    if (nextStatus && nextStatus !== prevStatus) {
      if (isCustomer && !isProvider) {
        if (nextStatus !== 'cancelled') {
          return { status: 403, body: { message: 'يمكن للعميل إلغاء الحجز فقط (حالة cancelled)' } };
        }
        if (!bookingOccupancy.canCustomerCancelBooking(prevStatus)) {
          return { status: 400, body: { message: 'لا يمكن إلغاء الحجز في هذه المرحلة' } };
        }
      } else if (isProvider && !bookingOccupancy.canProviderBookingTransition(prevStatus, nextStatus)) {
        return { status: 400, body: { message: `انتقال غير مسموح من ${prevStatus} إلى ${nextStatus}` } };
      }
    }
    const updated = {
      ...existing,
      id: input.id,
      updatedAt: new Date().toISOString(),
    };
    if (nextStatus) updated.status = nextStatus;
    if (body.notes != null) updated.notes = body.notes;
    local.bookings.set(input.id, updated);
    if (
      nextStatus
      && nextStatus !== prevStatus
      && verticalTxnPrimitives.isTerminalReleaseStatus(nextStatus)
      && !verticalTxnPrimitives.isTerminalReleaseStatus(prevStatus)
    ) {
      verticalTxnRelease.releaseVerticalReservations(local, updated);
      local.bookings.set(input.id, updated);
      const svcId = String(updated.serviceId || '');
      if (svcId && local.services.has(svcId)) local.services.set(svcId, local.services.get(svcId));
      rememberAudit(local, {
        actorUserId: input.userId,
        action: 'booking.release',
        targetType: 'booking',
        targetId: input.id,
        from: prevStatus,
        to: nextStatus,
      });
    }
    return { status: 200, body: updated };
  }, { lock: serviceLock });
}

module.exports = { createBooking, patchBooking, fingerprintOf };
