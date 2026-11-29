'use strict';

const crypto = require('crypto');
const { Pool } = require('pg');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { checkoutContentHash } = require('./commerce_fingerprint');
const { runCommerceMigrations, rollbackCommerceMigrations } = require('./commerce_migrate');
const marketplaceCommerce = require('../modules/commerce/marketplace_commerce');

function productFromRow(row) {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  const item = {
    ...payload,
    id: row.id,
    sellerId: row.seller_id,
    stockQuantity: row.stock_quantity,
    price: Number(row.price),
    status: row.status,
    category: row.category,
  };
  marketplaceCommerce.syncInStockFlag(item);
  return item;
}

function openCommerceStore(connectionString, options = {}) {
  const target = assertIsolatedTestDatabase(connectionString);
  const pool = new Pool({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 5000,
  });
  let readyPromise = null;
  let fault = options.fault || null;
  const hooks = { beforeAnonymizeUpdate: null };
  let closed = false;

  async function assertLiveDatabase() {
    const current = await pool.query('SELECT current_database() AS name');
    const name = current.rows[0] && current.rows[0].name;
    if (name !== target.database) {
      const err = new Error('قاعدة الاتصال لا تطابق اسم الاختبار المعزول');
      err.code = 'ISOLATED_DB_REFUSED';
      throw err;
    }
  }

  function ready() {
    if (!readyPromise) {
      readyPromise = (async () => {
        await assertLiveDatabase();
        await runCommerceMigrations(pool);
      })();
    }
    return readyPromise;
  }

  async function withTransaction(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        /* already closed */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function upsertCatalog(item) {
    await ready();
    const stock =
      item.stockQuantity == null || item.stockQuantity === ''
        ? null
        : Math.floor(Number(item.stockQuantity));
    await pool.query(
      `INSERT INTO commerce_catalog_items
        (id, seller_id, stock_quantity, price, status, category, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (id) DO UPDATE SET
         seller_id = EXCLUDED.seller_id,
         stock_quantity = EXCLUDED.stock_quantity,
         price = EXCLUDED.price,
         status = EXCLUDED.status,
         category = EXCLUDED.category,
         payload = EXCLUDED.payload,
         version = commerce_catalog_items.version + 1`,
      [
        item.id,
        String(item.sellerId || ''),
        stock,
        Number(item.price),
        String(item.status || 'active'),
        String(item.category || ''),
        JSON.stringify(item),
      ],
    );
  }

  async function deleteCatalogItem(id, options = {}) {
    await ready();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM commerce_catalog_items WHERE id = $1', [id]);
      if (options.audit) {
        await client.query(
          `INSERT INTO commerce_outbox (kind, event_id, payload)
           VALUES ('audit', $1, $2::jsonb)
           ON CONFLICT (event_id) DO NOTHING`,
          [`audit:catalog.delete:${id}`, JSON.stringify(options.audit)],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async function pendingOutbox(kind) {
    await ready();
    const found = await pool.query(
      `SELECT id, kind, event_id, payload
       FROM commerce_outbox
       WHERE delivered_at IS NULL AND kind = $1
       ORDER BY id`,
      [String(kind)],
    );
    return found.rows;
  }

  async function markOutboxDelivered(eventId) {
    await ready();
    await pool.query(
      'UPDATE commerce_outbox SET delivered_at = NOW() WHERE event_id = $1 AND delivered_at IS NULL',
      [String(eventId)],
    );
  }

  async function readCart(userId) {
    await ready();
    const found = await pool.query(
      'SELECT user_id, items, updated_at, version FROM commerce_carts WHERE user_id = $1',
      [userId],
    );
    if (!found.rows[0]) return null;
    const row = found.rows[0];
    return {
      userId: row.user_id,
      items: Array.isArray(row.items) ? row.items : [],
      updatedAt: row.updated_at,
      version: Number(row.version),
    };
  }

  function cartFromDb(userId, row) {
    if (!row) {
      return { userId, items: [], updatedAt: null, version: null };
    }
    return {
      userId,
      items: Array.isArray(row.items) ? row.items : [],
      updatedAt: row.updated_at,
      version: Number(row.version),
    };
  }

  async function writeCart(cart, options = {}) {
    await ready();
    if (!cart || !cart.userId) {
      return { ok: false, status: 400, message: 'السلة غير صالحة' };
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const mutation = options.mutation;
      if (mutation && mutation.id) {
        const inserted = await client.query(
          `INSERT INTO commerce_cart_mutations
            (user_id, mutation_id, catalog_item_id, quantity)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, mutation_id) DO NOTHING
           RETURNING mutation_id`,
          [
            cart.userId,
            String(mutation.id),
            String(mutation.catalogItemId || ''),
            Math.floor(Number(mutation.quantity) || 0),
          ],
        );
        if (inserted.rowCount === 0) {
          const prev = await client.query(
            `SELECT catalog_item_id, quantity
             FROM commerce_cart_mutations
             WHERE user_id = $1 AND mutation_id = $2`,
            [cart.userId, String(mutation.id)],
          );
          const row = prev.rows[0];
          const same = row
            && String(row.catalog_item_id) === String(mutation.catalogItemId || '')
            && Number(row.quantity) === Math.floor(Number(mutation.quantity) || 0);
          if (!same) {
            await client.query('ROLLBACK');
            return {
              ok: false,
              status: 409,
              code: 'MUTATION_PAYLOAD_MISMATCH',
              message: 'مفتاح الإضافة مستخدم لعملية مختلفة',
            };
          }
          const current = await client.query(
            'SELECT items, updated_at, version FROM commerce_carts WHERE user_id = $1',
            [cart.userId],
          );
          await client.query('COMMIT');
          return { ok: true, replay: true, cart: cartFromDb(cart.userId, current.rows[0]) };
        }
      }
      const items = JSON.stringify(cart.items || []);
      const version = Number(cart.version);
      if (!Number.isInteger(version) || version < 1) {
        const inserted = await client.query(
          `INSERT INTO commerce_carts (user_id, items, updated_at, version)
           VALUES ($1, $2::jsonb, NOW(), 1)
           ON CONFLICT (user_id) DO NOTHING
           RETURNING version, items, updated_at`,
          [cart.userId, items],
        );
        if (inserted.rowCount !== 1) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            status: 409,
            code: 'CART_VERSION_CONFLICT',
            message: 'السلة تغيّرت؛ أعد القراءة ثم أعد المحاولة',
          };
        }
        await client.query('COMMIT');
        return { ok: true, cart: cartFromDb(cart.userId, inserted.rows[0]) };
      }
      const updated = await client.query(
        `UPDATE commerce_carts
         SET items = $2::jsonb, version = version + 1, updated_at = NOW()
         WHERE user_id = $1 AND version = $3
         RETURNING version, items, updated_at`,
        [cart.userId, items, version],
      );
      if (updated.rowCount !== 1) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          status: 409,
          code: 'CART_VERSION_CONFLICT',
          message: 'السلة تغيّرت؛ أعد القراءة ثم أعد المحاولة',
        };
      }
      await client.query('COMMIT');
      return { ok: true, cart: cartFromDb(cart.userId, updated.rows[0]) };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        /* ignore */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function readCartMutation(userId, mutationId) {
    await ready();
    const found = await pool.query(
      `SELECT catalog_item_id, quantity
       FROM commerce_cart_mutations
       WHERE user_id = $1 AND mutation_id = $2`,
      [userId, String(mutationId || '')],
    );
    if (!found.rows[0]) return null;
    return {
      catalogItemId: found.rows[0].catalog_item_id,
      quantity: Number(found.rows[0].quantity),
    };
  }

  async function getCatalogItem(id) {
    await ready();
    if (fault === 'catalog-read-fail') {
      const err = new Error('تعذر قراءة المنتج');
      err.code = 'COMMERCE_READ_FAILED';
      err.status = 503;
      throw err;
    }
    const found = await pool.query(
      `SELECT id, seller_id, stock_quantity, price, status, category, payload, version
       FROM commerce_catalog_items WHERE id = $1`,
      [id],
    );
    if (!found.rows[0]) return null;
    const item = productFromRow(found.rows[0]);
    item.version = Number(found.rows[0].version);
    item.stockQuantity = found.rows[0].stock_quantity;
    return item;
  }

  async function listCatalog() {
    await ready();
    const found = await pool.query(
      `SELECT id, seller_id, stock_quantity, price, status, category, payload, version
       FROM commerce_catalog_items`,
    );
    return found.rows.map((row) => {
      const item = productFromRow(row);
      item.version = Number(row.version);
      item.stockQuantity = row.stock_quantity;
      return item;
    });
  }

  async function updateCatalog(input) {
    await ready();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        `SELECT id, seller_id, stock_quantity, price, status, category, payload, version
         FROM commerce_catalog_items WHERE id = $1 FOR UPDATE`,
        [input.id],
      );
      if (!found.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, message: 'المنتج غير موجود' };
      }
      const row = found.rows[0];
      if (!input.asAdmin && String(row.seller_id) !== String(input.sellerId || '')) {
        await client.query('ROLLBACK');
        return { ok: false, status: 403, message: 'غير مصرح بتعديل هذا المنتج' };
      }
      const patch = input.patch || {};
      const applied = marketplaceCommerce.applyCatalogFieldPatch(productFromRow(row), patch);
      if (!applied.ok) {
        await client.query('ROLLBACK');
        return { ok: false, status: applied.status || 400, message: applied.message, code: applied.code };
      }
      const product = applied.product;
      if (patch.moderationNote != null) product.moderationNote = String(patch.moderationNote).slice(0, 500);
      const touchStock = applied.stockTouched;
      product.id = row.id;
      product.sellerId = row.seller_id;
      product.category = row.category;
      if (!touchStock) product.stockQuantity = row.stock_quantity;
      const saved = await client.query(
        `UPDATE commerce_catalog_items SET
           price = $2,
           status = $3,
           category = $4,
           payload = $5::jsonb,
           stock_quantity = CASE WHEN $6::boolean THEN $7::integer ELSE stock_quantity END,
           version = version + 1
         WHERE id = $1 AND version = $8
         RETURNING id, seller_id, stock_quantity, price, status, category, payload, version`,
        [
          input.id,
          Number(product.price),
          String(product.status || row.status || 'active'),
          String(product.category || row.category),
          JSON.stringify(product),
          touchStock,
          touchStock ? product.stockQuantity : null,
          Number(row.version),
        ],
      );
      if (saved.rowCount !== 1) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          status: 409,
          code: 'CATALOG_VERSION_CONFLICT',
          message: 'تغيّر المنتج؛ أعد القراءة ثم أعد المحاولة',
        };
      }
      if (input.audit) {
        const auditEventId = `audit:catalog.moderate:${input.id}:${row.version}`;
        await client.query(
          `INSERT INTO commerce_outbox (kind, event_id, payload)
           VALUES ('audit', $1, $2::jsonb)
           ON CONFLICT (event_id) DO NOTHING`,
          [auditEventId, JSON.stringify({ ...input.audit, id: auditEventId })],
        );
      }
      await client.query('COMMIT');
      const item = productFromRow(saved.rows[0]);
      item.version = Number(saved.rows[0].version);
      item.stockQuantity = saved.rows[0].stock_quantity;
      return { ok: true, item };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        /* ignore */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function getOrder(id) {
    await ready();
    const found = await pool.query('SELECT payload FROM commerce_orders WHERE id = $1', [id]);
    return found.rows[0] ? found.rows[0].payload : null;
  }

  async function listAllOrders() {
    await ready();
    const found = await pool.query('SELECT payload FROM commerce_orders ORDER BY created_at DESC');
    return found.rows.map((row) => row.payload);
  }

  async function listOrders({ userId, providerId, customerId, status }) {
    await ready();
    const params = [];
    let where = '';
    if (providerId) {
      params.push(String(providerId));
      where = 'WHERE seller_id = $1';
    } else if (customerId) {
      params.push(String(customerId));
      where = 'WHERE user_id = $1';
    } else {
      params.push(String(userId));
      where = 'WHERE user_id = $1 OR seller_id = $1';
    }
    const found = await pool.query(
      `SELECT payload FROM commerce_orders ${where} ORDER BY created_at DESC`,
      params,
    );
    let list = found.rows.map((row) => row.payload);
    if (status) list = list.filter((order) => order.status === status);
    return list;
  }

  async function saveOrderAndStock(order, deltas) {
    await ready();
    await withTransaction(async (client) => {
      const updated = await client.query(
        `UPDATE commerce_orders
         SET seller_id = $2, total = $3, payload = $4::jsonb
         WHERE id = $1`,
        [order.id, String(order.sellerId || ''), Number(order.total) || 0, JSON.stringify(order)],
      );
      if (updated.rowCount !== 1) {
        const err = new Error('الطلب غير محفوظ في القاعدة');
        err.code = 'STORE_PERSIST_FAILED';
        throw err;
      }
      for (const delta of deltas || []) {
        if (!delta || !delta.delta) continue;
        const stock = await client.query(
          `UPDATE commerce_catalog_items
           SET stock_quantity = stock_quantity + $2, version = version + 1
           WHERE id = $1 AND stock_quantity IS NOT NULL`,
          [delta.id, delta.delta],
        );
        if (stock.rowCount !== 1) {
          const err = new Error('تعذر تحديث المخزون');
          err.code = 'STORE_PERSIST_FAILED';
          throw err;
        }
      }
    });
  }

  async function importFromStore(store) {
    await ready();
    await withTransaction(async (client) => {
      for (const item of store.catalogItems ? store.catalogItems.values() : []) {
        const stock =
          item.stockQuantity == null || item.stockQuantity === ''
            ? null
            : Math.floor(Number(item.stockQuantity));
        await client.query(
          `INSERT INTO commerce_catalog_items
            (id, seller_id, stock_quantity, price, status, category, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
           ON CONFLICT (id) DO NOTHING`,
          [
            item.id,
            String(item.sellerId || ''),
            stock,
            Number(item.price) || 0.01,
            String(item.status || 'active'),
            String(item.category || 'supplies'),
            JSON.stringify(item),
          ],
        );
      }
      for (const cart of store.carts ? store.carts.values() : []) {
        await client.query(
          `INSERT INTO commerce_carts (user_id, items, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (user_id) DO NOTHING`,
          [cart.userId, JSON.stringify(cart.items || [])],
        );
      }
      for (const order of store.orders ? store.orders.values() : []) {
        await client.query(
          `INSERT INTO commerce_orders (id, user_id, seller_id, total, payload, created_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, COALESCE($6::timestamptz, NOW()))
           ON CONFLICT (id) DO NOTHING`,
          [
            order.id,
            String(order.userId || ''),
            String(order.sellerId || ''),
            Number(order.total) || 0,
            JSON.stringify(order),
            order.createdAt || null,
          ],
        );
      }
    });
  }

  async function counts() {
    await ready();
    const catalog = await pool.query('SELECT COUNT(*)::int AS n FROM commerce_catalog_items');
    const orders = await pool.query('SELECT COUNT(*)::int AS n FROM commerce_orders');
    return { catalog: catalog.rows[0].n, orders: orders.rows[0].n };
  }

  async function loadAll() {
    await ready();
    const catalog = await pool.query(
      'SELECT id, seller_id, stock_quantity, price, status, category, payload FROM commerce_catalog_items',
    );
    const carts = await pool.query('SELECT user_id, items, updated_at FROM commerce_carts');
    const orders = await pool.query('SELECT payload FROM commerce_orders');
    const attempts = await pool.query(
      'SELECT user_id, idempotency_key, content_hash, order_ids FROM commerce_checkout_attempts WHERE state = $1',
      ['committed'],
    );
    const catalogItems = new Map();
    for (const row of catalog.rows) catalogItems.set(row.id, productFromRow(row));
    const cartMap = new Map();
    for (const row of carts.rows) {
      cartMap.set(row.user_id, {
        userId: row.user_id,
        items: Array.isArray(row.items) ? row.items : [],
        updatedAt: row.updated_at,
      });
    }
    const orderMap = new Map();
    for (const row of orders.rows) {
      if (row.payload && row.payload.id) orderMap.set(row.payload.id, row.payload);
    }
    const checkoutAttempts = new Map();
    for (const row of attempts.rows) {
      checkoutAttempts.set(`${row.user_id}::${row.idempotency_key}`, {
        orderIds: row.order_ids,
        contentHash: row.content_hash,
      });
    }
    return { catalogItems, carts: cartMap, orders: orderMap, checkoutAttempts };
  }

  async function stockOf(id) {
    await ready();
    const found = await pool.query(
      'SELECT stock_quantity FROM commerce_catalog_items WHERE id = $1',
      [id],
    );
    return found.rows[0] ? found.rows[0].stock_quantity : null;
  }

  async function checkout(input) {
    await ready();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const userId = String(input.userId || '');
      const key = String(input.idempotencyKey || '').trim();
      const paymentMethod = String(input.paymentMethod || 'cash');
      const shippingAddress =
        input.shippingAddress && typeof input.shippingAddress === 'object'
          ? input.shippingAddress
          : {};
      const hash = checkoutContentHash({ shippingAddress, paymentMethod });

      if (key) {
        await client.query(
          `INSERT INTO commerce_checkout_attempts
            (user_id, idempotency_key, content_hash, order_ids, state)
           VALUES ($1, $2, $3, '{}', 'pending')
           ON CONFLICT (user_id, idempotency_key) DO NOTHING`,
          [userId, key, hash],
        );
        const prev = await client.query(
          `SELECT content_hash, order_ids, state
           FROM commerce_checkout_attempts
           WHERE user_id = $1 AND idempotency_key = $2
           FOR UPDATE`,
          [userId, key],
        );
        const row = prev.rows[0];
        if (row.content_hash !== hash) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            status: 409,
            code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
            message: 'مفتاح التكرار لا يطابق محتوى الطلب',
          };
        }
        if (row.state === 'committed') {
          const orders = await loadOrders(client, row.order_ids);
          await client.query('COMMIT');
          return { ok: true, status: 200, replay: true, orders };
        }
      }

      if (paymentMethod === 'card') {
        await client.query('ROLLBACK');
        return {
          ok: false,
          status: 400,
          message: 'الدفع بالبطاقة غير متاح حالياً — استخدم الدفع عند الاستلام',
        };
      }

      const cart = await client.query(
        'SELECT items FROM commerce_carts WHERE user_id = $1 FOR UPDATE',
        [userId],
      );
      const items = cart.rows[0] && Array.isArray(cart.rows[0].items) ? cart.rows[0].items : [];
      if (items.length === 0) {
        await client.query('ROLLBACK');
        return { ok: false, status: 400, message: 'السلة فارغة' };
      }

      const ids = [...new Set(items.map((line) => String(line.catalogItemId || '')).filter(Boolean))];
      const catalog = await client.query(
        `SELECT id, seller_id, stock_quantity, price, status, category, payload
         FROM commerce_catalog_items
         WHERE id = ANY($1::text[])
         FOR UPDATE`,
        [ids],
      );
      const catalogMap = new Map();
      for (const row of catalog.rows) catalogMap.set(row.id, productFromRow(row));
      const validated = marketplaceCommerce.validateCartLines(items, catalogMap, {
        forUserId: userId,
      });
      if (!validated.ok) {
        await client.query('ROLLBACK');
        const issue = validated.issues[0] || {};
        return {
          ok: false,
          status: validated.status || 409,
          code: issue.code || 'CART_INVALID',
          message: issue.message || 'تعذر إتمام الطلب — تحقق من السلة',
          issues: validated.issues,
        };
      }

      for (const line of validated.lines) {
        if (line.product.stockQuantity == null) continue;
        const updated = await client.query(
          `UPDATE commerce_catalog_items
           SET stock_quantity = stock_quantity - $2, version = version + 1
           WHERE id = $1 AND stock_quantity IS NOT NULL AND stock_quantity >= $2`,
          [line.catalogItemId, line.quantity],
        );
        if (updated.rowCount !== 1) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            status: 409,
            code: 'OUT_OF_STOCK',
            message: 'تعذر خصم المخزون',
          };
        }
      }

      if (fault === 'checkout-before-commit') {
        await client.query('ROLLBACK');
        return {
          ok: false,
          status: 503,
          code: 'PERSIST_FAILED',
          message: 'تعذر حفظ الطلب',
        };
      }

      const created = [];
      for (const group of validated.orders) {
        const sellerId = group.sellerId;
        const lines = group.lines;
        const total = group.total;
        const orderLines = lines.map((line) => ({
          catalogItemId: line.catalogItemId,
          quantity: line.quantity,
          title: line.title,
          unitPrice: line.unitPrice,
          currency: line.currency,
          imageUrl: line.imageUrl,
        }));
        const orderId = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        const now = new Date().toISOString();
        const order = {
          id: orderId,
          userId,
          sellerId,
          customerName: String(input.customerName || 'عميل'),
          customerPhone: String(input.customerPhone || ''),
          lines: orderLines,
          total,
          currency: lines[0].currency,
          status: 'placed',
          paymentMethod: 'cash',
          paymentStatus: 'unpaid',
          stockDeducted: true,
          shippingAddress,
          trackingNumber: '',
          createdAt: now,
          updatedAt: now,
        };
        await client.query(
          `INSERT INTO commerce_orders (id, user_id, seller_id, total, payload, created_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)`,
          [orderId, userId, sellerId, group.totalText, JSON.stringify(order), now],
        );
        created.push(order);
      }

      await client.query(
        `UPDATE commerce_carts
         SET items = '[]'::jsonb, version = version + 1, updated_at = NOW()
         WHERE user_id = $1`,
        [userId],
      );
      for (const order of created) {
        const eventId = `order:${order.id}:placed`;
        await client.query(
          `INSERT INTO commerce_outbox (kind, event_id, payload)
           VALUES ('notify', $1, $2::jsonb)
           ON CONFLICT (event_id) DO NOTHING`,
          [eventId, JSON.stringify({
            eventId,
            userId: order.sellerId,
            title: 'طلب متجر جديد',
            body: `${order.lines.length} صنف · ${order.total} ر.س`,
            meta: { type: 'order', orderId: order.id, status: 'placed', paymentStatus: 'unpaid' },
          })],
        );
      }
      if (key) {
        await client.query(
          `UPDATE commerce_checkout_attempts
           SET content_hash = $3, order_ids = $4, state = 'committed'
           WHERE user_id = $1 AND idempotency_key = $2`,
          [userId, key, hash, created.map((order) => order.id)],
        );
      }
      const stockRows = await client.query(
        `SELECT id, stock_quantity FROM commerce_catalog_items WHERE id = ANY($1::text[])`,
        [ids],
      );
      await client.query('COMMIT');
      return {
        ok: true,
        status: 201,
        orders: created,
        stock: stockRows.rows,
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        /* ignore */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function drainOutbox() {
    await ready();
    if (fault === 'outbox-before-durable') {
      const err = new Error('تعذر حفظ الإشعار');
      err.code = 'NOTIFY_PERSIST_FAILED';
      throw err;
    }
    const client = await pool.connect();
    const delivered = [];
    try {
      await client.query('BEGIN');
      const pending = await client.query(
        `SELECT id, kind, event_id, payload
         FROM commerce_outbox
         WHERE delivered_at IS NULL
         ORDER BY id
         LIMIT 100
         FOR UPDATE SKIP LOCKED`,
      );
      for (const row of pending.rows) {
        const note = row.payload && typeof row.payload === 'object' ? row.payload : {};
        const eventId = String(row.event_id || note.eventId || `outbox:${row.id}`);
        if (row.kind === 'notify' && note.userId) {
          await client.query(
            `INSERT INTO commerce_notifications (event_id, user_id, title, body, meta)
             VALUES ($1, $2, $3, $4, $5::jsonb)
             ON CONFLICT (event_id) DO NOTHING`,
            [
              eventId,
              String(note.userId),
              String(note.title || 'تنبيه'),
              String(note.body || ''),
              JSON.stringify(note.meta && typeof note.meta === 'object' ? note.meta : {}),
            ],
          );
          await client.query(
            `UPDATE commerce_outbox SET delivered_at = NOW()
             WHERE id = $1 AND delivered_at IS NULL`,
            [row.id],
          );
          delivered.push({
            eventId,
            userId: note.userId,
            title: note.title,
            body: note.body,
            meta: note.meta || {},
          });
        }
      }
      await client.query('COMMIT');
      return delivered;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        /* ignore */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function listNotifications() {
    await ready();
    const found = await pool.query(
      `SELECT event_id, user_id, title, body, meta, created_at
       FROM commerce_notifications
       ORDER BY created_at`,
    );
    return found.rows.map((row) => ({
      eventId: row.event_id,
      userId: row.user_id,
      title: row.title,
      body: row.body,
      meta: row.meta || {},
      createdAt: row.created_at,
    }));
  }

  async function transitionOrder(input) {
    await ready();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        'SELECT payload, version FROM commerce_orders WHERE id = $1 FOR UPDATE',
        [input.id],
      );
      if (!found.rows[0]) {
        await client.query('ROLLBACK');
        return { ok: false, status: 404, message: 'الطلب غير موجود' };
      }
      const existing = found.rows[0].payload;
      const version = Number(found.rows[0].version);
      const actorId = String(input.actorId || '');
      const isSeller = String(existing.sellerId || '') === actorId;
      const isCustomer = String(existing.userId || '') === actorId;
      if (!input.asAdmin && !isSeller && !isCustomer) {
        await client.query('ROLLBACK');
        return { ok: false, status: 403, message: 'غير مصرح' };
      }

      async function savePayload(order, previousStatus) {
        const saved = await client.query(
          `UPDATE commerce_orders
           SET seller_id = $2, total = $3, payload = $4::jsonb, version = version + 1
           WHERE id = $1 AND version = $5 AND payload->>'status' = $6`,
          [
            order.id,
            String(order.sellerId || ''),
            Number(order.total) || 0,
            JSON.stringify(order),
            version,
            String(previousStatus),
          ],
        );
        return saved.rowCount === 1;
      }

      if (input.confirmCollection === true) {
        if (!isSeller) {
          await client.query('ROLLBACK');
          return { ok: false, status: 403, message: 'تأكيد التحصيل للبائع فقط' };
        }
        if (input.nextStatus != null && String(input.nextStatus) !== String(existing.status)) {
          await client.query('ROLLBACK');
          return { ok: false, status: 400, message: 'لا يُجمع تغيير الحالة مع التحصيل في الطلب نفسه' };
        }
        const collection = marketplaceCommerce.assertCashCollection(existing);
        if (!collection.ok) {
          await client.query('ROLLBACK');
          return { ok: false, status: collection.status, message: collection.message };
        }
        const collected = {
          ...existing,
          paymentStatus: 'collected',
          collectedBy: actorId,
          collectedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        const saved = await client.query(
          `UPDATE commerce_orders
           SET payload = $2::jsonb, version = version + 1
           WHERE id = $1 AND version = $3
             AND payload->>'status' = $4
             AND payload->>'paymentStatus' = 'unpaid'`,
          [input.id, JSON.stringify(collected), version, String(existing.status)],
        );
        if (saved.rowCount !== 1) {
          await client.query('ROLLBACK');
          return { ok: false, status: 409, code: 'ORDER_STATE_CONFLICT', message: 'تغيّرت حالة الطلب' };
        }
        const eventId = `order:${input.id}:collected`;
        await client.query(
          `INSERT INTO commerce_outbox (kind, event_id, payload)
           VALUES ('notify', $1, $2::jsonb)
           ON CONFLICT (event_id) DO NOTHING`,
          [eventId, JSON.stringify({
            eventId,
            userId: existing.userId,
            title: 'تأكيد التحصيل',
            body: 'تم تحصيل مبلغ الطلب عند الاستلام',
            meta: { type: 'order', orderId: input.id, paymentStatus: 'collected' },
          })],
        );
        await client.query('COMMIT');
        return { ok: true, order: collected };
      }

      const nextStatus = input.nextStatus != null ? String(input.nextStatus) : '';
      if (input.asAdmin && input.adminNote != null && !nextStatus) {
        const noted = {
          ...existing,
          adminNote: String(input.adminNote).slice(0, 500),
          updatedAt: new Date().toISOString(),
        };
        if (!(await savePayload(noted, existing.status))) {
          await client.query('ROLLBACK');
          return { ok: false, status: 409, code: 'ORDER_STATE_CONFLICT', message: 'تغيّرت حالة الطلب' };
        }
        await client.query('COMMIT');
        return { ok: true, order: noted };
      }
      if (!nextStatus) {
        if (isSeller && input.trackingNumber != null) {
          const patched = {
            ...existing,
            trackingNumber: String(input.trackingNumber),
            updatedAt: new Date().toISOString(),
          };
          if (!(await savePayload(patched, existing.status))) {
            await client.query('ROLLBACK');
            return { ok: false, status: 409, code: 'ORDER_STATE_CONFLICT', message: 'تغيّرت حالة الطلب' };
          }
          await client.query('COMMIT');
          return { ok: true, order: patched };
        }
        await client.query('ROLLBACK');
        return { ok: false, status: 400, message: 'status مطلوب' };
      }

      const lineIds = [...new Set((existing.lines || []).map((line) => String(line.catalogItemId || '')).filter(Boolean))];
      const catalog = await client.query(
        `SELECT id, seller_id, stock_quantity, price, status, category, payload, version
         FROM commerce_catalog_items WHERE id = ANY($1::text[]) FOR UPDATE`,
        [lineIds.length ? lineIds : ['__none__']],
      );
      const catalogMap = new Map();
      for (const row of catalog.rows) catalogMap.set(row.id, productFromRow(row));
      const result = marketplaceCommerce.applyOrderStatusChange({
        order: existing,
        nextStatus,
        catalogItems: catalogMap,
        role: input.asAdmin ? 'admin' : (isSeller ? 'seller' : 'customer'),
        trackingNumber: isSeller ? input.trackingNumber : undefined,
      });
      if (!result.ok) {
        await client.query('ROLLBACK');
        return { ok: false, status: 400, message: result.message };
      }
      if (input.asAdmin && input.adminNote != null) {
        result.order.adminNote = String(input.adminNote).slice(0, 500);
      }
      if (!result.changed && !(input.asAdmin && input.adminNote != null)) {
        await client.query('COMMIT');
        return { ok: true, order: existing, unchanged: true };
      }
      const stockTouched = [];
      if (marketplaceCommerce.shouldRestoreStock(existing.status, nextStatus, existing.stockDeducted)) {
        for (const line of existing.lines || []) {
          const itemId = String(line.catalogItemId || '');
          const qty = Math.max(1, Math.floor(Number(line.quantity) || 1));
          const product = catalogMap.get(itemId);
          if (!product || product.stockQuantity == null) continue;
          const restored = await client.query(
            `UPDATE commerce_catalog_items
             SET stock_quantity = stock_quantity + $2, version = version + 1
             WHERE id = $1 AND stock_quantity IS NOT NULL`,
            [itemId, qty],
          );
          if (restored.rowCount !== 1) {
            await client.query('ROLLBACK');
            return { ok: false, status: 409, code: 'OUT_OF_STOCK', message: 'تعذر استعادة المخزون' };
          }
          stockTouched.push(itemId);
        }
      }
      if (!(await savePayload(result.order, existing.status))) {
        await client.query('ROLLBACK');
        return { ok: false, status: 409, code: 'ORDER_STATE_CONFLICT', message: 'تغيّرت حالة الطلب' };
      }
      const peer = isSeller ? existing.userId : existing.sellerId;
      if (peer) {
        const eventId = `order:${input.id}:status:${result.order.status}`;
        await client.query(
          `INSERT INTO commerce_outbox (kind, event_id, payload)
           VALUES ('notify', $1, $2::jsonb)
           ON CONFLICT (event_id) DO NOTHING`,
          [eventId, JSON.stringify({
            eventId,
            userId: peer,
            title: 'تحديث طلب المتجر',
            body: `الحالة: ${result.order.status}`,
            meta: { type: 'order', orderId: input.id, status: result.order.status },
          })],
        );
      }
      const stockRows = stockTouched.length
        ? await client.query(
          'SELECT id, stock_quantity FROM commerce_catalog_items WHERE id = ANY($1::text[])',
          [stockTouched],
        )
        : { rows: [] };
      await client.query('COMMIT');
      return { ok: true, order: result.order, stock: stockRows.rows };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        /* ignore */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    target,
    ready,
    upsertCatalog,
    deleteCatalogItem,
    pendingOutbox,
    markOutboxDelivered,
    updateCatalog,
    getCatalogItem,
    listCatalog,
    readCart,
    writeCart,
    readCartMutation,
    getOrder,
    listOrders,
    listAllOrders,
    transitionOrder,
    drainOutbox,
    listNotifications,
    saveOrderAndStock,
    importFromStore,
    counts,
    loadAll,
    stockOf,
    checkout,
    rollbackMigrations: async () => {
      await assertLiveDatabase();
      await rollbackCommerceMigrations(pool);
      readyPromise = null;
    },
    migrate: async () => {
      await assertLiveDatabase();
      return runCommerceMigrations(pool);
    },
    anonymizeUser: async (userId) => {
      await ready();
      if (fault === 'anonymize-fail') {
        const err = new Error('تعذر تجهيل الطلبات');
        err.status = 503;
        err.code = 'COMMERCE_WRITE_FAILED';
        throw err;
      }
      const anon = `deleted_${String(userId).slice(0, 8)}`;
      await withTransaction(async (client) => {
        await client.query(
          `SELECT id FROM commerce_orders WHERE user_id = $1 OR seller_id = $1 FOR UPDATE`,
          [String(userId)],
        );
        if (hooks.beforeAnonymizeUpdate) await hooks.beforeAnonymizeUpdate(client, String(userId));
        await client.query(
          `UPDATE commerce_orders
             SET user_id = $2,
                 version = version + 1,
                 payload = jsonb_set(
                   jsonb_set(
                     jsonb_set(
                       jsonb_set(payload, '{userId}', to_jsonb($2::text), true),
                       '{customerName}', '"[redacted]"'::jsonb, true),
                     '{customerPhone}', '"[redacted]"'::jsonb, true),
                   '{shippingAddress}', '"[redacted]"'::jsonb, true)
           WHERE user_id = $1`,
          [String(userId), anon],
        );
        await client.query(
          `UPDATE commerce_orders
             SET seller_id = $2,
                 version = version + 1,
                 payload = jsonb_set(payload, '{sellerId}', to_jsonb($2::text), true)
           WHERE seller_id = $1`,
          [String(userId), anon],
        );
        await client.query('DELETE FROM commerce_carts WHERE user_id = $1', [String(userId)]);
        await client.query('DELETE FROM commerce_catalog_items WHERE seller_id = $1', [String(userId)]);
      });
    },
    query: (text, params) => pool.query(text, params),
    close: async () => {
      if (closed) return;
      closed = true;
      await pool.end();
    },
    isClosed: () => closed,
    setFault(next) {
      fault = next || null;
    },
    setHook(name, fn) {
      if (!Object.prototype.hasOwnProperty.call(hooks, name)) {
        const err = new Error('خطاف غير معروف');
        err.status = 500;
        throw err;
      }
      hooks[name] = fn;
    },
  };
}

async function loadOrders(client, orderIds) {
  const ids = Array.isArray(orderIds) ? orderIds : [];
  if (ids.length === 0) return [];
  const found = await client.query(
    'SELECT payload FROM commerce_orders WHERE id = ANY($1::text[])',
    [ids],
  );
  const byId = new Map(found.rows.map((row) => [row.payload.id, row.payload]));
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

module.exports = { openCommerceStore };
