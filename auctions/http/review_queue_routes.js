'use strict';

  const { requireHarajAuctioneer } = require('../services/haraj_auctioneer_auth');
  const harajReview = require('../services/haraj_auctioneer_review');
const { getPool } = require('../db');
const { sendAuctionError } = require('../http_errors');


function registerAuctionReviewQueueRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
  } = deps;
  router.get('/haraj/review/summary', auth, requireSessionUser, requireHarajAuctioneer, async (req, res) => {
    try {
      const counts = await harajReview.summaryCounts(getPool());
      res.json({ counts, serverTime: new Date().toISOString() });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTIONEER_SUMMARY_ERROR');
    }
  });

  router.get('/haraj/review/queue', auth, requireSessionUser, requireHarajAuctioneer, async (req, res) => {
    try {
      const auctions = await harajReview.listQueue(getPool(), {
        bucket: req.query.bucket,
        species: req.query.species,
        ownerUserId: req.query.seller,
        city: req.query.city || req.query.location,
        limit: req.query.limit,
      });
      res.json({ auctions, serverTime: new Date().toISOString() });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTIONEER_QUEUE_ERROR');
    }
  });
}

module.exports = { registerAuctionReviewQueueRoutes };
