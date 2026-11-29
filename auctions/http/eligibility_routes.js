'use strict';

const { withTransaction } = require('../db');
const harajG10 = require('../services/haraj_bidder_security');
const { sendAuctionError } = require('../http_errors');


function registerAuctionEligibilityRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
  } = deps;
  router.get('/haraj/me/eligibility', auth, requireSessionUser, async (req, res) => {
    try {
      const dossier = await withTransaction((client) => harajG10.getSelfEligibility(client, req.authUserId));
      res.json({
        eligibility: dossier,
        livekit: { implemented: false, classification: 'NOT IMPLEMENTED / NOT TESTED' },
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });
}

module.exports = { registerAuctionEligibilityRoutes };
