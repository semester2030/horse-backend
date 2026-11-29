'use strict';

/**
 * JSON-store booking commands. HTTP handlers only translate the outcome.
 * Persistence happens here through the injected saveStore, inside the same operation.
 */
async function createJsonBooking(ctx) {
  const {
    store,
    body,
    userId,
    idemKey,
    newId,
    saveStore,
    notifyEvent,
    bookingOccupancy,
    verticalTxnPrimitives,
    verticalFeedStock,
    verticalEquipmentRental,
    verticalTrainingCapacity,
  } = ctx;
  const kind = String(body.type || body.serviceType || '')
    .trim()
    .toLowerCase();
  let payload = { ...body };
  const serviceId = String(body.serviceId || '').trim();

  if (idemKey) {
    const hit = verticalTxnPrimitives.idempotencyLookup(store, userId, idemKey);
    if (hit?.bookingId) {
      const existingBooking = store.bookings.get(String(hit.bookingId));
      if (existingBooking) return { status: 200, body: existingBooking };
    }
  }

  if (kind === 'stable' || kind === 'boarding') {
    if (!serviceId) return { status: 400, body: { message: 'serviceId مطلوب لحجز الإيواء' } };
    const service = store.services.get(serviceId);
    if (!service) return { status: 404, body: { message: 'خدمة الإيواء غير موجودة' } };
    if (!bookingOccupancy.isStableService(service)) {
      return { status: 400, body: { message: 'الخدمة ليست مرفق إيواء' } };
    }
    payload = bookingOccupancy.normalizeStableBookingPayload(body, service);
    if (!payload.startDate || !payload.endDate) {
      return { status: 400, body: { message: 'تاريخ البداية والنهاية مطلوبان' } };
    }
    const startKey = bookingOccupancy.toDayKey(payload.startDate);
    const endKey = bookingOccupancy.toDayKey(payload.endDate);
    if (!startKey || !endKey) return { status: 400, body: { message: 'تواريخ الإيواء غير صالحة' } };
    if (endKey < startKey) {
      return { status: 400, body: { message: 'تاريخ النهاية يجب أن يكون بعد تاريخ البداية أو يساويه' } };
    }
    const occupancy = verticalTxnPrimitives.withLock(
      `stable-occupancy:${serviceId}`,
      () => bookingOccupancy.evaluateStableOccupancy({
        service,
        bookings: [...store.bookings.values()],
        startDate: payload.startDate,
        endDate: payload.endDate,
        spacesRequested: payload.spacesRequested,
      }),
    );
    if (!occupancy.ok) {
      return {
        status: 409,
        body: {
          code: 'OCCUPANCY_FULL',
          message: occupancy.message || 'الفترة غير متاحة',
          totalSpaces: occupancy.totalSpaces,
          availableSpaces: occupancy.minAvailable,
          minAvailable: occupancy.minAvailable,
          peakUsed: occupancy.peakUsed,
          days: occupancy.days,
        },
      };
    }
  } else if (kind === 'transportation' || kind === 'transport') {
    if (!serviceId) return { status: 400, body: { message: 'serviceId مطلوب لحجز النقل' } };
    const service = store.services.get(serviceId);
    if (!service) return { status: 404, body: { message: 'خدمة النقل غير موجودة' } };
    payload = bookingOccupancy.normalizeTransportationBookingPayload(body);
    payload.serviceId = serviceId;
    payload.providerId = payload.providerId || service.providerId;
    const origin = payload.details?.origin;
    const destination = payload.details?.destination;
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
    const bookingDate = payload.bookingDate || payload.details?.bookingDate || payload.startDate || new Date().toISOString();
    payload.bookingDate = bookingDate;
    const cap = bookingOccupancy.evaluateTransportCapacity({
      service,
      bookings: [...store.bookings.values()],
      unitsRequested: bookingOccupancy.unitsRequestedOf(payload),
      bookingDate,
    });
    if (!cap.ok) {
      return {
        status: 409,
        body: {
          code: 'TRANSPORT_CAPACITY',
          message: cap.message || 'سعة النقل غير كافية',
          capacity: cap.capacity,
          available: cap.available,
          used: cap.used,
        },
      };
    }
  } else if (kind === 'veterinary' || kind === 'vet') {
    if (!serviceId) return { status: 400, body: { message: 'serviceId مطلوب للحجز البيطري' } };
    const service = store.services.get(serviceId);
    if (!service) return { status: 404, body: { message: 'العيادة غير موجودة' } };
    payload.type = 'veterinary';
    payload.serviceType = 'veterinary';
    payload.serviceId = serviceId;
    payload.providerId = payload.providerId || service.providerId;
    const bookingDate = payload.bookingDate || payload.details?.bookingDate || payload.startDate;
    if (!bookingDate) return { status: 400, body: { message: 'تاريخ الموعد مطلوب' } };
    payload.bookingDate = bookingDate;
    const details = payload.details && typeof payload.details === 'object' ? { ...payload.details } : {};
    const appointmentTime = payload.appointmentTime || details.appointmentTime || details.timeSlot || '';
    if (appointmentTime) {
      payload.appointmentTime = appointmentTime;
      details.appointmentTime = appointmentTime;
    }
    payload.details = details;
    const vetCheck = bookingOccupancy.evaluateVetAvailability({
      service,
      bookings: [...store.bookings.values()],
      bookingDate,
      appointmentTime,
    });
    if (!vetCheck.ok) {
      return {
        status: 409,
        body: {
          code: vetCheck.code || 'VET_UNAVAILABLE',
          message: vetCheck.message || 'الموعد غير متاح',
        },
      };
    }
  } else if (kind === 'feed' || kind === 'nutrition' || kind === 'forage') {
    if (!serviceId) return { status: 400, body: { message: 'serviceId مطلوب لطلب الأعلاف' } };
    const service = store.services.get(serviceId);
    if (!service) return { status: 404, body: { message: 'خدمة الأعلاف غير موجودة' } };
    payload.type = 'feed';
    payload.serviceType = 'feed';
    payload.serviceId = serviceId;
    payload.providerId = payload.providerId || service.providerId;
    payload.transactionKind = 'order';
    const details = payload.details && typeof payload.details === 'object' ? { ...payload.details } : {};
    const productId = String(details.productId || payload.productId || '').trim();
    const quantity = Math.floor(Number(details.quantity ?? payload.quantity ?? 0));
    if (!productId) return { status: 400, body: { message: 'productId مطلوب لطلب الأعلاف' } };
    if (!Number.isFinite(quantity) || quantity < 1) return { status: 400, body: { message: 'كمية غير صالحة' } };
    details.productId = productId;
    details.quantity = quantity;
    details.transactionKind = 'order';
    payload.details = details;
    payload.quantity = quantity;
    const stock = verticalFeedStock.reserveFeedStock({ service, productId, quantity });
    if (!stock.ok) {
      return {
        status: 409,
        body: {
          code: stock.code || 'OUT_OF_STOCK',
          message: stock.message || 'المخزون غير كافٍ',
          available: stock.available,
        },
      };
    }
    payload.stockDeducted = true;
    payload.stockReserved = true;
    payload.stockReservedQty = stock.reserved;
    store.services.set(serviceId, service);
    try {
      const { syncServiceToPlaces } = require('../../../geo_discovery/adapters/vertical_place_adapter');
      syncServiceToPlaces(store, service);
    } catch (_) {
      /* place sync optional */
    }
  } else if (kind === 'equipment' || kind === 'rental') {
    if (!serviceId) return { status: 400, body: { message: 'serviceId مطلوب لطلب المعدات' } };
    const service = store.services.get(serviceId);
    if (!service) return { status: 404, body: { message: 'خدمة المعدات غير موجودة' } };
    payload.type = 'equipment';
    payload.serviceType = 'equipment';
    payload.serviceId = serviceId;
    payload.providerId = payload.providerId || service.providerId;
    const details = payload.details && typeof payload.details === 'object' ? { ...payload.details } : {};
    const equipmentId = String(details.equipmentId || payload.equipmentId || '').trim();
    if (!equipmentId) return { status: 400, body: { message: 'equipmentId مطلوب' } };
    const startDate = payload.startDate || details.startDate || payload.bookingDate;
    const endDate = payload.endDate || details.endDate || startDate;
    const quantity = Math.floor(Number(details.quantity ?? payload.quantity ?? 1));
    details.equipmentId = equipmentId;
    details.quantity = Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
    if (startDate) {
      details.startDate = startDate;
      payload.startDate = startDate;
    }
    if (endDate) {
      details.endDate = endDate;
      payload.endDate = endDate;
    }
    payload.details = details;
    const gate = verticalEquipmentRental.evaluateAndAuthorizeEquipmentRental({
      service,
      bookings: [...store.bookings.values()],
      equipmentId,
      startDate,
      endDate,
      quantity: details.quantity,
      body: { ...body, details },
    });
    if (!gate.ok) {
      return {
        status: 409,
        body: {
          code: gate.code || 'RENTAL_CONFLICT',
          message: gate.message || 'الفترة غير متاحة',
          capacity: gate.capacity,
          used: gate.used,
        },
      };
    }
    payload.transactionKind = gate.transactionKind || 'rental';
    payload.commercialMode = gate.commercialMode;
    details.transactionKind = payload.transactionKind;
    details.commercialMode = gate.commercialMode;
    payload.details = details;
    if (payload.transactionKind === 'sale') {
      payload.rental = false;
      details.fulfillment = 'sale';
    } else {
      payload.rental = true;
      details.fulfillment = 'rental';
    }
  } else if (kind === 'training' || kind === 'trainer') {
    if (!serviceId) return { status: 400, body: { message: 'serviceId مطلوب لحجز التدريب' } };
    const service = store.services.get(serviceId);
    if (!service) return { status: 404, body: { message: 'خدمة التدريب غير موجودة' } };
    payload.type = 'training';
    payload.serviceType = 'training';
    payload.serviceId = serviceId;
    payload.providerId = payload.providerId || service.providerId;
    payload.transactionKind = 'booking';
    const details = payload.details && typeof payload.details === 'object' ? { ...payload.details } : {};
    const programId = String(details.programId || payload.programId || '').trim();
    if (programId) details.programId = programId;
    payload.details = details;
    const cap = verticalTrainingCapacity.evaluateTrainingCapacity({
      service,
      bookings: [...store.bookings.values()],
      programId,
    });
    if (!cap.ok) {
      return {
        status: 409,
        body: {
          code: cap.code || 'CAPACITY_FULL',
          message: cap.message || 'لا توجد مقاعد متاحة حاليًا',
          capacity: cap.capacity,
          used: cap.used,
        },
      };
    }
  }

  const bookingId = newId();
  const now = new Date().toISOString();
  const booking = {
    id: bookingId,
    ...payload,
    userId,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };
  store.bookings.set(bookingId, booking);
  if (idemKey) verticalTxnPrimitives.idempotencyRemember(store, userId, idemKey, bookingId);
  verticalTxnPrimitives.appendAudit(store, newId, {
    actorUserId: userId,
    action: 'booking.create',
    targetType: 'booking',
    targetId: bookingId,
    serviceType: booking.serviceType || booking.type,
    transactionKind: booking.transactionKind || null,
  });
  if (booking.providerId) {
    await notifyEvent(
      booking.providerId,
      'حجز جديد',
      `${booking.serviceName || booking.type || 'خدمة'} — بانتظار القبول`,
      { type: 'booking', bookingId, status: 'pending' },
    );
  }
  saveStore();
  return { status: 201, body: booking };
}

async function patchJsonBooking(ctx) {
  const {
    store,
    bookingId,
    userId,
    body,
    saveStore,
    notifyEvent,
    bookingOccupancy,
    verticalTxnPrimitives,
    verticalTxnRelease,
  } = ctx;
  const existing = store.bookings.get(bookingId);
  if (!existing) return { status: 404, body: { message: 'الحجز غير موجود' } };
  const isProvider = String(existing.providerId || '') === userId;
  const isCustomer = String(existing.userId || '') === userId;
  if (!isProvider && !isCustomer) {
    return { status: 403, body: { message: 'غير مصرح بتعديل هذا الحجز' } };
  }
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
    } else if (isProvider) {
      if (!bookingOccupancy.canProviderBookingTransition(prevStatus, nextStatus)) {
        return { status: 400, body: { message: `انتقال غير مسموح من ${prevStatus} إلى ${nextStatus}` } };
      }
    }
  }
  const updated = {
    ...existing,
    id: bookingId,
    userId: existing.userId,
    providerId: existing.providerId,
    serviceId: existing.serviceId,
    type: existing.type,
    serviceType: existing.serviceType || existing.type,
    updatedAt: new Date().toISOString(),
  };
  if (nextStatus) updated.status = nextStatus;
  if (isProvider || isCustomer) {
    if (body.notes != null) updated.notes = body.notes;
  }
  const touchesStableSchedule =
    body.startDate != null ||
    body.endDate != null ||
    body.spacesRequested != null ||
    (body.details &&
      (body.details.startDate != null ||
        body.details.endDate != null ||
        body.details.spacesRequested != null));
  if (touchesStableSchedule) {
    if (!isProvider) return { status: 403, body: { message: 'تعديل التواريخ للمزوّد فقط' } };
    if (!bookingOccupancy.isStableBooking(updated)) {
      return { status: 400, body: { message: 'تعديل الفترة متاح لإيواء فقط' } };
    }
    const service = store.services.get(String(updated.serviceId || ''));
    if (!service) return { status: 404, body: { message: 'خدمة الإيواء غير موجودة' } };
    const merged = bookingOccupancy.normalizeStableBookingPayload({ ...updated, ...body }, service);
    const occupancy = verticalTxnPrimitives.withLock(
      `stable-occupancy:${String(updated.serviceId || '')}`,
      () => bookingOccupancy.evaluateStableOccupancy({
        service,
        bookings: [...store.bookings.values()],
        startDate: merged.startDate,
        endDate: merged.endDate,
        spacesRequested: merged.spacesRequested,
        excludeBookingId: bookingId,
      }),
    );
    if (!occupancy.ok) {
      return {
        status: 409,
        body: {
          code: 'OCCUPANCY_FULL',
          message: occupancy.message || 'الفترة غير متاحة',
          totalSpaces: occupancy.totalSpaces,
          availableSpaces: occupancy.minAvailable,
          minAvailable: occupancy.minAvailable,
          days: occupancy.days,
        },
      };
    }
    Object.assign(updated, {
      startDate: merged.startDate,
      endDate: merged.endDate,
      spacesRequested: merged.spacesRequested,
      bookingDate: merged.bookingDate,
      details: merged.details,
    });
  }
  store.bookings.set(bookingId, updated);
  if (
    nextStatus &&
    nextStatus !== prevStatus &&
    verticalTxnPrimitives.isTerminalReleaseStatus(nextStatus) &&
    !verticalTxnPrimitives.isTerminalReleaseStatus(prevStatus)
  ) {
    verticalTxnRelease.releaseVerticalReservations(store, updated);
    store.bookings.set(bookingId, updated);
    const svcId = String(updated.serviceId || '');
    if (svcId && store.services.has(svcId)) {
      try {
        const { syncServiceToPlaces } = require('../../../geo_discovery/adapters/vertical_place_adapter');
        syncServiceToPlaces(store, store.services.get(svcId));
      } catch (_) {
        /* optional */
      }
    }
    verticalTxnPrimitives.appendAudit(store, null, {
      actorUserId: userId,
      action: 'booking.release',
      targetType: 'booking',
      targetId: bookingId,
      from: prevStatus,
      to: nextStatus,
    });
  }
  if (nextStatus && nextStatus !== prevStatus) {
    if (isProvider && existing.userId) {
      await notifyEvent(existing.userId, 'تحديث حجزك', `الحالة: ${nextStatus}`, {
        type: 'booking', bookingId, status: nextStatus,
      });
    }
    if (isCustomer && nextStatus === 'cancelled' && existing.providerId) {
      await notifyEvent(existing.providerId, 'إلغاء حجز', 'ألقى العميل حجزه', {
        type: 'booking', bookingId, status: 'cancelled',
      });
    }
  }
  saveStore();
  return { status: 200, body: updated };
}

module.exports = { createJsonBooking, patchJsonBooking };
