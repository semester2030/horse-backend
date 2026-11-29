'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openDomainStore } = require('./domain_repository');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function spawnNode(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '../../tools/phase3/domain_rc4_http_child.js')], {
      cwd: path.join(__dirname, '../..'),
      env: { ...process.env, COMMERCE_TEST_DATABASE_URL: url, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr, pid: child.pid }));
  });
}

function parseChild(result) {
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
  const line = result.stdout.trim().split('\n').filter((item) => item.startsWith('{')).pop();
  const parsed = JSON.parse(line);
  assert.notEqual(parsed.pid, process.pid);
  return parsed;
}

async function resetDomain() {
  const admin = openDomainStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.close();
}

async function withDomain(fn) {
  const domain = openDomainStore(url);
  await domain.ready();
  try {
    return await fn(domain);
  } finally {
    await domain.close();
  }
}

function waitFor(file, text) {
  const start = Date.now();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() - start < 8000) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text)) return;
    Atomics.wait(gate, 0, 0, 20);
  }
  throw new Error(`barrier timeout ${file}`);
}

const applyBody = {
  specialties: ['horse'],
  displayName: 'خبير',
  idCardUrl: 'https://example.com/id.jpg',
  bio: 'خبرة طويلة في الخيل',
  phone: '0500000000',
};

test('contact lead is visible to another process after restart', { skip: !live }, async () => {
  await resetDomain();
  const created = parseChild(await spawnNode({
    RC6_CATALOG: '1',
    RC6_SELLER: 'seller-rc6',
    RC4_USER: 'buyer-rc6',
    RC4_METHOD: 'POST',
    RC4_PATH: '/crm/contact-leads',
    RC4_BODY: JSON.stringify({ catalogItemId: 'item-rc6', channel: 'phone' }),
  }));
  assert.equal(created.first.status, 201, JSON.stringify(created.first.json));
  const leadId = created.first.json.id;
  await withDomain(async (domain) => {
    const row = await domain.getDoc('contactLeads', leadId);
    assert.ok(row && row.payload);
    assert.equal(row.payload.sellerId, 'seller-rc6');
  });
  const seller = parseChild(await spawnNode({
    RC4_USER: 'seller-rc6',
    RC4_METHOD: 'GET',
    RC4_PATH: '/crm/leads?userId=seller-rc6',
  }));
  assert.equal(seller.first.status, 200, JSON.stringify(seller.first.json));
  assert.equal(seller.first.json.filter((row) => row.id === leadId).length, 1);
  const stranger = parseChild(await spawnNode({
    RC4_USER: 'other-rc6',
    RC4_METHOD: 'GET',
    RC4_PATH: '/crm/leads?userId=seller-rc6',
  }));
  assert.equal(stranger.first.status, 403);
  const restarted = parseChild(await spawnNode({
    RC4_USER: 'seller-rc6',
    RC4_METHOD: 'GET',
    RC4_PATH: '/crm/leads?userId=seller-rc6',
  }));
  assert.equal(restarted.first.json.filter((row) => row.id === leadId).length, 1);
  assert.notEqual(created.pid, seller.pid);
});

test('expert profile and rating reads come from the database', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('experts', 'exp-rc6', {
      id: 'exp-rc6', userId: 'expert-rc6', displayName: 'اسم', city: 'جدة', status: 'approved',
      verified: true, specialties: ['horse'], acceptingRequests: true,
    }, null);
    await domain.saveDoc('expertRatings', 'rate-rc6', {
      id: 'rate-rc6', expertId: 'exp-rc6', fromUserId: 'client-rc6', source: 'client', stars: 4,
    }, null);
  });
  const other = parseChild(await spawnNode({
    RC4_USER: 'expert-rc6',
    RC4_METHOD: 'GET',
    RC4_PATH: '/experts/me/application',
  }));
  assert.equal(other.first.status, 200);
  assert.equal(other.first.json && other.first.json.city, 'جدة');
  const rating = parseChild(await spawnNode({
    RC4_USER: 'client-rc6',
    RC4_METHOD: 'GET',
    RC4_PATH: '/experts/exp-rc6/my-rating',
  }));
  assert.equal(rating.first.json && rating.first.json.stars, 4);
  const pub = parseChild(await spawnNode({
    RC4_USER: 'client-rc6',
    RC4_METHOD: 'GET',
    RC4_PATH: '/experts/exp-rc6',
  }));
  assert.equal(pub.first.json.ratingCount, 1);
  assert.notEqual(other.pid, rating.pid);
});

test('failed expert patch does not leak into a later read', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('experts', 'exp-fail', {
      id: 'exp-fail', userId: 'expert-fail', displayName: 'اسم', city: 'جدة', status: 'approved', specialties: ['horse'], phone: '0500000000',
    }, null);
  });
  const failed = parseChild(await spawnNode({
    RC5_FAULT_AFTER_READY: '1',
    RC4_USER: 'expert-fail',
    RC4_METHOD: 'PATCH',
    RC4_PATH: '/experts/me',
    RC4_BODY: JSON.stringify({ city: 'الرياض' }),
    RC4_SECOND_METHOD: 'GET',
    RC4_SECOND_PATH: '/experts/me/application',
  }));
  assert.equal(failed.first.status, 503);
  assert.equal(failed.second.json.city, 'جدة');
  const other = parseChild(await spawnNode({
    RC4_USER: 'expert-fail',
    RC4_METHOD: 'GET',
    RC4_PATH: '/experts/me/application',
  }));
  assert.equal(other.first.json.city, 'جدة');
  const retried = parseChild(await spawnNode({
    RC4_USER: 'expert-fail',
    RC4_METHOD: 'PATCH',
    RC4_PATH: '/experts/me',
    RC4_BODY: JSON.stringify({ city: 'الرياض' }),
  }));
  assert.equal(retried.first.status, 200, JSON.stringify(retried.first.json));
  assert.equal(retried.first.json.city, 'الرياض');
  const seen = parseChild(await spawnNode({
    RC4_USER: 'expert-fail',
    RC4_METHOD: 'GET',
    RC4_PATH: '/experts/me/application',
  }));
  assert.equal(seen.first.json.city, 'الرياض');
  assert.equal(seen.first.json.displayName, 'اسم');
});

test('concurrent expert field edits both survive', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('experts', 'exp-race', {
      id: 'exp-race', userId: 'expert-race', displayName: 'قديم', city: 'جدة', status: 'approved', specialties: ['horse'], phone: '0500000000',
    }, null);
  });
  const barrier = path.join(os.tmpdir(), `nomas-rc6-expert-${process.pid}`);
  fs.writeFileSync(barrier, '');
  const city = spawnNode({
    RC4_USER: 'expert-race', RC4_METHOD: 'PATCH', RC4_PATH: '/experts/me',
    RC4_BODY: JSON.stringify({ city: 'الرياض' }),
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: barrier,
  });
  waitFor(barrier, 'waiting');
  const name = spawnNode({
    RC4_USER: 'expert-race', RC4_METHOD: 'PATCH', RC4_PATH: '/experts/me',
    RC4_BODY: JSON.stringify({ displayName: 'جديد' }),
  });
  fs.writeFileSync(barrier, 'go');
  const results = [parseChild(await city), parseChild(await name)];
  assert.equal(results.filter((row) => row.first.status === 200).length, 2);
  const row = await withDomain((domain) => domain.getDoc('experts', 'exp-race'));
  assert.equal(row.payload.city, 'الرياض');
  assert.equal(row.payload.displayName, 'جديد');
  assert.notEqual(results[0].pid, results[1].pid);
});

test('concurrent expert applies and ratings stay unique', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('experts', 'exp-rate', {
      id: 'exp-rate', userId: 'expert-rate', displayName: 'خبير', city: 'جدة', status: 'approved',
      verified: true, specialties: ['horse'], acceptingRequests: true,
    }, null);
  });
  const barrier = path.join(os.tmpdir(), `nomas-rc6-apply-${process.pid}`);
  fs.writeFileSync(barrier, '');
  const first = spawnNode({
    RC4_USER: 'applicant-rc6', RC4_METHOD: 'POST', RC4_PATH: '/experts/apply',
    RC4_BODY: JSON.stringify(applyBody),
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: barrier,
  });
  waitFor(barrier, 'waiting');
  const second = spawnNode({
    RC4_USER: 'applicant-rc6', RC4_METHOD: 'POST', RC4_PATH: '/experts/apply',
    RC4_BODY: JSON.stringify(applyBody),
  });
  fs.writeFileSync(barrier, 'go');
  const applied = [parseChild(await first), parseChild(await second)];
  const statuses = applied.map((row) => row.first.status).sort();
  assert.deepEqual(statuses, [201, 400]);
  const experts = await withDomain((domain) => domain.readMap('experts'));
  assert.equal([...experts.values()].filter((row) => row.userId === 'applicant-rc6').length, 1);

  const rateBarrier = path.join(os.tmpdir(), `nomas-rc6-rate-${process.pid}`);
  fs.writeFileSync(rateBarrier, '');
  const rateA = spawnNode({
    RC4_USER: 'client-rate', RC4_METHOD: 'POST', RC4_PATH: '/experts/exp-rate/ratings',
    RC4_BODY: JSON.stringify({ stars: 5, comment: 'أ' }),
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: rateBarrier,
  });
  waitFor(rateBarrier, 'waiting');
  const rateB = spawnNode({
    RC4_USER: 'client-rate', RC4_METHOD: 'POST', RC4_PATH: '/experts/exp-rate/ratings',
    RC4_BODY: JSON.stringify({ stars: 3, comment: 'ب' }),
  });
  fs.writeFileSync(rateBarrier, 'go');
  parseChild(await rateA);
  parseChild(await rateB);
  const ratings = await withDomain((domain) => domain.readMap('expertRatings'));
  const mine = [...ratings.values()].filter((row) => row.expertId === 'exp-rate' && row.fromUserId === 'client-rate');
  assert.equal(mine.length, 1);
});

test('reply and reject cannot both close an expert request, and expiry keeps a newer reply', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('experts', 'exp-req', {
      id: 'exp-req', userId: 'expert-req', displayName: 'خبير', status: 'approved', specialties: ['horse'],
    }, null);
    await domain.saveDoc('expertRequests', 'req-rc6', {
      id: 'req-rc6', expertId: 'exp-req', fromUserId: 'client-req', status: 'open', message: 'استشارة',
      createdAt: new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString(),
    }, null);
  });
  const barrier = path.join(os.tmpdir(), `nomas-rc6-reply-${process.pid}`);
  fs.writeFileSync(barrier, '');
  const reply = spawnNode({
    RC4_USER: 'expert-req', RC4_METHOD: 'PATCH', RC4_PATH: '/experts/requests/req-rc6/reply',
    RC4_BODY: JSON.stringify({ reply: 'تم' }),
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: barrier,
  });
  waitFor(barrier, 'waiting');
  const reject = spawnNode({
    RC4_USER: 'expert-req', RC4_METHOD: 'PATCH', RC4_PATH: '/experts/requests/req-rc6/reject',
    RC4_BODY: JSON.stringify({ reason: 'لا' }),
  });
  const expire = spawnNode({
    RC4_USER: 'expert-req', RC4_METHOD: 'GET', RC4_PATH: '/experts/requests/mine',
  });
  fs.writeFileSync(barrier, 'go');
  const replyResult = parseChild(await reply);
  parseChild(await reject);
  parseChild(await expire);
  assert.equal(replyResult.first.status, 200);
  const row = await withDomain((domain) => domain.getDoc('expertRequests', 'req-rc6'));
  assert.equal(row.payload.status, 'replied');
  assert.equal(row.payload.reply, 'تم');
});

function driverDoc(id) {
  return {
    id, providerId: 'prov-rc6', name: 'سائق', licenseNumber: `L-${id}`,
    licenseValidUntil: '2035-01-01', available: true, status: 'active',
  };
}

function tripDoc(id, extra) {
  return {
    id, providerId: 'prov-rc6', customerId: 'cust-rc6', status: 'created',
    animalType: 'horse', animalCount: 1, version: 1, ...extra,
  };
}

test('two trips cannot take the same driver or the same vehicle', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('drivers', 'drv-rc6', driverDoc('drv-rc6'), null);
    await domain.saveDoc('vehicles', 'veh-rc6', {
      id: 'veh-rc6', providerId: 'prov-rc6', plate: 'أ ب 1', capacity: 4,
      insuranceValidUntil: '2035-01-01', animalTypes: ['horse'], status: 'active', active: true,
    }, null);
    await domain.saveDoc('trips', 'trip-a', tripDoc('trip-a'), null);
    await domain.saveDoc('trips', 'trip-b', tripDoc('trip-b'), null);
    await domain.saveDoc('drivers', 'drv-c', driverDoc('drv-c'), null);
    await domain.saveDoc('drivers', 'drv-d', driverDoc('drv-d'), null);
    await domain.saveDoc('trips', 'trip-c', tripDoc('trip-c', { status: 'driver_assigned', driverId: 'drv-c' }), null);
    await domain.saveDoc('trips', 'trip-d', tripDoc('trip-d', { status: 'driver_assigned', driverId: 'drv-d' }), null);
  });
  const barrier = path.join(os.tmpdir(), `nomas-rc6-driver-${process.pid}`);
  fs.writeFileSync(barrier, '');
  const left = spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-a/assign-driver',
    RC4_BODY: JSON.stringify({ driverId: 'drv-rc6' }),
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: barrier,
  });
  waitFor(barrier, 'waiting');
  const right = spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-b/assign-driver',
    RC4_BODY: JSON.stringify({ driverId: 'drv-rc6' }),
  });
  fs.writeFileSync(barrier, 'go');
  const driverRace = [parseChild(await left), parseChild(await right)];
  assert.deepEqual(driverRace.map((row) => row.first.status).sort(), [200, 409]);
  assert.notEqual(driverRace[0].pid, driverRace[1].pid);

  const vehicleBarrier = path.join(os.tmpdir(), `nomas-rc6-vehicle-${process.pid}`);
  fs.writeFileSync(vehicleBarrier, '');
  const vehLeft = spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-c/assign-vehicle',
    RC4_BODY: JSON.stringify({ vehicleId: 'veh-rc6' }),
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: vehicleBarrier,
  });
  waitFor(vehicleBarrier, 'waiting');
  const vehRight = spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-d/assign-vehicle',
    RC4_BODY: JSON.stringify({ vehicleId: 'veh-rc6' }),
  });
  fs.writeFileSync(vehicleBarrier, 'go');
  const vehicleRace = [parseChild(await vehLeft), parseChild(await vehRight)];
  assert.deepEqual(vehicleRace.map((row) => row.first.status).sort(), [200, 409]);
});

test('same-trip assignment, availability, failed save, and reuse after delivery', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('drivers', 'drv-2', driverDoc('drv-2'), null);
    await domain.saveDoc('drivers', 'drv-4', driverDoc('drv-4'), null);
    await domain.saveDoc('drivers', 'drv-5', driverDoc('drv-5'), null);
    await domain.saveDoc('drivers', 'drv-3', driverDoc('drv-3'), null);
    await domain.saveDoc('vehicles', 'veh-2', {
      id: 'veh-2', providerId: 'prov-rc6', plate: 'أ ب 2', capacity: 4,
      insuranceValidUntil: '2035-01-01', animalTypes: ['horse'], status: 'active', active: true,
    }, null);
    await domain.saveDoc('trips', 'trip-same', tripDoc('trip-same'), null);
    await domain.saveDoc('trips', 'trip-block', tripDoc('trip-block'), null);
    await domain.saveDoc('trips', 'trip-next', tripDoc('trip-next'), null);
    await domain.saveDoc('trips', 'trip-free', tripDoc('trip-free'), null);
  });
  const barrier = path.join(os.tmpdir(), `nomas-rc6-same-${process.pid}`);
  fs.writeFileSync(barrier, '');
  const one = spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-same/assign-driver',
    RC4_BODY: JSON.stringify({ driverId: 'drv-4' }),
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: barrier,
  });
  waitFor(barrier, 'waiting');
  const two = spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-same/assign-driver',
    RC4_BODY: JSON.stringify({ driverId: 'drv-5' }),
  });
  fs.writeFileSync(barrier, 'go');
  parseChild(await one);
  parseChild(await two);
  const same = await withDomain((domain) => domain.getDoc('trips', 'trip-same'));
  assert.ok(['drv-4', 'drv-5'].includes(same.payload.driverId));

  await withDomain(async (domain) => {
    await domain.saveDoc('trips', 'trip-hold', tripDoc('trip-hold'), null);
  });
  const hold = path.join(os.tmpdir(), `nomas-rc6-hold-${process.pid}`);
  fs.writeFileSync(hold, '');
  const assigning = spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-hold/assign-driver',
    RC4_BODY: JSON.stringify({ driverId: 'drv-3' }),
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: hold,
  });
  waitFor(hold, 'waiting');
  const unavailable = spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/providers/me/drivers',
    RC4_BODY: JSON.stringify({
      id: 'drv-3', name: 'سائق', licenseNumber: 'L-drv-3', licenseValidUntil: '2035-01-01', available: false,
    }),
  });
  fs.writeFileSync(hold, 'go');
  parseChild(await assigning);
  parseChild(await unavailable);
  const held = await withDomain(async (domain) => ({
    trip: await domain.getDoc('trips', 'trip-hold'),
    driver: await domain.getDoc('drivers', 'drv-3'),
  }));
  assert.equal(held.trip.payload.driverId, 'drv-3');
  assert.equal(held.driver.payload.available, false);
  const blocked = parseChild(await spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST',     RC4_PATH: '/trips/trip-block/assign-driver',
    RC4_BODY: JSON.stringify({ driverId: 'drv-3' }),
  }));
  assert.equal(blocked.first.status, 409);

  const failed = parseChild(await spawnNode({
    RC5_FAULT_AFTER_READY: '1',
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-free/assign-driver',
    RC4_BODY: JSON.stringify({ driverId: 'drv-2' }),
  }));
  assert.equal(failed.first.status, 503);
  const untouched = parseChild(await spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'GET', RC4_PATH: '/trips/trip-free',
  }));
  assert.equal(untouched.first.json.trip.status, 'created');
  assert.equal(untouched.first.json.trip.driverId || null, null);

  const assigned = parseChild(await spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-free/assign-driver',
    RC4_BODY: JSON.stringify({ driverId: 'drv-2' }),
  }));
  assert.equal(assigned.first.status, 200, JSON.stringify(assigned.first.json));
  const vehicle = parseChild(await spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-free/assign-vehicle',
    RC4_BODY: JSON.stringify({ vehicleId: 'veh-2' }),
  }));
  assert.equal(vehicle.first.status, 200, JSON.stringify(vehicle.first.json));
  const steps = [
    'driver_en_route', 'arrived_at_pickup', 'loading_started', 'loading_completed',
    'in_transit', 'arrived_at_destination', 'unloading_started', 'unloading_completed', 'delivered',
  ];
  for (const toStatus of steps) {
    const moved = parseChild(await spawnNode({
      RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-free/transition',
      RC4_BODY: JSON.stringify({ toStatus }),
    }));
    assert.equal(moved.first.status, 200, `${toStatus} ${JSON.stringify(moved.first.json)}`);
  }
  const reused = parseChild(await spawnNode({
    RC4_USER: 'prov-rc6', RC4_METHOD: 'POST', RC4_PATH: '/trips/trip-next/assign-driver',
    RC4_BODY: JSON.stringify({ driverId: 'drv-2' }),
  }));
  assert.equal(reused.first.status, 200, JSON.stringify(reused.first.json));
});
