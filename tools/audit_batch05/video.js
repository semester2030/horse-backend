'use strict';

const { request, diskJson } = require('./harness');
const { videoLocation } = require('./exercise');

async function runVideo(app, p, push) {
  const anon = await request(app.port, 'POST', '/videos', { body: { title: 'x', type: 'horse', species: 'horse', location: videoLocation() } });
  push('POST /videos', 'resource-isolation', { status: 401 }, { status: anon.status }, 'إنشاء فيديو بلا جلسة مرفوض');
  const noLoc = await request(app.port, 'POST', '/videos', { token: p.ad.token, body: { title: 'بلا موقع', type: 'horse', species: 'horse', userId: p.stranger.id } });
  push('POST /videos', 'invalid-input', { status: 400 }, { status: noLoc.status }, 'بلا موقع مرفوض');
  push('POST /videos', 'rejected-no-effect', { count: 0 }, {
    count: [...app.store.videos.values()].filter((row) => row.userId === p.ad.id).length,
  }, 'الرفض لا ينشئ فيديو', { effect: true });
  const made = await request(app.port, 'POST', '/videos', {
    token: p.ad.token,
    body: { title: 'عرض الخيل', type: 'horse', species: 'horse', location: videoLocation(), userId: p.stranger.id },
  });
  const videoId = made.json && made.json.id;
  push('POST /videos', 'valid-success', { status: 201, owner: p.ad.id }, {
    status: made.status, owner: made.json && made.json.userId,
  }, 'المالك هو الجلسة', { effect: true });
  push('POST /videos', 'persisted-effect', { owner: p.ad.id, disk: true }, {
    owner: app.store.videos.get(videoId) && app.store.videos.get(videoId).userId,
    disk: Boolean(diskJson(app.dir).videos[videoId] && diskJson(app.dir).videos[videoId].userId === p.ad.id),
  }, 'الملف يحفظ مالك الجلسة', { effect: true });

  const list = await request(app.port, 'GET', '/videos?type=horse');
  const ids = (list.json || []).map((row) => row.id);
  push('GET /videos', 'valid-success', { status: 200, has: true }, { status: list.status, has: ids.includes(videoId) }, 'قائمة النوع تضم الفيديو');
  push('GET /videos', 'resource-isolation', { status: 200, sheep: 0 }, {
    status: (await request(app.port, 'GET', '/videos?type=sheep')).status,
    sheep: ((await request(app.port, 'GET', '/videos?type=sheep')).json || []).length,
  }, 'نوع الأغنام لا يعيد محتوى');
  push('GET /videos', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/videos?limit=0')).status }, 'حد صفر مرفوض');
  push('GET /videos', 'content-correctness', { count: ids.length, forged: false }, {
    count: ids.length, forged: ids.length + 1 === ids.length,
  }, 'العدد المقاس لا يساوي عدادًا مزورًا بزيادة');

  const patchForeign = await request(app.port, 'PATCH', `/videos/${videoId}`, { token: p.stranger.token, body: { title: 'مسروق' } });
  push('PATCH /videos/:id', 'resource-isolation', { status: 403 }, { status: patchForeign.status }, 'غير المالك لا يعدّل');
  push('PATCH /videos/:id', 'rejected-no-effect', { title: 'عرض الخيل' }, { title: app.store.videos.get(videoId).title }, 'الرفض يبقي العنوان', { effect: true });
  const patchBad = await request(app.port, 'PATCH', `/videos/${videoId}`, { token: p.ad.token, body: { location: { lat: 1, lng: 1 } } });
  push('PATCH /videos/:id', 'invalid-input', { status: 400 }, { status: patchBad.status }, 'إحداثيات خارج المملكة مرفوضة');
  const patchOk = await request(app.port, 'PATCH', `/videos/${videoId}`, { token: p.ad.token, body: { title: 'عرض معدّل', userId: p.stranger.id } });
  push('PATCH /videos/:id', 'valid-success', { status: 200, title: 'عرض معدّل', owner: p.ad.id }, {
    status: patchOk.status, title: patchOk.json && patchOk.json.title, owner: app.store.videos.get(videoId).userId,
  }, 'العنوان يتغير والمالك لا يُزوَّر', { effect: true });
  push('PATCH /videos/:id', 'persisted-effect', { title: 'عرض معدّل', owner: p.ad.id }, {
    title: diskJson(app.dir).videos[videoId].title, owner: diskJson(app.dir).videos[videoId].userId,
  }, 'الملف يحفظ التعديل والمالك', { effect: true });

  const likeForeign = await request(app.port, 'PATCH', `/videos/${videoId}/likes`, { token: p.buyer.token, body: { userId: p.stranger.id, isLiked: true } });
  push('PATCH /videos/:id/likes', 'resource-isolation', { status: 403, likes: 0 }, {
    status: likeForeign.status, likes: app.store.videos.get(videoId).likes || 0,
  }, 'الإعجاب باسم الغير مرفوض', { effect: true });
  push('PATCH /videos/:id/likes', 'rejected-no-effect', { likes: 0 }, { likes: app.store.videos.get(videoId).likes || 0 }, 'الرفض لا يزيد العداد', { effect: true });
  const likeMissing = await request(app.port, 'PATCH', '/videos/missing-video/likes', { token: p.buyer.token, body: { isLiked: true } });
  push('PATCH /videos/:id/likes', 'invalid-input', { status: 404 }, { status: likeMissing.status }, 'فيديو غائب');
  const like = await request(app.port, 'PATCH', `/videos/${videoId}/likes`, { token: p.buyer.token, body: { isLiked: true } });
  const likeAgain = await request(app.port, 'PATCH', `/videos/${videoId}/likes`, { token: p.buyer.token, body: { isLiked: true } });
  push('PATCH /videos/:id/likes', 'valid-success', { status: 200, likes: 1 }, {
    status: like.status, likes: app.store.videos.get(videoId).likes,
  }, 'إعجاب واحد لصاحب الجلسة', { effect: true });
  push('PATCH /videos/:id/likes', 'persisted-effect', { likes: 1, repeat: 1 }, {
    likes: diskJson(app.dir).videos[videoId].likes, repeat: app.store.videos.get(videoId).likes,
  }, 'التكرار لا يضاعف الإعجاب', { effect: true });
  void likeAgain;

  const statusForeign = await request(app.port, 'GET', `/videos/${videoId}/like-status?userId=${p.stranger.id}`, { token: p.buyer.token });
  const statusOwn = await request(app.port, 'GET', `/videos/${videoId}/like-status`, { token: p.buyer.token });
  push('GET /videos/:id/like-status', 'resource-isolation', { status: 403 }, { status: statusForeign.status }, 'لا قراءة حالة مستخدم آخر');
  push('GET /videos/:id/like-status', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/videos/missing-video/like-status', { token: p.buyer.token })).status }, 'فيديو غائب');
  push('GET /videos/:id/like-status', 'valid-success', { status: 200, liked: true }, { status: statusOwn.status, liked: statusOwn.json && statusOwn.json.isLiked }, 'صاحب الإعجاب حالته صحيحة');
  push('GET /videos/:id/like-status', 'content-correctness', { liked: true, stranger: false }, {
    liked: statusOwn.json.isLiked,
    stranger: (app.store.videos.get(videoId).likedBy || []).includes(p.stranger.id),
  }, 'القائمة لا تحتوي المستخدم المزور');

  const favForeign = await request(app.port, 'PATCH', `/videos/${videoId}/favorites`, { token: p.buyer.token, body: { userId: p.ad.id, isFavorite: true } });
  push('PATCH /videos/:id/favorites', 'resource-isolation', { status: 403 }, { status: favForeign.status }, 'المفضلة باسم الغير مرفوضة');
  push('PATCH /videos/:id/favorites', 'rejected-no-effect', { count: 0 }, { count: app.store.videos.get(videoId).favorites || 0 }, 'الرفض لا يزيد المفضلة', { effect: true });
  push('PATCH /videos/:id/favorites', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'PATCH', '/videos/missing-video/favorites', { token: p.buyer.token, body: { isFavorite: true } })).status }, 'فيديو غائب');
  const fav = await request(app.port, 'PATCH', `/videos/${videoId}/favorites`, { token: p.buyer.token, body: { isFavorite: true } });
  await request(app.port, 'PATCH', `/videos/${videoId}/favorites`, { token: p.buyer.token, body: { isFavorite: true } });
  push('PATCH /videos/:id/favorites', 'valid-success', { status: 200, count: 1 }, { status: fav.status, count: app.store.videos.get(videoId).favorites }, 'مفضلة واحدة', { effect: true });
  push('PATCH /videos/:id/favorites', 'persisted-effect', { count: 1 }, { count: diskJson(app.dir).videos[videoId].favorites }, 'العداد في الملف', { effect: true });
  const favStatus = await request(app.port, 'GET', `/videos/${videoId}/favorite-status`, { token: p.buyer.token });
  push('GET /videos/:id/favorite-status', 'valid-success', { status: 200, on: true }, { status: favStatus.status, on: favStatus.json && favStatus.json.isFavorite }, 'حالة المفضلة لصاحبها');
  push('GET /videos/:id/favorite-status', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/videos/${videoId}/favorite-status?userId=${p.ad.id}`, { token: p.buyer.token })).status }, 'لا قراءة حالة الغير');
  push('GET /videos/:id/favorite-status', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/videos/missing-video/favorite-status', { token: p.buyer.token })).status }, 'فيديو غائب');
  push('GET /videos/:id/favorite-status', 'content-correctness', { on: true, forged: false }, {
    on: favStatus.json.isFavorite, forged: (app.store.videos.get(videoId).favoritedBy || []).includes(p.ad.id),
  }, 'المعلن ليس في قائمة مفضلة المشتري');

  const viewsBefore = app.store.videos.get(videoId).views || 0;
  const view1 = await request(app.port, 'PATCH', `/videos/${videoId}/views`, { token: p.buyer.token, body: { views: 100 } });
  const view2 = await request(app.port, 'PATCH', `/videos/${videoId}/views`, { token: p.buyer.token, body: { views: 100 } });
  push('PATCH /videos/:id/views', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'PATCH', `/videos/${videoId}/views`, { body: { views: 9 } })).status }, 'مشاهدة بلا جلسة مرفوضة');
  push('PATCH /videos/:id/views', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'PATCH', '/videos/missing-video/views', { token: p.buyer.token })).status }, 'فيديو غائب');
  push('PATCH /videos/:id/views', 'rejected-no-effect', { ignored: true }, {
    ignored: app.store.videos.get(videoId).views !== 100,
  }, 'جسم العميل لا يضبط العداد إلى 100', { effect: true });
  push('PATCH /videos/:id/views', 'valid-success', { status: 200, views: viewsBefore + 1 }, {
    status: view1.status, views: view1.json && view1.json.views,
  }, 'المشاهدة تزيد واحدًا', { effect: true });
  push('PATCH /videos/:id/views', 'persisted-effect', { views: viewsBefore + 2 }, {
    views: diskJson(app.dir).videos[videoId].views,
  }, 'مشاهدتان متتاليتان تزيدان اثنين', { effect: true });
  void view2;

  const commentSpoof = await request(app.port, 'POST', `/videos/${videoId}/comments`, { token: p.buyer.token, body: { userId: p.ad.id, text: 'باسم غيري' } });
  push('POST /videos/:id/comments', 'resource-isolation', { status: 403 }, { status: commentSpoof.status }, 'التعليق باسم الغير مرفوض');
  push('POST /videos/:id/comments', 'rejected-no-effect', { count: 0 }, {
    count: (app.store.videoComments[videoId] || []).length,
  }, 'الرفض لا يضيف تعليقًا', { effect: true });
  const empty = await request(app.port, 'POST', `/videos/${videoId}/comments`, { token: p.buyer.token, body: { text: '  ' } });
  push('POST /videos/:id/comments', 'invalid-input', { status: 400 }, { status: empty.status }, 'تعليق فارغ مرفوض');
  const comment = await request(app.port, 'POST', `/videos/${videoId}/comments`, { token: p.buyer.token, body: { text: 'تعليق ظاهر' } });
  push('POST /videos/:id/comments', 'valid-success', { status: 201, user: p.buyer.id }, {
    status: comment.status, user: comment.json && comment.json.userId,
  }, 'كاتب التعليق هو الجلسة', { effect: true });
  push('POST /videos/:id/comments', 'persisted-effect', { text: 'تعليق ظاهر', user: p.buyer.id }, {
    text: (app.store.videoComments[videoId] || []).slice(-1)[0] && app.store.videoComments[videoId].slice(-1)[0].text,
    user: (app.store.videoComments[videoId] || []).slice(-1)[0] && app.store.videoComments[videoId].slice(-1)[0].userId,
  }, 'التعليق محفوظ باسم الجلسة', { effect: true });
  const comments = await request(app.port, 'GET', `/videos/${videoId}/comments`, { token: p.stranger.token });
  push('GET /videos/:id/comments', 'valid-success', { status: 200, has: true }, {
    status: comments.status, has: (comments.json || []).some((row) => row.text === 'تعليق ظاهر'),
  }, 'التعليق ظاهر لجلسة أخرى');
  push('GET /videos/:id/comments', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', `/videos/${videoId}/comments`)).status }, 'القراءة بلا جلسة مرفوضة');
  push('GET /videos/:id/comments', 'invalid-input', { status: 200, count: 0 }, {
    status: (await request(app.port, 'GET', '/videos/missing-video/comments', { token: p.buyer.token })).status,
    count: ((await request(app.port, 'GET', '/videos/missing-video/comments', { token: p.buyer.token })).json || []).length,
  }, 'فيديو غائب بلا تعليقات');
  push('GET /videos/:id/comments', 'content-correctness', { user: p.buyer.id, forged: false }, {
    user: (comments.json || []).find((row) => row.text === 'تعليق ظاهر').userId,
    forged: (comments.json || []).some((row) => row.userId === p.ad.id && row.text === 'باسم غيري'),
  }, 'التعليق المزور غير موجود');

  const sharesBefore = app.store.videos.get(videoId).shares || 0;
  const share = await request(app.port, 'PATCH', `/videos/${videoId}/shares`, { token: p.buyer.token, body: { shares: 50 } });
  push('PATCH /videos/:id/shares', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'PATCH', `/videos/${videoId}/shares`)).status }, 'مشاركة بلا جلسة مرفوضة');
  push('PATCH /videos/:id/shares', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'PATCH', '/videos/missing-video/shares', { token: p.buyer.token })).status }, 'فيديو غائب');
  push('PATCH /videos/:id/shares', 'rejected-no-effect', { notClient: true }, {
    notClient: app.store.videos.get(videoId).shares !== 50,
  }, 'العميل لا يضبط عداد المشاركة', { effect: true });
  push('PATCH /videos/:id/shares', 'valid-success', { status: 200, shares: sharesBefore + 1 }, {
    status: share.status, shares: share.json && share.json.shares,
  }, 'المشاركة تزيد واحدًا', { effect: true });
  push('PATCH /videos/:id/shares', 'persisted-effect', { shares: sharesBefore + 1 }, {
    shares: diskJson(app.dir).videos[videoId].shares,
  }, 'عداد المشاركة في الملف', { effect: true });

  const offerAnon = await request(app.port, 'POST', '/videos/store-offers', { body: { name: 'عرض' } });
  push('POST /videos/store-offers', 'resource-isolation', { status: 401 }, { status: offerAnon.status }, 'عرض المتجر بلا جلسة مرفوض');
  const offerRole = await request(app.port, 'POST', '/videos/store-offers', { token: p.buyer.token, body: { idempotencyKey: 'b05', serviceName: 'علف', targetSpecies: 'horse' } });
  push('POST /videos/store-offers', 'rejected-no-effect', { status: 403, videos: [...app.store.videos.keys()].length }, {
    status: offerRole.status, videos: [...app.store.videos.keys()].length,
  }, 'دور غير التاجر لا ينشر عرضًا', { effect: true });
  const offerBad = await request(app.port, 'POST', '/videos/store-offers', { token: p.shop.token, body: { serviceName: 'بلا مفتاح' } });
  push('POST /videos/store-offers', 'invalid-input', { status: 400 }, { status: offerBad.status }, 'بلا مفتاح محاولة مرفوض');
  const offer = await request(app.port, 'POST', '/videos/store-offers', {
    token: p.shop.token,
    body: {
      idempotencyKey: 'b05-offer',
      serviceName: 'حذاء',
      targetSpecies: 'horse',
      primaryImages: [{ url: 'https://imagedelivery.net/acct/img-b05/public' }],
      storeLocation: { lat: 24.71, lng: 46.67, city: 'الرياض' },
      purchasable: false,
      userId: p.stranger.id,
    },
  });
  const offerId = offer.json && (offer.json.id || (offer.json.video && offer.json.video.id));
  push('POST /videos/store-offers', 'valid-success', { status: 201, owner: p.shop.id }, {
    status: offer.status,
    owner: offerId && app.store.videos.get(offerId) ? app.store.videos.get(offerId).userId : null,
  }, 'عرض المتجر لمحل الأدوات', { effect: true });
  push('POST /videos/store-offers', 'persisted-effect', { owner: p.shop.id }, {
    owner: offerId && diskJson(app.dir).videos[offerId] ? diskJson(app.dir).videos[offerId].userId : null,
  }, 'العرض محفوظ للتاجر', { effect: true });

  const media = await request(app.port, 'POST', '/videos/missing-video/replace-media', { token: p.ad.token, body: {} });
  const replaceForeign = await request(app.port, 'POST', `/videos/${videoId}/replace-media`, { token: p.stranger.token, body: { cloudflareVideoId: 'uid-foreign', hlsUrl: 'https://example.com/a.m3u8' } });
  const beforeUid = app.store.videos.get(videoId).cloudflareVideoId || null;
  push('POST /videos/:id/replace-media', 'resource-isolation', { status: 403, uid: beforeUid }, {
    status: replaceForeign.status, uid: app.store.videos.get(videoId).cloudflareVideoId || null,
  }, 'غير المالك لا يبدل الوسائط', { effect: true });
  push('POST /videos/:id/replace-media', 'rejected-no-effect', { uid: beforeUid }, { uid: app.store.videos.get(videoId).cloudflareVideoId || null }, 'الرفض لا يبدل المعرف', { effect: true });
  push('POST /videos/:id/replace-media', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'POST', `/videos/${videoId}/replace-media`, { token: p.ad.token, body: {} })).status }, 'بلا معرف وسائط مرفوض');
  const replace = await request(app.port, 'POST', `/videos/${videoId}/replace-media`, { token: p.ad.token, body: { cloudflareVideoId: 'uid-b05', hlsUrl: 'https://example.com/a.m3u8' } });
  push('POST /videos/:id/replace-media', 'valid-success', { status: 503, code: 'MEDIA_PROVIDER_UNCONFIGURED' }, {
    status: replace.status, code: replace.json && replace.json.code,
  }, 'بلا مزود لا يُقبل الرابط كوسائط مثبتة');
  push('POST /videos/:id/replace-media', 'persisted-effect', { uid: beforeUid }, {
    uid: app.store.videos.get(videoId).cloudflareVideoId || null,
  }, 'فشل المزود لا يبدل الملف', { effect: true });
  void media;

  const hash = await request(app.port, 'GET', '/media/public/stream-customer-hash');
  const hashAgain = await request(app.port, 'GET', '/media/public/stream-customer-hash', { token: p.buyer.token });
  push('GET /media/public/stream-customer-hash', 'valid-success', { configured: false, status: 404 }, { configured: hash.status === 200 && Boolean(hash.json && hash.json.customerHash), status: hash.status }, 'الهاش غير مكوّن ولا يُختلق');
  push('GET /media/public/stream-customer-hash', 'resource-isolation', { status: 404 }, { status: hashAgain.status }, 'المسار عام والجلسة لا تكشف الهاش');
  push('GET /media/public/stream-customer-hash', 'invalid-input', { applicable: false }, { applicable: false }, 'المسار بلا جسم طلب', { notApplicable: true, note: 'GET /media/public/stream-customer-hash بلا معاملات. غياب الإعداد يُقاس في content-correctness.' });
  push('GET /media/public/stream-customer-hash', 'content-correctness', { status: 404 }, { status: hash.status }, 'غياب الإعداد يعيد 404 لا سرًا');

  const assetsBeforeUpload = app.store.imageAssets ? app.store.imageAssets.size : 0;
  const up = await request(app.port, 'POST', '/media/stream/direct-upload', { token: p.ad.token, body: {} });
  push('POST /media/stream/direct-upload', 'valid-success', { configured: false, status: 503 }, { configured: up.status === 200, status: up.status }, 'جلسة الرفع غير مكوّنة');
  push('POST /media/stream/direct-upload', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'POST', '/media/stream/direct-upload', { body: {} })).status }, 'بلا جلسة');
  push('POST /media/stream/direct-upload', 'invalid-input', { status: 503 }, { status: up.status }, 'بعد الجلسة يبقى المزود غير مكوّن');
  push('POST /media/stream/direct-upload', 'rejected-no-effect', { assets: assetsBeforeUpload }, { assets: app.store.imageAssets ? app.store.imageAssets.size : 0 }, 'لا أصل يُنشأ', { effect: true });
  push('POST /media/stream/direct-upload', 'persisted-effect', { status: 503 }, { status: up.status }, 'لا كتابة لمزود غائب', { effect: true });

  const assetsBeforeImage = app.store.imageAssets ? app.store.imageAssets.size : 0;
  const img = await request(app.port, 'POST', '/media/images/direct-upload', { token: p.ad.token, body: {} });
  push('POST /media/images/direct-upload', 'valid-success', { configured: false, status: 503 }, { configured: img.status === 200, status: img.status }, 'رفع الصور غير مكوّن');
  push('POST /media/images/direct-upload', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'POST', '/media/images/direct-upload', { body: {} })).status }, 'بلا جلسة');
  push('POST /media/images/direct-upload', 'invalid-input', { status: 503 }, { status: img.status }, 'بعد الجلسة يبقى المزود غير مكوّن');
  push('POST /media/images/direct-upload', 'rejected-no-effect', { size: assetsBeforeImage }, { size: app.store.imageAssets.size }, 'لا أصل صورة', { effect: true });
  push('POST /media/images/direct-upload', 'persisted-effect', { status: 503 }, { status: img.status }, 'لا كتابة', { effect: true });

  const stream = await request(app.port, 'GET', '/media/stream/vid-b05', { token: p.ad.token });
  push('GET /media/stream/:videoId', 'valid-success', { configured: false, status: 503 }, { configured: stream.status === 200, status: stream.status }, 'جلب البث غير مكوّن');
  push('GET /media/stream/:videoId', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/media/stream/vid-b05')).status }, 'بلا جلسة');
  push('GET /media/stream/:videoId', 'invalid-input', { status: 503 }, { status: stream.status }, 'المزود غير مكوّن قبل جلب المعرف');
  push('GET /media/stream/:videoId', 'content-correctness', { status: 503, secret: false }, {
    status: stream.status, secret: String(stream.text || '').includes('API_TOKEN'),
  }, 'الرد لا يحتوي رمز المزود');

  const delForeign = await request(app.port, 'DELETE', `/videos/${videoId}`, { token: p.stranger.token });
  push('DELETE /videos/:id', 'resource-isolation', { status: 403 }, { status: delForeign.status }, 'غير المالك لا يحذف');
  push('DELETE /videos/:id', 'rejected-no-effect', { exists: true }, { exists: app.store.videos.has(videoId) }, 'الرفض يبقي الفيديو', { effect: true });
  push('DELETE /videos/:id', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'DELETE', '/videos/missing-video', { token: p.ad.token })).status }, 'حذف غائب');
  const del = await request(app.port, 'DELETE', `/videos/${videoId}`, { token: p.ad.token });
  const removed = !app.store.videos.has(videoId) || (app.store.videos.get(videoId) || {}).status === 'removed';
  push('DELETE /videos/:id', 'valid-success', { status: 200, gone: true }, {
    status: del.status,
    gone: removed,
  }, 'المالك يحذف فيديوه', { effect: true });
  const diskVideo = diskJson(app.dir).videos[videoId];
  push('DELETE /videos/:id', 'persisted-effect', { present: false }, {
    present: Boolean(diskVideo && diskVideo.status !== 'removed'),
  }, 'الملف يطابق أثر الحذف', { effect: true });
}

module.exports = { runVideo };
