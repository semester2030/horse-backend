'use strict';

const { withTransaction } = require('../db');
const harajHistory = require('../services/haraj_history_analytics');
const harajRisk = require('../services/haraj_risk_disputes');
const { sendAuctionError } = require('../http_errors');


function registerAuctionHistoryRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
    historyActorRole,
  } = deps;
  router.get('/haraj/history', auth, requireSessionUser, async (req, res) => {
    try {
      const role = historyActorRole(req);
      const result = await withTransaction((client) =>
        harajHistory.loadHistoryList(client, {
          species: req.query.species,
          status: req.query.status,
          from: req.query.from,
          to: req.query.to,
          afterHarajMode: req.query.afterHarajMode,
          inspectionOutcome: req.query.inspectionOutcome,
          roomSessionId: req.query.roomSessionId,
          sessionId: req.query.sessionId,
          limit: req.query.limit,
        }, {
          role: role === 'auctioneer' ? 'auctioneer' : 'user',
          actorUserId: req.authUserId,
        }),
      );
      if (req.query.format === 'csv') {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        return res.send(harajHistory.toCsv(result.items));
      }
      res.json({ history: result, ai: harajHistory.AI_STATUS });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/haraj/analytics', auth, requireSessionUser, async (req, res) => {
    try {
      if (historyActorRole(req) === 'auctioneer') {
        return res.status(403).json({
          message: 'Auctioneer cannot read seller/admin analytics',
          code: 'ANALYTICS_FORBIDDEN',
        });
      }
      const analytics = await withTransaction((client) =>
        harajHistory.getAnalytics(client, {
          species: req.query.species,
          status: req.query.status,
          from: req.query.from,
          to: req.query.to,
          afterHarajMode: req.query.afterHarajMode,
          inspectionOutcome: req.query.inspectionOutcome,
          roomSessionId: req.query.roomSessionId,
          sessionId: req.query.sessionId,
        }, { role: 'seller', actorUserId: req.authUserId }),
      );
      res.json({ analytics, ai: harajHistory.AI_STATUS });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/haraj/cases/:id', auth, requireSessionUser, async (req, res) => {
    try {
      const detail = await withTransaction((client) => harajRisk.getCase(client, req.params.id));
      const reporter = detail.case?.reporterUserId;
      const isReporter = String(reporter) === String(req.authUserId);
      if (!isReporter) {
        return res.status(403).json({ message: 'Not authorized for this case', code: 'CASE_FORBIDDEN' });
      }
      res.json(harajRisk.publicCaseView(detail));
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/:id/haraj-history', auth, requireSessionUser, async (req, res) => {
    try {
      const record = await withTransaction((client) =>
        harajHistory.getRecord(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          actorRole: historyActorRole(req),
        }),
      );
      res.json({ history: record, ai: harajHistory.AI_STATUS });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });
}

module.exports = { registerAuctionHistoryRoutes };
