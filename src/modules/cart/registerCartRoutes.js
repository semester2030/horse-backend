'use strict';

/**
 * Cart HTTP surface — commerce domain.
 * Domain logic for add-with-mutation-id lives in cart_intent.js.
 * Every await stays inside the route try/catch. Express 4 does not turn
 * a rejected async handler into next(err) by itself.
 */
const cartIntent = require('../../../cart_intent');
const marketplaceCommerce = require('../commerce/marketplace_commerce');

function getOrCreateCart(store, userId) {
  let cart = store.carts.get(userId);
  if (!cart) {
    cart = { userId, items: [], updatedAt: new Date().toISOString() };
    store.carts.set(userId, cart);
  }
  return cart;
}

function cloneLines(cart, userId) {
  const items = Array.isArray(cart && cart.items) ? cart.items : [];
  return {
    userId,
    items: items.map((line) => ({
      ...line,
      snapshot: line && line.snapshot && typeof line.snapshot === 'object'
        ? { ...line.snapshot }
        : line && line.snapshot,
    })),
    updatedAt: new Date().toISOString(),
    version: cart && cart.version,
  };
}

/**
 * @param {import('express').Express} app
 * @param {{ store: object, saveStore: Function, auth: Function, requireSessionUser: Function }} ctx
 */
function registerCartRoutes(app, ctx) {
  const { store, saveStore, auth, requireSessionUser } = ctx;

  async function commitCart(userId, status, body, draft) {
    if (ctx.commitCart) {
      const saved = await ctx.commitCart(userId, draft);
      if (saved && saved.ok === false) {
        return {
          status: saved.status || 409,
          body: {
            message: saved.message || 'تعذر حفظ السلة',
            code: saved.code,
          },
        };
      }
      return {
        status: saved && saved.replay ? 200 : status,
        body: (saved && saved.cart) || body,
      };
    }
    saveStore();
    return { status, body };
  }

  function send(res, saved) {
    res.status(saved.status).json(saved.body);
  }

  app.get('/cart', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (ctx.prepareCart) await ctx.prepareCart(req.authUserId);
      const cart = getOrCreateCart(store, req.authUserId);
      res.json(cart);
    } catch (err) {
      next(err);
    }
  });

  app.post('/cart/items', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (ctx.prepareCart) await ctx.prepareCart(req.authUserId);
      const bodyIn = req.body || {};
      if (ctx.refreshCatalogItem && bodyIn.catalogItemId) {
        await ctx.refreshCatalogItem(String(bodyIn.catalogItemId));
      }
      const mutationId = String(bodyIn.clientMutationId || '').trim();
      if (mutationId && ctx.readCartMutation) {
        const prev = await ctx.readCartMutation(req.authUserId, mutationId);
        if (prev) {
          const qty = Math.max(1, parseInt(bodyIn.quantity, 10) || 1);
          const same = String(prev.catalogItemId) === String(bodyIn.catalogItemId || '')
            && Number(prev.quantity) === qty;
          if (!same) {
            return res.status(409).json({
              message: 'مفتاح الإضافة مستخدم لعملية مختلفة',
              code: 'MUTATION_PAYLOAD_MISMATCH',
            });
          }
          if (ctx.prepareCart) await ctx.prepareCart(req.authUserId);
          return res.json(getOrCreateCart(store, req.authUserId));
        }
      }
      const result = cartIntent.addToCart({
        store,
        userId: req.authUserId,
        body: bodyIn,
        deferMutation: Boolean(ctx.deferCartMutation),
      });
      if (!result.ok) {
        return res.status(result.status).json({ message: result.message, code: result.code });
      }
      const draft = {
        userId: req.authUserId,
        items: result.cart.items,
        version: result.cart.version,
        updatedAt: result.cart.updatedAt,
        mutation: result.mutation || null,
      };
      send(res, await commitCart(req.authUserId, 200, result.cart, draft));
    } catch (err) {
      next(err);
    }
  });

  app.patch('/cart/items/:catalogItemId', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (ctx.prepareCart) await ctx.prepareCart(req.authUserId);
      const lineId = req.params.catalogItemId;
      if (ctx.refreshCatalogItem) await ctx.refreshCatalogItem(lineId);
      const cart = cloneLines(getOrCreateCart(store, req.authUserId), req.authUserId);
      const qty = parseInt(req.body?.quantity, 10);
      const idx = cart.items.findIndex((l) => l.catalogItemId === lineId);
      if (idx < 0) return res.status(404).json({ message: 'العنصر غير موجود في السلة' });
      const product = store.catalogItems.get(lineId);
      if (!Number.isFinite(qty) || qty < 1) {
        cart.items.splice(idx, 1);
        if (product) {
          marketplaceCommerce.clearCartHold(product, req.authUserId);
          store.catalogItems.set(product.id, product);
        }
      } else if (!product || product.category !== 'supplies' || (product.status || 'active') !== 'active' || product.inStock === false) {
        return res.status(400).json({ message: 'المنتج غير موجود أو غير متوفر' });
      } else {
        const avail = marketplaceCommerce.availableStock(product, {
          forUserId: req.authUserId,
        });
        if (avail < qty) {
          const availLabel = avail === Number.POSITIVE_INFINITY ? null : avail;
          return res.status(409).json({
            message:
              avail <= 0
                ? 'المنتج نفذ من المخزون'
                : `الكمية المتاحة ${availLabel} فقط`,
            available: availLabel,
            code: 'OUT_OF_STOCK',
          });
        }
        const quoted = marketplaceCommerce.quoteCatalogPrice(product.price, product.currency);
        if (!quoted.ok) {
          return res.status(quoted.status).json({ message: quoted.message, code: quoted.code });
        }
        const imageUrl =
          Array.isArray(product.images) && product.images.length > 0 ? product.images[0] : '';
        cart.items[idx].snapshot = {
          name: product.name,
          price: quoted.price,
          imageUrl,
          sellerId: product.sellerId,
          unit: product.unit || '',
          subCategory: product.subCategory || '',
        };
        marketplaceCommerce.setCartHold(product, req.authUserId, qty);
        store.catalogItems.set(product.id, product);
        cart.items[idx].quantity = qty;
      }
      if (!ctx.deferCartMutation) store.carts.set(req.authUserId, cart);
      send(res, await commitCart(req.authUserId, 200, cart, cart));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/cart/items/:catalogItemId', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (ctx.prepareCart) await ctx.prepareCart(req.authUserId);
      const cart = cloneLines(getOrCreateCart(store, req.authUserId), req.authUserId);
      const lineId = req.params.catalogItemId;
      const product = store.catalogItems.get(lineId);
      if (product) {
        marketplaceCommerce.clearCartHold(product, req.authUserId);
        store.catalogItems.set(product.id, product);
      }
      cart.items = cart.items.filter((l) => l.catalogItemId !== lineId);
      if (!ctx.deferCartMutation) store.carts.set(req.authUserId, cart);
      send(res, await commitCart(req.authUserId, 200, cart, cart));
    } catch (err) {
      next(err);
    }
  });

  app.delete('/cart', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (ctx.prepareCart) await ctx.prepareCart(req.authUserId);
      const cart = cloneLines(getOrCreateCart(store, req.authUserId), req.authUserId);
      for (const line of cart.items || []) {
        const product = store.catalogItems.get(String(line.catalogItemId || ''));
        if (product) {
          marketplaceCommerce.clearCartHold(product, req.authUserId);
          store.catalogItems.set(product.id, product);
        }
      }
      const cleared = {
        userId: req.authUserId,
        items: [],
        updatedAt: new Date().toISOString(),
        version: cart.version,
      };
      if (!ctx.deferCartMutation) store.carts.set(req.authUserId, cleared);
      send(res, await commitCart(req.authUserId, 200, cleared, cleared));
    } catch (err) {
      next(err);
    }
  });
}

module.exports = {
  registerCartRoutes,
  getOrCreateCart,
};
