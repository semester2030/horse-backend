'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerCrmRoutes(app, deps) {
  const { auth, domainStore, id, requireSessionUser, runLazyExpiry, saveStore, store } = deps;
app.post('/crm/contact-leads', auth, requireSessionUser, async (req, res, next) => {
    try {
    const catalogItemId = String(req.body?.catalogItemId || '').trim();
    const channel = String(req.body?.channel || 'phone').trim().toLowerCase();
    if (!catalogItemId) {
      return res.status(400).json({ message: 'catalogItemId مطلوب' });
    }
    const item = store.catalogItems.get(catalogItemId);
    if (!item) return res.status(404).json({ message: 'المنتج غير موجود' });
    const cat = String(item.category || '');
    if (cat !== 'feed' && cat !== 'equipment') {
      return res.status(400).json({
        message: 'تسجيل الاهتمام متاح لأعلاف والمعدات فقط',
      });
    }
    const sellerId = String(item.sellerId || '');
    if (!sellerId) {
      return res.status(400).json({ message: 'البائع غير محدد' });
    }
    if (sellerId === req.authUserId) {
      return res.status(400).json({ message: 'لا يمكن تسجيل اهتمام على منتجك' });
    }
    const buyer = req.authUser || store.users.get(req.authUserId) || {};
    const leadId = id();
    const lead = {
      id: leadId,
      source: 'contact',
      type: cat === 'feed' ? 'feed_contact' : 'equipment_contact',
      catalogItemId,
      serviceName: item.name || '',
      category: cat,
      channel: channel === 'whatsapp' ? 'whatsapp' : 'phone',
      sellerId,
      userId: req.authUserId,
      customerName: String(buyer.name || buyer.displayName || buyer.email || 'عميل'),
      customerPhone: String(buyer.phone || ''),
      status: 'open',
      createdAt: new Date().toISOString(),
    };
    const notice = {
      id: `notice:contact_lead:${leadId}:${sellerId}`,
      userId: sellerId,
      fromUserId: 'system',
      toUserId: sellerId,
      text: `${cat === 'feed' ? 'اهتمام بمنتج أعلاف' : 'اهتمام بمعدة'}\n${lead.customerName} تواصل عبر ${lead.channel} — ${lead.serviceName}`,
      kind: 'notification',
      meta: { type: 'contact_lead', leadId, catalogItemId },
      createdAt: lead.createdAt,
      read: false,
    };
    if (domainStore) {
      await domainStore.withUnit(['contactLeads'], async (local, client) => {
        local.contactLeads.set(leadId, lead);
        await domainStore.appendDoc(client, 'messages', notice.id, notice);
      }, { lock: `lead:${leadId}` });
    } else {
      if (!store.contactLeads) store.contactLeads = new Map();
      store.contactLeads.set(leadId, lead);
      if (!Array.isArray(store.messages)) store.messages = [];
      store.messages.push(notice);
      saveStore();
    }
    res.status(201).json(lead);
    } catch (err) { next(err); }
  });

app.get('/crm/leads', auth, requireSessionUser, async (req, res, next) => {
    try {
    if (!domainStore && runLazyExpiry()) saveStore();
    const userId = String(req.query.userId || '').trim();
    if (!userId) {
      return res.status(400).json({ message: 'userId مطلوب' });
    }
    if (userId !== req.authUserId) {
      return res.status(403).json({ message: 'لا يمكن جلب طلبات مقدم خدمة آخر' });
    }
    const bookingSource = domainStore ? await domainStore.readMap('bookings') : store.bookings;
    const bookingLeads = [...bookingSource.values()]
      .filter(
        (b) =>
          String(b.providerId || '') === userId &&
          String(b.status || 'pending') === 'pending',
      )
      .map((b) => {
        const details =
          b.details && typeof b.details === 'object' ? b.details : {};
        const origin =
          details.origin && typeof details.origin === 'object'
            ? details.origin
            : null;
        const destination =
          details.destination && typeof details.destination === 'object'
            ? details.destination
            : null;
        return {
          id: b.id,
          source: 'booking',
          type: b.type || b.serviceType,
          serviceId: b.serviceId,
          serviceName: b.serviceName || details.serviceName,
          customerName: b.customerName || details.customerName,
          customerPhone: b.customerPhone || details.customerPhone,
          totalPrice: b.totalPrice,
          bookingDate: b.bookingDate,
          startDate: b.startDate || details.startDate,
          endDate: b.endDate || details.endDate,
          spacesRequested: b.spacesRequested || details.spacesRequested || 1,
          paymentMethod: b.paymentMethod || details.paymentMethod,
          city: b.city || details.city,
          address: b.address || details.address || b.fullAddress,
          notes: b.notes || details.notes,
          originAddress: origin?.address || null,
          destinationAddress: destination?.address || null,
          origin,
          destination,
          horseType: details.horseType,
          numberOfHorses: details.numberOfHorses,
          headCount: details.headCount,
          birdCount: details.birdCount,
          unitsRequested: details.unitsRequested,
          species: details.species,
          camelAgeGrade: details.camelAgeGrade,
          camelTransportMode: details.camelTransportMode,
          falconCarrierType: details.falconCarrierType,
          createdAt: b.createdAt,
          userId: b.userId,
          status: b.status || 'pending',
        };
      });

    const orderLeads = [...store.orders.values()]
      .filter(
        (o) =>
          String(o.sellerId || '') === userId &&
          ['paid', 'preparing'].includes(String(o.status || '')),
      )
      .map((o) => ({
        id: o.id,
        source: 'order',
        type: 'supplies_order',
        serviceName: `طلب أدوات (${(o.lines || []).length} صنف)`,
        customerName: o.customerName || '',
        customerPhone: o.customerPhone || '',
        totalPrice: o.total,
        createdAt: o.createdAt,
        userId: o.userId,
        status: o.status,
      }));

    const contactSource = domainStore ? await domainStore.readMap('contactLeads') : (store.contactLeads || new Map());
    const contactLeads = [...contactSource.values()]
      .filter(
        (l) =>
          String(l.sellerId || '') === userId &&
          String(l.status || 'open') === 'open',
      )
      .map((l) => ({
        id: l.id,
        source: 'contact',
        type: l.type,
        serviceName: l.serviceName,
        catalogItemId: l.catalogItemId,
        channel: l.channel,
        customerName: l.customerName || '',
        customerPhone: l.customerPhone || '',
        createdAt: l.createdAt,
        userId: l.userId,
        status: l.status || 'open',
      }));

    const leads = [...bookingLeads, ...orderLeads, ...contactLeads].sort((a, b) => {
      const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    });
    res.json(leads);
    } catch (err) { next(err); }
  });
}

module.exports = { registerCrmRoutes };
