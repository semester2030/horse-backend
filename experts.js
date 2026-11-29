/**
 * شبكة الخبراء المعتمدين
 * — تقديم (هوية إلزامية + شهادات اختيارية)
 * — موافقة → موثوق فوراً
 * — تقييم العملاء (نجمة/عميل واحد قابل للتحديث) + تقييم الإدارة منفصل
 */

const BIO_SHORT_MAX = 220;
const BIO_LONG_MAX = 2000;
const CERT_MAX = 5;
const privileged = require('./privileged_access');

/**
 * Fail-closed. Experts stay off unless EXPERTS_ENABLED is exactly "true".
 * Missing, empty, or any other value keeps the service off.
 * Re-enable only after an explicit owner approval. There is no schedule and no client switch.
 * Do not roll this guard back by itself: a deploy without it would reopen public expert routes.
 */
function expertsFeatureEnabled() {
  const raw = process.env.EXPERTS_ENABLED;
  if (raw == null) return false;
  return String(raw).trim().toLowerCase() === 'true';
}

function expertsAccessGuard(req, res, next) {
  if (expertsFeatureEnabled()) return next();
  return res.status(403).json({
    code: 'FEATURE_DISABLED',
    message: 'الخدمة غير متاحة حاليًا',
  });
}

function ensureRatingsStore(store) {
  if (!store.expertRatings) store.expertRatings = new Map();
}

function applyProfileFields(expert, body) {
  const e = { ...expert };
  if (body.displayName != null) {
    const n = String(body.displayName).trim();
    if (!n) return { error: true, status: 400, message: 'الاسم المعروض مطلوب' };
    e.displayName = n;
  }
  if (body.city != null) e.city = String(body.city).trim();
  if (body.specialties != null) {
    const specs = normalizeSpecs(body.specialties);
    if (!specs.length) return { error: true, status: 400, message: 'تخصص واحد على الأقل مطلوب' };
    e.specialties = specs;
  }
  if (body.bioMode != null) e.bioMode = String(body.bioMode).trim() === 'long' ? 'long' : 'short';
  if (body.bio != null) {
    const bioMax = e.bioMode === 'long' ? BIO_LONG_MAX : BIO_SHORT_MAX;
    let bio = String(body.bio).trim();
    if (!bio) return { error: true, status: 400, message: 'النبذة مطلوبة' };
    if (bio.length > bioMax) bio = bio.slice(0, bioMax);
    e.bio = bio;
  }
  if (body.achievements != null) e.achievements = String(body.achievements).trim();
  if (body.phone != null) e.phone = String(body.phone).trim();
  if (body.whatsapp != null) e.whatsapp = String(body.whatsapp).trim();
  if (body.email != null) e.email = String(body.email).trim();
  if (body.avatarUrl != null) e.avatarUrl = String(body.avatarUrl).trim();
  if (body.acceptingRequests != null) e.acceptingRequests = Boolean(body.acceptingRequests);
  if (!e.phone && !e.whatsapp && !e.email) {
    return { error: true, status: 400, message: 'أبقِ وسيلة تواصل واحدةًة على الأقل' };
  }
  e.updatedAt = new Date().toISOString();
  return { value: e };
}

function normalizeSpecs(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(String)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function ratingStats(store, expertId) {
  ensureRatingsStore(store);
  const rows = [...store.expertRatings.values()].filter(
    (r) => String(r.expertId) === String(expertId) && r.source === 'client',
  );
  if (!rows.length) {
    return { ratingAvg: 0, ratingCount: 0, recentRatings: [] };
  }
  const sum = rows.reduce((a, r) => a + Number(r.stars || 0), 0);
  const recent = [...rows]
    .sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt))
    .slice(0, 12)
    .map((r) => ({
      id: r.id,
      stars: r.stars,
      comment: r.comment || '',
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  return {
    ratingAvg: Math.round((sum / rows.length) * 10) / 10,
    ratingCount: rows.length,
    recentRatings: recent,
  };
}

function createExpertsApi({
  store,
  saveStore,
  id,
  auth,
  requireSessionUser,
  identityStore,
  domainStore,
  notifyEvent,
  bookingOccupancy,
}) {
  function listApproved(species) {
    ensureRatingsStore(store);
    let list = [...store.experts.values()].filter((e) => e.status === 'approved');
    if (species) {
      const sp = String(species).trim().toLowerCase();
      list = list.filter((e) => {
        const specs = Array.isArray(e.specialties) ? e.specialties : [];
        return specs.map(String).map((s) => s.toLowerCase()).includes(sp);
      });
    }
    list.sort((a, b) => {
      const ra = ratingStats(store, a.id).ratingAvg;
      const rb = ratingStats(store, b.id).ratingAvg;
      if (rb !== ra) return rb - ra;
      return (
        new Date(b.approvedAt || b.createdAt || 0) -
        new Date(a.approvedAt || a.createdAt || 0)
      );
    });
    return list;
  }

  async function requesterLabel(userId) {
    let u = null;
    if (identityStore) {
      const row = await identityStore.getUser(userId);
      u = row && row.user;
    } else {
      u = store.users?.get?.(String(userId));
    }
    if (!u) return 'عميل';
    return (
      String(u.name || u.displayName || u.phone || '').trim() || 'عميل'
    );
  }

  async function enrichRequest(r) {
    return {
      ...r,
      fromUserName: await requesterLabel(r.fromUserId),
      sourceType: r.listingId ? 'listing' : r.videoId ? 'video' : 'unknown',
    };
  }

  function requestCounts(expertId, source) {
    const rows = [...(source || store).expertRequests.values()].filter(
      (r) => String(r.expertId) === String(expertId),
    );
    const open = rows.filter((r) => r.status === 'open').length;
    const replied = rows.filter((r) => r.status === 'replied').length;
    return {
      requestsTotal: rows.length,
      requestsOpen: open,
      requestsReplied: replied,
    };
  }

  /** عرض عام — بدون صورة الهوية/الشهادات */
  function publicExpert(e, options = {}) {
    const { includePrivate = false, includeCrm = false } = options;
    if (!e) return null;
    const stats = ratingStats(options.statsStore || store, e.id);
    const base = {
      id: e.id,
      userId: e.userId,
      displayName: e.displayName,
      city: e.city || '',
      bio: e.bio || '',
      bioMode: e.bioMode === 'long' ? 'long' : 'short',
      achievements: e.achievements || '',
      specialties: Array.isArray(e.specialties) ? e.specialties : [],
      status: e.status,
      avatarUrl: e.avatarUrl || '',
      phone: e.phone || '',
      whatsapp: e.whatsapp || '',
      email: e.email || '',
      /** بعد الموافقة الإدارية مباشرة */
      verified: e.status === 'approved' && e.verified !== false,
      trustBadge: e.status === 'approved' ? 'verified' : null,
      acceptingRequests: e.acceptingRequests !== false,
      approvedAt: e.approvedAt || null,
      createdAt: e.createdAt,
      ratingAvg: stats.ratingAvg,
      ratingCount: stats.ratingCount,
      recentRatings: stats.recentRatings,
      adminRating: e.adminRating != null ? Number(e.adminRating) : null,
      adminRatingNote: e.adminRatingNote || '',
      hasIdCard: Boolean(e.idCardUrl),
      certificatesCount: Array.isArray(e.certificateUrls)
        ? e.certificateUrls.length
        : 0,
    };
    if (includePrivate) {
      base.idCardUrl = e.idCardUrl || '';
      base.certificateUrls = Array.isArray(e.certificateUrls)
        ? e.certificateUrls
        : [];
    }
    if (includeCrm) {
      Object.assign(base, requestCounts(e.id, options.statsStore));
    }
    return base;
  }

  return {
    listApproved,
    publicExpert,
    ratingStats,

    registerAppRoutes(app) {
      app.use('/experts', expertsAccessGuard);

      async function expertView(expert, options) {
        if (!domainStore) return publicExpert(expert, options);
        const [ratings, requests] = await Promise.all([
          domainStore.readMap('expertRatings'),
          domainStore.readMap('expertRequests'),
        ]);
        return publicExpert(expert, { ...options, statsStore: { expertRatings: ratings, expertRequests: requests } });
      }
      function durableNotice(model, client, notice) {
        const msg = {
          id: notice.id,
          userId: notice.toUserId,
          fromUserId: 'system',
          toUserId: notice.toUserId,
          text: notice.text,
          kind: 'notification',
          meta: notice.meta || {},
          createdAt: new Date().toISOString(),
          read: false,
        };
        if (client) return domainStore.appendDoc(client, 'messages', msg.id, msg);
        if (!Array.isArray(model.messages)) model.messages = [];
        if (!model.messages.some((row) => row.id === msg.id)) model.messages.push(msg);
        return null;
      }
      async function editLocked(keys, lock, build) {
        if (!domainStore) {
          const outcome = await build(store, null);
          if (outcome && outcome.error) return outcome;
          if (!(outcome && outcome.persist === false)) saveStore();
          return outcome;
        }
        return domainStore.withUnit(keys, (local, client) => build(local, client), {
          lock,
          barrier: process.env.DOMAIN_FLUSH_WAIT === '1',
        });
      }
      app.get('/experts', async (req, res, next) => {
        try {
          if (domainStore) {
            const rows = [...(await domainStore.readMap('experts')).values()].filter((e) => e.status === 'approved');
            const species = req.query.species ? String(req.query.species) : '';
            const list = species ? rows.filter((e) => Array.isArray(e.specialties) && e.specialties.includes(species)) : rows;
            const ratings = await domainStore.readMap('expertRatings');
            return res.json(list.map((e) => publicExpert(e, { statsStore: { expertRatings: ratings, expertRequests: new Map() } })));
          }
          res.json(listApproved(req.query.species).map((e) => publicExpert(e)));
        } catch (err) {
          next(err);
        }
      });

      app.get('/experts/me/application', auth, requireSessionUser, async (req, res, next) => {
        try {
          const experts = domainStore ? await domainStore.readMap('experts') : store.experts;
          const e = [...experts.values()].find((x) => String(x.userId) === String(req.authUserId));
          if (!e) return res.json(null);
          res.json(await expertView(e, { includePrivate: true, includeCrm: e.status === 'approved' }));
        } catch (err) { next(err); }
      });

      app.patch('/experts/me', auth, requireSessionUser, async (req, res, next) => {
        try {
          const outcome = await editLocked(['experts'], `expert-user:${req.authUserId}`, (model) => {
            const current = [...model.experts.values()].find((x) => String(x.userId) === String(req.authUserId));
            if (!current || current.status !== 'approved') {
              return { error: true, status: 403, message: 'لوحة الخبير متاحة بعد الاعتماد الإداري فقط' };
            }
            const applied = applyProfileFields(current, req.body || {});
            if (applied.error) return applied;
            model.experts.set(applied.value.id, applied.value);
            return { value: applied.value };
          });
          if (outcome.error) return res.status(outcome.status).json({ message: outcome.message });
          res.json(await expertView(outcome.value, { includePrivate: true, includeCrm: true }));
        } catch (err) { next(err); }
      });

      app.get('/experts/requests/mine', auth, requireSessionUser, async (req, res, next) => {
        try {
        const model = await editLocked(['experts', 'expertRequests'], 'expert-requests', (local) => {
          if (bookingOccupancy) bookingOccupancy.expireStaleExpertRequests(local.expertRequests);
          return { model: local };
        });
        const view = model.model;
        const uid = String(req.authUserId);
        const asRequester = (await Promise.all(
          [...view.expertRequests.values()]
            .filter((r) => String(r.fromUserId) === uid)
            .map(enrichRequest),
        )).sort(
          (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
        );
        const myExpert = [...view.experts.values()].find(
          (e) => String(e.userId) === uid && e.status === 'approved',
        );
        const asExpert = myExpert
          ? (await Promise.all(
              [...view.expertRequests.values()]
                .filter((r) => String(r.expertId) === String(myExpert.id))
                .map(enrichRequest),
            )).sort(
              (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0),
            )
          : [];
        res.json({
          asRequester,
          asExpert,
          expert: myExpert
            ? publicExpert(myExpert, { includeCrm: true })
            : null,
        });
        } catch (err) {
          next(err);
        }
      });

      app.post('/experts/apply', auth, requireSessionUser, async (req, res, next) => {
        try {
        const userId = req.authUserId;
        const specialties = normalizeSpecs(req.body?.specialties);
        if (!specialties.length) {
          return res
            .status(400)
            .json({ message: 'اختر تخصصاً واحداً على الأقل (خيل/إبل/صقر…)' });
        }

        const displayName = String(
          req.body?.displayName || req.authUser?.name || '',
        ).trim();
        if (!displayName) {
          return res.status(400).json({ message: 'الاسم المعروض مطلوب' });
        }

        const idCardUrl = String(req.body?.idCardUrl || '').trim();
        if (!idCardUrl) {
          return res.status(400).json({
            message: 'صورة بطاقة الهوية إلزامية لمراجعة الإدارة',
          });
        }

        const bioMode = String(req.body?.bioMode || 'short').trim() === 'long'
          ? 'long'
          : 'short';
        let bio = String(req.body?.bio || '').trim();
        const bioMax = bioMode === 'long' ? BIO_LONG_MAX : BIO_SHORT_MAX;
        if (!bio) {
          return res.status(400).json({ message: 'اكتب نبذة عن خبرتك' });
        }
        if (bio.length > bioMax) {
          bio = bio.slice(0, bioMax);
        }

        const certificates = Array.isArray(req.body?.certificateUrls)
          ? req.body.certificateUrls
              .map(String)
              .map((u) => u.trim())
              .filter(Boolean)
              .slice(0, CERT_MAX)
          : [];

        const phone = String(req.body?.phone || '').trim();
        const whatsapp = String(req.body?.whatsapp || '').trim();
        const email = String(req.body?.email || '').trim();
        if (!phone && !whatsapp && !email) {
          return res.status(400).json({
            message: 'أضف وسيلة تواصل واحدةً واحدةً على الأقل (جوال / واتساب / بريد)',
          });
        }

        const autoApprove = privileged.isPrivilegedUser(req.authUser);
        const outcome = await editLocked(['experts'], `expert-user:${userId}`, (model) => {
          const existing = [...model.experts.values()].find(
            (e) => String(e.userId) === String(userId) && e.status !== 'rejected',
          );
          if (existing && existing.status === 'approved') {
            return { error: true, status: 400, message: 'أنت خبير معتمد بالفعل' };
          }
          if (existing && existing.status === 'pending') {
            return { error: true, status: 400, message: 'طلبك قيد المراجعة' };
          }
          const expert = {
            id: existing?.id || id(),
            userId,
            displayName,
            city: String(req.body?.city || '').trim(),
            bio,
            bioMode,
            achievements: String(req.body?.achievements || '').trim(),
            specialties,
            avatarUrl: String(req.body?.avatarUrl || '').trim(),
            phone,
            whatsapp,
            email,
            idCardUrl,
            certificateUrls: certificates,
            status: autoApprove ? 'approved' : 'pending',
            verified: autoApprove,
            trustBadge: autoApprove ? 'verified' : null,
            acceptingRequests: true,
            adminRating: existing?.adminRating ?? null,
            adminRatingNote: existing?.adminRatingNote || '',
            approvedAt: autoApprove ? new Date().toISOString() : existing?.approvedAt || null,
            createdAt: existing?.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          model.experts.set(expert.id, expert);
          return { value: expert };
        });
        if (outcome.error) return res.status(outcome.status).json({ message: outcome.message });
        res.status(201).json(await expertView(outcome.value, { includePrivate: true }));
        } catch (err) { next(err); }
      });

      app.post('/experts/requests', auth, requireSessionUser, async (req, res, next) => {
        try {
        const expertId = String(req.body?.expertId || '').trim();
        const listingId = String(req.body?.listingId || '').trim();
        const videoId = String(req.body?.videoId || '').trim();
        const message = String(req.body?.message || '').trim();
        const outcome = await editLocked(['experts', 'expertRequests'], 'expert-requests', async (model, client) => {
          const expert = model.experts.get(expertId);
          if (!expert || expert.status !== 'approved') return { error: true, status: 404, message: 'الخبير غير متاح' };
          if (expert.acceptingRequests === false) return { error: true, status: 400, message: 'هذا الخبير لا يستقبل طلبات رأي حالياً' };
          if (!listingId && !videoId) return { error: true, status: 400, message: 'اربط الطلب بإعلان أو فيديو' };
          if (!message) return { error: true, status: 400, message: 'اكتب سؤالك للخبير' };
          const row = {
            id: id(), expertId, expertUserId: expert.userId, fromUserId: req.authUserId,
            listingId: listingId || null, videoId: videoId || null,
            species: String(req.body?.species || '').trim() || null, message,
            status: 'open', reply: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          };
          model.expertRequests.set(row.id, row);
          if (expert.userId) {
            await durableNotice(model, client, {
              id: `notice:expert_request:${row.id}:open:${expert.userId}`,
              toUserId: expert.userId,
              text: `طلب رأي خبير جديد\n${message.slice(0, 120)}`,
              meta: { type: 'expert_request', requestId: row.id, status: 'open' },
            });
          }
          return { value: row, expert };
        });
        if (outcome.error) return res.status(outcome.status).json({ message: outcome.message });
        res.status(201).json(outcome.value);
        } catch (err) { next(err); }
      });

      app.patch(
        '/experts/requests/:id/reply',
        auth,
        requireSessionUser,
        async (req, res, next) => {
          try {
          const reply = String(req.body?.reply || '').trim();
          const outcome = await editLocked(['experts', 'expertRequests'], 'expert-requests', async (model, client) => {
            const row = model.expertRequests.get(req.params.id);
            if (!row) return { error: true, status: 404, message: 'الطلب غير موجود' };
            const myExpert = [...model.experts.values()].find((e) => String(e.userId) === String(req.authUserId) && e.status === 'approved' && String(e.id) === String(row.expertId));
            if (!myExpert) return { error: true, status: 403, message: 'فقط الخبير المعتمد يمكنه الرد' };
            if (String(row.status) !== 'open') return { error: true, status: 400, message: 'الطلب مغلق ولا يقبل رداً' };
            if (!reply) return { error: true, status: 400, message: 'نص الرد مطلوب' };
            const next = { ...row, reply, status: 'replied', updatedAt: new Date().toISOString() };
            model.expertRequests.set(next.id, next);
            if (next.fromUserId) {
              await durableNotice(model, client, {
                id: `notice:expert_request:${next.id}:replied:${next.fromUserId}`,
                toUserId: next.fromUserId,
                text: `رد من الخبير\n${reply.slice(0, 160)}`,
                meta: { type: 'expert_request', requestId: next.id, status: 'replied' },
              });
            }
            return { value: next };
          });
          if (outcome.error) return res.status(outcome.status).json({ message: outcome.message });
          res.json(outcome.value);
          } catch (err) { next(err); }
        },
      );

      app.patch(
        '/experts/requests/:id/reject',
        auth,
        requireSessionUser,
        async (req, res, next) => {
          try {
          const reason = String(req.body?.reason || '').trim() || null;
          const outcome = await editLocked(['experts', 'expertRequests'], 'expert-requests', async (model, client) => {
            const row = model.expertRequests.get(req.params.id);
            if (!row) return { error: true, status: 404, message: 'الطلب غير موجود' };
            const myExpert = [...model.experts.values()].find((e) => String(e.userId) === String(req.authUserId) && e.status === 'approved' && String(e.id) === String(row.expertId));
            if (!myExpert) return { error: true, status: 403, message: 'فقط الخبير المعتمد يمكنه الرفض' };
            if (String(row.status) !== 'open') return { error: true, status: 400, message: 'الطلب مغلق' };
            const next = { ...row, status: 'rejected', reply: reason, updatedAt: new Date().toISOString() };
            model.expertRequests.set(next.id, next);
            if (next.fromUserId) {
              await durableNotice(model, client, {
                id: `notice:expert_request:${next.id}:rejected:${next.fromUserId}`,
                toUserId: next.fromUserId,
                text: `اعتذر الخبير عن الطلب\n${next.reply || ''}`,
                meta: { type: 'expert_request', requestId: next.id, status: 'rejected' },
              });
            }
            return { value: next };
          });
          if (outcome.error) return res.status(outcome.status).json({ message: outcome.message });
          res.json(outcome.value);
          } catch (err) { next(err); }
        },
      );

      /**
       * تقييم عميل واحد لكل خبير (يُحدَّث إن أعاد التقييم).
       * نجوم 1–5 + تعليق اختياري.
       */
      app.post(
        '/experts/:id/ratings',
        auth,
        requireSessionUser,
        async (req, res, next) => {
          try {
          const stars = Number(req.body?.stars);
          const comment = String(req.body?.comment || '').trim().slice(0, 500);
          const outcome = await editLocked(['experts', 'expertRatings'], `expert-rating:${req.params.id}:${req.authUserId}`, (model) => {
            ensureRatingsStore(model);
            const expert = model.experts.get(req.params.id);
            if (!expert || expert.status !== 'approved') return { error: true, status: 404, message: 'الخبير غير موجود' };
            if (String(expert.userId) === String(req.authUserId)) return { error: true, status: 400, message: 'لا يمكنك تقييم نفسك' };
            if (!Number.isFinite(stars) || stars < 1 || stars > 5) return { error: true, status: 400, message: 'التقييم من 1 إلى 5 نجوم' };
            const now = new Date().toISOString();
            const existing = [...model.expertRatings.values()].find((r) => String(r.expertId) === String(expert.id) && String(r.fromUserId) === String(req.authUserId) && r.source === 'client');
            const row = existing
              ? { ...existing, stars: Math.round(stars), comment, updatedAt: now }
              : { id: id(), expertId: expert.id, fromUserId: req.authUserId, source: 'client', stars: Math.round(stars), comment, createdAt: now, updatedAt: now };
            model.expertRatings.set(row.id, row);
            return { value: row, created: !existing, expert };
          });
          if (outcome.error) return res.status(outcome.status).json({ message: outcome.message });
          res.status(outcome.created ? 201 : 200).json({ rating: outcome.value, expert: await expertView(outcome.expert) });
          } catch (err) { next(err); }
        },
      );

      app.get('/experts/:id/my-rating', auth, requireSessionUser, async (req, res, next) => {
        try {
          const ratings = domainStore ? await domainStore.readMap('expertRatings') : store.expertRatings;
          const row = [...(ratings || new Map()).values()].find(
            (r) => String(r.expertId) === String(req.params.id) && String(r.fromUserId) === String(req.authUserId) && r.source === 'client',
          );
          res.json(row || null);
        } catch (err) { next(err); }
      });

      app.get('/experts/:id', async (req, res, next) => {
        try {
          const row = domainStore ? await domainStore.getDoc('experts', req.params.id) : null;
          const e = domainStore ? (row && row.payload) : store.experts.get(req.params.id);
          if (!e || e.status !== 'approved') {
            return res.status(404).json({ message: 'الخبير غير موجود' });
          }
          res.json(await expertView(e));
        } catch (err) {
          next(err);
        }
      });
    },
  };
}

module.exports = {
  createExpertsApi,
  BIO_SHORT_MAX,
  BIO_LONG_MAX,
  expertsFeatureEnabled,
  expertsAccessGuard,
};
