'use strict';

function createNotificationRuntime(deps) {
  const {
    getStore,
    getDomainStore,
    getCommerceStore,
    getIdentityStore,
    newId,
    opsNotify,
    ensureCommerceHydrated,
  } = deps;

  async function mirrorDurableNotification(note) {
    if (!note || !note.userId) return;
    const store = getStore();
    const domainStore = getDomainStore();
    const eventId = String(note.eventId || '');
    const title = String(note.title || 'تنبيه').trim();
    const body = String(note.body || '').trim();
    const msg = {
      id: eventId || newId(),
      fromUserId: 'system',
      toUserId: String(note.userId),
      text: body ? `${title}\n${body}` : title,
      kind: 'notification',
      meta: note.meta && typeof note.meta === 'object' ? note.meta : {},
      createdAt: note.createdAt || new Date().toISOString(),
      read: false,
    };
    if (domainStore) {
      await domainStore.withUnit(['messages'], (local) => {
        if (!Array.isArray(local.messages)) local.messages = [];
        if (local.messages.some((row) => row.id === msg.id)) return;
        local.messages.push(msg);
      }, { lock: `message:${msg.id}` });
      return;
    }
    if (!Array.isArray(store.messages)) store.messages = [];
    if (eventId && store.messages.some((row) => row.id === eventId)) return;
    store.messages.push(msg);
  }

  async function deliverCommerceOutbox() {
    const commerceStore = getCommerceStore();
    const domainStore = getDomainStore();
    if (!commerceStore) return [];
    const delivered = await commerceStore.drainOutbox();
    for (const note of delivered || []) {
      try {
        await mirrorDurableNotification(note);
      } catch (err) {
        console.error('[commerce] notification mirror', err && err.message ? err.message : err);
      }
    }
    if (domainStore && typeof commerceStore.pendingOutbox === 'function') {
      const audits = await commerceStore.pendingOutbox('audit');
      for (const row of audits) {
        const event = row.payload && typeof row.payload === 'object' ? row.payload : {};
        const auditId = String(event.id || row.event_id);
        await domainStore.withUnit(['auditEvents'], async (local, client) => {
          await domainStore.appendDoc(client, 'auditEvents', auditId, {
            id: auditId,
            at: event.at || new Date().toISOString(),
            actorType: event.actorType || 'admin',
            actorId: event.actorId || '',
            actorName: event.actorName || '',
            action: event.action || 'audit',
            entityType: event.entityType || '',
            entityId: event.entityId || '',
            note: event.note || '',
            meta: event.meta || {},
          });
        }, { lock: `audit:${auditId}` });
        await commerceStore.markOutboxDelivered(row.event_id);
      }
    }
    return delivered || [];
  }

  let noticeTimer = null;
  let noticeInFlight = null;
  let noticeEpoch = 0;
  let noticeClosed = false;
  const noticeMetrics = { pending: 0, stuck: 0 };

  async function deliverIdentityNotices(limit = 20) {
    const identityStore = getIdentityStore();
    const domainStore = getDomainStore();
    if (!identityStore) {
      return { available: false, reason: 'identity-store-missing', delivered: [], failed: [] };
    }
    if (!domainStore) {
      return { available: false, reason: 'domain-store-missing', delivered: [], failed: [] };
    }
    if (typeof identityStore.processPendingNotices !== 'function') {
      return { available: false, reason: 'claim-unavailable', delivered: [], failed: [] };
    }
    const epoch = noticeEpoch;
    return identityStore.processPendingNotices(limit, async (row) => {
      const notice = row.payload && typeof row.payload === 'object' ? row.payload : {};
      const eventId = String(row.event_id || notice.eventId);
      const message = {
        id: `notice:${eventId}`,
        fromUserId: 'system',
        toUserId: String(notice.userId || row.user_id),
        text: `${notice.title || 'تحديث التحقق'}\n${notice.body || ''}`,
        kind: 'notification',
        meta: { type: 'verification', action: notice.action || '', eventId },
        createdAt: notice.at || new Date().toISOString(),
        read: false,
      };
      await domainStore.withUnit(['messages'], async (local, client) => {
        await domainStore.appendDoc(client, 'messages', message.id, message);
      }, { lock: `message:${message.id}` });
    }, () => epoch !== noticeEpoch);
  }

  function startNoticeWorker() {
    const identityStore = getIdentityStore();
    const domainStore = getDomainStore();
    if (noticeClosed || !identityStore || !domainStore || noticeTimer) return false;
    const epoch = noticeEpoch;
    const interval = Math.max(100, Number(process.env.NOTICE_WORKER_INTERVAL_MS) || 1000);
    const tick = () => {
      if (epoch !== noticeEpoch || noticeInFlight) return;
      const run = (async () => {
        await deliverIdentityNotices(20);
        if (epoch === noticeEpoch && typeof identityStore.noticeCounts === 'function') {
          const counts = await identityStore.noticeCounts();
          noticeMetrics.pending = Number(counts.pending) || 0;
          noticeMetrics.stuck = Number(counts.stuck) || 0;
          if (noticeMetrics.stuck > 0) {
            console.error(`[identity] notice worker pending=${noticeMetrics.pending} stuck=${noticeMetrics.stuck}`);
          }
        }
      })().catch((err) => {
        console.error('[identity] notice worker', err && err.message ? err.message : err);
      }).finally(() => {
        if (noticeInFlight === run) noticeInFlight = null;
      });
      noticeInFlight = run;
    };
    tick();
    noticeTimer = setInterval(tick, interval);
    if (typeof noticeTimer.unref === 'function') noticeTimer.unref();
    return true;
  }

  async function stopNoticeWorker() {
    noticeClosed = true;
    noticeEpoch += 1;
    if (noticeTimer) clearInterval(noticeTimer);
    noticeTimer = null;
    if (noticeInFlight) await noticeInFlight;
  }

  async function recoverCommerceOutbox() {
    const commerceStore = getCommerceStore();
    if (!commerceStore) return;
    await ensureCommerceHydrated();
    await deliverCommerceOutbox();
    const rows = await commerceStore.listNotifications();
    for (const note of rows) {
      try {
        await mirrorDurableNotification(note);
      } catch (err) {
        console.error('[commerce] notification mirror', err && err.message ? err.message : err);
      }
    }
  }

  async function notifyEvent(userId, title, body, meta) {
    const domainStore = getDomainStore();
    const store = getStore();
    const kind = meta && meta.type ? String(meta.type) : 'event';
    const entity = meta && (meta.tripId || meta.bookingId || meta.offerId || meta.orderId || meta.requestId || meta.leadId) || 'na';
    const mark = meta && (meta.status || meta.kind || meta.action) || 'event';
    const notice = {
      id: meta && meta.eventId
        ? `notice:${String(meta.eventId)}`
        : `notice:${kind}:${entity}:${mark}:${userId}`,
      userId,
      fromUserId: 'system',
      toUserId: userId,
      text: `${title}\n${body || ''}`,
      kind: 'notification',
      meta: meta || {},
      createdAt: new Date().toISOString(),
      read: false,
    };
    if (domainStore) {
      await domainStore.withUnit(['messages'], async (local, client) => {
        await domainStore.appendDoc(client, 'messages', notice.id, notice);
      }, { lock: `message:${notice.id}` });
      return notice;
    }
    return opsNotify.notifyUser({ store, id: newId }, { userId, title, body, meta });
  }

  return {
    mirrorDurableNotification,
    deliverCommerceOutbox,
    deliverIdentityNotices,
    startNoticeWorker,
    stopNoticeWorker,
    recoverCommerceOutbox,
    notifyEvent,
    noticeWorkerRunning: () => Boolean(noticeTimer),
  };
}

module.exports = { createNotificationRuntime };
