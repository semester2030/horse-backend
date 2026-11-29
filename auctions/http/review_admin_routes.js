'use strict';

const { ENABLE_AUCTIONS } = require('../config');
const { withTransaction, isDbConfigured } = require('../db');
const { transitionAuction, appendEvent } = require('../services/auction_service');
const { endAudioSession } = require('../services/audio_service');
const { approveAuctionReview } = require('../services/approval_flow');
const { sendAuctionError } = require('../http_errors');


function registerAuctionReviewAdminRoutes(adminRouter, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    logAudit,
    auctionRealtime,
    adminActor,
  } = deps;
  const auctionRowReads = require('../services/auction_row_reads');
  adminRouter.post(
    '/auctions/:id/audio/force-end',
    requireAdminAuth,
    requirePerm('auctions:moderate'),
    async (req, res) => {
      if (!ENABLE_AUCTIONS || !isDbConfigured()) {
        return res.status(503).json({ message: 'Auctions not enabled/configured' });
      }
      try {
        const session = await withTransaction((client) =>
          endAudioSession(client, req.params.id, adminActor(req), {
            forced: true,
            reason: req.body?.reason || 'admin_force_end',
          }),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.audio.force_end',
          entityType: 'audio_session',
          entityId: session?.id || req.params.id,
        });
        res.json({ session, biddingContinues: true });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/:id/review',
    requireAdminAuth,
    requirePerm('auctions:moderate'),
    async (req, res) => {
      try {
        let beforeStatus;
        const auction = await withTransaction(async (client) => {
          beforeStatus = await auctionRowReads.readAuctionStatus(client, req.params.id);
          if (beforeStatus !== 'review') {
            const err = new Error('Auction not in review status');
            err.code = 'AUCTION_REVIEW_INVALID';
            err.status = 409;
            throw err;
          }

          if (!req.body?.approve) {
            const result = await transitionAuction(client, req.params.id, 'cancelled', {
              actorUserId: adminActor(req),
              reason: req.body?.reason,
            });
            await require('../services/auction_service').appendEvent(client, {
              auctionId: req.params.id,
              eventType: 'admin.review.rejected',
              payload: { reason: req.body?.reason || null },
              actorUserId: adminActor(req),
            });
            return result;
          }

          return approveAuctionReview(client, req.params.id, adminActor(req), {
            bypass: 'admin',
            reason: req.body?.reason,
          });
        });
        if (auctionRealtime) {
          auctionRealtime.publishTransition(beforeStatus, auction, {
            reason: req.body?.reason,
          });
        }
        const decision = req.body?.approve ? 'approved' : 'rejected';
        logAudit(ctx, {
          actorId: adminActor(req),
          action: `auctions.review.${decision}`,
          entityType: 'auction',
          entityId: auction.id,
        });
        res.json({ auction });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );
}

module.exports = { registerAuctionReviewAdminRoutes };
