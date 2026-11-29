'use strict';

/**
 * Order commands. The HTTP route maps the returned status and body.
 * saveStore / persistOrder run inside the command, not after the handler returns.
 */
async function placeCheckout(ctx) {
  const {
    commerceStore,
    store,
    userId,
    authUser,
    checkoutKey,
    shippingAddress,
    paymentMethod,
    contentHash,
    deliverCommerceOutbox,
    saveStoreAuxiliary,
    getOrCreateCart,
    marketplaceCommerce,
    notifyEvent,
    newId,
    saveStore,
  } = ctx;

  if (commerceStore) {
    const buyer = authUser || store.users.get(userId) || {};
    const result = await commerceStore.checkout({
      userId,
      idempotencyKey: checkoutKey,
      shippingAddress,
      paymentMethod,
      customerName: String(buyer.name || buyer.displayName || buyer.email || 'عميل'),
      customerPhone: String(buyer.phone || ''),
    });
    if (!result.ok) {
      return {
        status: result.status,
        body: { message: result.message, code: result.code, issues: result.issues },
      };
    }
    for (const order of result.orders || []) store.orders.set(order.id, order);
    if (!result.replay && result.stock) {
      for (const row of result.stock) {
        const product = store.catalogItems.get(row.id);
        if (product && row.stock_quantity != null) product.stockQuantity = Number(row.stock_quantity);
      }
      store.carts.set(userId, { userId, items: [], updatedAt: new Date().toISOString() });
    }
    if (checkoutKey) {
      if (!store.checkoutAttempts) store.checkoutAttempts = new Map();
      store.checkoutAttempts.set(`${userId}::${checkoutKey}`, {
        orderIds: (result.orders || []).map((order) => order.id),
        contentHash,
        at: new Date().toISOString(),
      });
    }
    try {
      await deliverCommerceOutbox();
    } catch (err) {
      console.error('[commerce] outbox', err && err.message ? err.message : err);
    }
    saveStoreAuxiliary();
    return { status: result.status, body: { orders: result.orders, replay: !!result.replay } };
  }

  if (checkoutKey) {
    if (!store.checkoutAttempts) store.checkoutAttempts = new Map();
    const previous = store.checkoutAttempts.get(`${userId}::${checkoutKey}`);
    if (previous && previous.contentHash && previous.contentHash !== contentHash) {
      return {
        status: 409,
        body: { message: 'مفتاح التكرار لا يطابق محتوى الطلب', code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' },
      };
    }
    if (previous && Array.isArray(previous.orderIds)) {
      const replayed = previous.orderIds.map((orderId) => store.orders.get(orderId)).filter(Boolean);
      if (replayed.length > 0) return { status: 200, body: { orders: replayed, replay: true } };
    }
  }
  const cart = getOrCreateCart(store, userId);
  if (!cart.items || cart.items.length === 0) return { status: 400, body: { message: 'السلة فارغة' } };
  if (paymentMethod === 'card') {
    return { status: 400, body: { message: 'الدفع بالبطاقة غير متاح حالياً — استخدم الدفع عند الاستلام' } };
  }
  const buyer = authUser || store.users.get(userId) || {};
  const customerName = String(buyer.name || buyer.displayName || buyer.email || 'عميل');
  const customerPhone = String(buyer.phone || '');
  const catalogMap = new Map();
  for (const line of cart.items) {
    const pid = String(line.catalogItemId || '');
    if (!catalogMap.has(pid)) {
      const product = store.catalogItems.get(pid);
      if (product) catalogMap.set(pid, product);
    }
  }
  const validated = marketplaceCommerce.validateCartLines(cart.items, catalogMap, { forUserId: userId });
  if (!validated.ok) {
    const issue = validated.issues[0] || {};
    return {
      status: validated.status || 409,
      body: {
        message: issue.message || 'تعذر إتمام الطلب — تحقق من السلة',
        issues: validated.issues,
        code: issue.code || 'CART_INVALID',
      },
    };
  }
  for (const line of validated.lines) {
    marketplaceCommerce.clearCartHold(line.product, userId);
    marketplaceCommerce.decrementStock(line.product, line.quantity);
    store.catalogItems.set(line.product.id, line.product);
  }
  const created = [];
  for (const group of validated.orders) {
    const lines = group.lines;
    const orderLines = lines.map((line) => ({
      catalogItemId: line.catalogItemId,
      quantity: line.quantity,
      title: line.title,
      unitPrice: line.unitPrice,
      currency: line.currency,
      imageUrl: line.imageUrl,
    }));
    const orderId = newId();
    const order = {
      id: orderId,
      userId,
      sellerId: group.sellerId,
      customerName,
      customerPhone,
      lines: orderLines,
      total: group.total,
      currency: lines[0].currency,
      status: 'placed',
      paymentMethod: 'cash',
      paymentStatus: 'unpaid',
      stockDeducted: true,
      shippingAddress,
      trackingNumber: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.orders.set(orderId, order);
    created.push(order);
    await notifyEvent(
      group.sellerId,
      'طلب متجر جديد',
      `${orderLines.length} صنف · ${order.total} ر.س`,
      { type: 'order', orderId, status: 'placed', paymentStatus: 'unpaid' },
    );
  }
  if (created.length === 0) {
    for (const line of validated.lines) {
      marketplaceCommerce.restoreStock(line.product, line.quantity);
      store.catalogItems.set(line.product.id, line.product);
    }
    return { status: 400, body: { message: 'تعذر إنشاء الطلب — بائع غير محدد' } };
  }
  store.carts.set(userId, { userId, items: [], updatedAt: new Date().toISOString() });
  if (checkoutKey) {
    store.checkoutAttempts.set(`${userId}::${checkoutKey}`, {
      orderIds: created.map((order) => order.id),
      contentHash,
      at: new Date().toISOString(),
    });
  }
  saveStore();
  return { status: 201, body: { orders: created } };
}

async function patchOrder(ctx) {
  const {
    commerceStore,
    store,
    orderId,
    userId,
    body,
    deliverCommerceOutbox,
    saveStoreAuxiliary,
    marketplaceCommerce,
    notifyEvent,
    persistOrder,
    stockSnapshot,
    stockDeltas,
  } = ctx;
  if (commerceStore) {
    const result = await commerceStore.transitionOrder({
      id: orderId,
      actorId: userId,
      confirmCollection: body.confirmCollection === true,
      nextStatus: body.status != null ? String(body.status) : null,
      trackingNumber: body.trackingNumber,
    });
    if (!result.ok) return { status: result.status, body: { message: result.message, code: result.code } };
    store.orders.set(orderId, result.order);
    for (const row of result.stock || []) {
      const product = store.catalogItems.get(row.id);
      if (product && row.stock_quantity != null) product.stockQuantity = Number(row.stock_quantity);
    }
    try {
      await deliverCommerceOutbox();
    } catch (err) {
      console.error('[commerce] outbox', err && err.message ? err.message : err);
    }
    saveStoreAuxiliary();
    return { status: 200, body: result.order };
  }
  const existing = store.orders.get(orderId);
  if (existing) store.orders.set(orderId, existing);
  if (!existing) return { status: 404, body: { message: 'الطلب غير موجود' } };
  const isSeller = String(existing.sellerId || '') === userId;
  const isCustomer = String(existing.userId || '') === userId;
  if (!isSeller && !isCustomer) return { status: 403, body: { message: 'غير مصرح' } };
  if (body.confirmCollection === true) {
    if (!isSeller) return { status: 403, body: { message: 'تأكيد التحصيل للبائع فقط' } };
    if (body.status != null && String(body.status) !== existing.status) {
      return { status: 400, body: { message: 'لا يُجمع تغيير الحالة مع التحصيل في الطلب نفسه' } };
    }
    const collection = marketplaceCommerce.assertCashCollection(existing);
    if (!collection.ok) return { status: collection.status, body: { message: collection.message } };
    const collected = {
      ...existing,
      paymentStatus: 'collected',
      collectedBy: userId,
      collectedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.orders.set(orderId, collected);
    if (existing.userId) {
      await notifyEvent(existing.userId, 'تأكيد التحصيل', 'تم تحصيل مبلغ الطلب عند الاستلام', {
        type: 'order', orderId, paymentStatus: 'collected',
      });
    }
    await persistOrder(collected, []);
    return { status: 200, body: collected };
  }
  const nextStatus = body.status != null ? String(body.status) : null;
  if (!nextStatus) {
    if (isSeller && body.trackingNumber != null) {
      const patched = {
        ...existing,
        trackingNumber: String(body.trackingNumber),
        updatedAt: new Date().toISOString(),
      };
      store.orders.set(orderId, patched);
      await persistOrder(patched, []);
      return { status: 200, body: patched };
    }
    return { status: 400, body: { message: 'status مطلوب' } };
  }
  const beforeStock = stockSnapshot();
  const result = marketplaceCommerce.applyOrderStatusChange({
    order: existing,
    nextStatus,
    catalogItems: store.catalogItems,
    role: isSeller ? 'seller' : 'customer',
    trackingNumber: isSeller ? body.trackingNumber : undefined,
  });
  if (!result.ok) return { status: 400, body: { message: result.message } };
  store.orders.set(orderId, result.order);
  if (result.changed) {
    const peer = isSeller ? existing.userId : existing.sellerId;
    if (peer) {
      await notifyEvent(peer, 'تحديث طلب المتجر', `الحالة: ${result.order.status}`, {
        type: 'order', orderId, status: result.order.status,
      });
    }
  }
  await persistOrder(result.order, stockDeltas(beforeStock));
  return { status: 200, body: result.order };
}

module.exports = { placeCheckout, patchOrder };
