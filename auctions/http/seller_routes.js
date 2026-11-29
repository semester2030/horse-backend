'use strict';

const harajInspection = require('../services/haraj_inspection');
const harajAfterMarket = require('../services/haraj_after_market');
  const harajReview = require('../services/haraj_auctioneer_review');
const { getPool } = require('../db');
const { sendAuctionError } = require('../http_errors');


function registerAuctionSellerRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
    queryService,
  } = deps;
  router.get('/mine', auth, requireSessionUser, async (req, res) => {
    try {
      const { getPool } = require('../db');
      const list = await queryService.listSellerAuctions(getPool(), req.authUserId, {
        limit: req.query.limit,
      });
      const pool = getPool();
      for (const item of list) {
        item.harajReview = await harajReview.sellerReviewSummary(pool, {
          id: item.id,
          status: item.status,
        });
        item.harajInspection = await harajInspection.publicSummary(pool, item.id);
        item.harajAfterMarket = await harajAfterMarket.publicSummary(pool, item.id);
      }
      res.json({
        auctions: list,
        serverTime: new Date().toISOString(),
      });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTION_MINE_ERROR');
    }
  });
}

module.exports = { registerAuctionSellerRoutes };
