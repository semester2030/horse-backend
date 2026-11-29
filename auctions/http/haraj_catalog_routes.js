'use strict';

const { withTransaction } = require('../db');
const { getPool } = require('../db');
const { sendAuctionError } = require('../http_errors');


function registerHarajCatalogAdminRoutes(adminRouter, deps) {
  const {
    requireAdminAuth,
    requirePerm,
  } = deps;
  const harajOps = require('../services/haraj_session_room');
  adminRouter.get(
    '/haraj/categories',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const categories = await withTransaction((client) => harajOps.listCategories(client));
        res.json({ categories });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/lots/eligible',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const auctions = await harajOps.listEligibleLots(getPool(), {
          species: req.query.species || req.query.category,
          limit: req.query.limit,
        });
        res.json({
          auctions,
          lotIdIsAuctionId: true,
        });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );
}

module.exports = { registerHarajCatalogAdminRoutes };
