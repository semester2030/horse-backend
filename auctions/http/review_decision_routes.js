'use strict';

const { withTransaction } = require('../db');
  const { requireHarajAuctioneer } = require('../services/haraj_auctioneer_auth');
  const harajReview = require('../services/haraj_auctioneer_review');
const { sendAuctionError } = require('../http_errors');


function registerAuctionReviewDecisionRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
    reviewAction,
  } = deps;
  router.get('/haraj/review/:id/history', auth, requireSessionUser, requireHarajAuctioneer, async (req, res) => {
    try {
      const history = await withTransaction(async (client) => {
        await harajReview.getReviewable(client, req.params.id, req.authUserId);
        return harajReview.listHistory(client, req.params.id, { includeInternal: true });
      });
      res.json({ history });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTIONEER_HISTORY_ERROR');
    }
  });

  router.get('/haraj/review/:id', auth, requireSessionUser, requireHarajAuctioneer, async (req, res) => {
    try {
      const auction = await withTransaction((client) =>
        harajReview.getReviewable(client, req.params.id, req.authUserId),
      );
      res.json({
        auction,
        dataClasses: {
          sellerProvided: ['title', 'description', 'species', 'breed', 'media', 'location', 'inspection', 'startingPrice', 'reservePrice'],
          systemVerified: ['id', 'status', 'createdAt', 'ownerUserId', 'minimumIncrement'],
          auctioneerNotes: ['harajReview.internalNote'],
        },
      });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTIONEER_GET_ERROR');
    }
  });
  router.post(
    '/haraj/review/:id/accept',
    auth,
    requireSessionUser,
    requireHarajAuctioneer,
    reviewAction((client, args) => harajReview.acceptLot(client, args)),
  );
  router.post(
    '/haraj/review/:id/request-changes',
    auth,
    requireSessionUser,
    requireHarajAuctioneer,
    reviewAction((client, args) => harajReview.requestChanges(client, args)),
  );
  router.post(
    '/haraj/review/:id/reject',
    auth,
    requireSessionUser,
    requireHarajAuctioneer,
    reviewAction((client, args) => harajReview.rejectLot(client, args)),
  );
  router.post(
    '/haraj/review/:id/notes',
    auth,
    requireSessionUser,
    requireHarajAuctioneer,
    reviewAction((client, args) =>
      harajReview.addInternalNote(client, { ...args, note: args.internalNote }),
    ),
  );
}

module.exports = { registerAuctionReviewDecisionRoutes };
