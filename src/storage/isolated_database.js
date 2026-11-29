'use strict';

/**
 * Guard for tests that open a database.
 * The database name is taken from the URL path after percent-decoding.
 * A word such as "test" anywhere else in the string is not accepted.
 */

const ALLOWED_DATABASES = new Set([
  'nomas_p2_rc2c_isolated',
  'nomas_p3_store_isolated',
  'nomas_p3_auctions_isolated',
  'nomas_p3_auctions_011_isolated',
]);

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

const ALLOWED_QUERY_KEYS = new Set(['application_name', 'sslmode', 'connect_timeout']);

function refused(message) {
  const err = new Error(message);
  err.code = 'ISOLATED_DB_REFUSED';
  return err;
}

function databaseNameFromPath(pathname) {
  const raw = String(pathname || '').replace(/^\/+/, '');
  if (!raw) {
    throw refused('رابط القاعدة بلا اسم');
  }
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch (_) {
    throw refused('اسم القاعدة بترميز غير صالح');
  }
  if (decoded !== raw) {
    try {
      const twice = decodeURIComponent(decoded);
      if (twice !== decoded && (twice === 'nomas_auctions' || ALLOWED_DATABASES.has(twice))) {
        decoded = twice;
      }
    } catch (_) {
      /* single decode is enough when the second pass is not a known name */
    }
  }
  if (!decoded || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
    throw refused('اسم القاعدة غير مقبول');
  }
  return decoded;
}

function assertIsolatedTestDatabase(connectionString) {
  const raw = String(connectionString || '').trim();
  if (!raw) {
    throw refused('رابط القاعدة فارغ');
  }
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    throw refused('رابط القاعدة غير صالح');
  }
  const protocol = String(url.protocol || '').toLowerCase();
  if (protocol !== 'postgresql:' && protocol !== 'postgres:') {
    throw refused('بروتوكول القاعدة يجب أن يكون postgresql');
  }
  const host = String(url.hostname || '').toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    throw refused('الاتصال مسموح فقط على الجهاز المحلي');
  }
  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_QUERY_KEYS.has(String(key).toLowerCase())) {
      throw refused('مُعامل اتصال غير مسموح في رابط الاختبار');
    }
  }
  const database = databaseNameFromPath(url.pathname);
  if (database === 'nomas_auctions' || database.startsWith('nomas_auctions_')) {
    throw refused('ممنوع استخدام قاعدة المزادات التشغيلية');
  }
  if (!ALLOWED_DATABASES.has(database)) {
    throw refused('اسم القاعدة ليس ضمن قواعد الاختبار المعزولة');
  }
  return {
    database,
    host,
    port: url.port || '5432',
  };
}

module.exports = {
  ALLOWED_DATABASES,
  assertIsolatedTestDatabase,
};
