'use strict';

const { withTransaction } = require('../db');
const {
  prepareAudioSession,
  startAudioSession,
  pauseAudioSession,
  resumeAudioSession,
  endAudioSession,
  mintAudioToken,
  getAudioState,
  publicAudioState,
} = require('../services/audio_service');
const { PRE_AUDIO_CONTRACT } = require('../audio/pre_audio_contract');


function registerAuctionAudioRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
    audio,
    audioError,
  } = deps;
  router.get('/audio/pre-audio-contract', (req, res) => {
    res.json({ contract: PRE_AUDIO_CONTRACT });
  });
  router.get('/:id/audio', auth, requireSessionUser, async (req, res) => {
    try {
      const state = await withTransaction((client) =>
        getAudioState(client, req.params.id, audio),
      );
      res.json({ audio: state, biddingContinues: true });
    } catch (err) {
      audioError(res, err);
    }
  });

  router.post('/:id/audio/prepare', auth, requireSessionUser, async (req, res) => {
    try {
      const session = await withTransaction((client) =>
        prepareAudioSession(client, req.params.id, req.authUserId, audio),
      );
      res.status(201).json({
        session,
        audio: publicAudioState(session, { providerConfigured: audio.isConfigured }),
        biddingContinues: true,
      });
    } catch (err) {
      audioError(res, err);
    }
  });

  router.post('/:id/audio/start', auth, requireSessionUser, async (req, res) => {
    try {
      const session = await withTransaction((client) =>
        startAudioSession(client, req.params.id, req.authUserId, audio),
      );
      res.json({
        session,
        audio: publicAudioState(session, { providerConfigured: audio.isConfigured }),
        biddingContinues: true,
      });
    } catch (err) {
      audioError(res, err);
    }
  });

  router.post('/:id/audio/pause', auth, requireSessionUser, async (req, res) => {
    try {
      const session = await withTransaction((client) =>
        pauseAudioSession(client, req.params.id, req.authUserId),
      );
      res.json({
        session,
        audio: publicAudioState(session, { providerConfigured: audio.isConfigured }),
        biddingContinues: true,
      });
    } catch (err) {
      audioError(res, err);
    }
  });

  router.post('/:id/audio/resume', auth, requireSessionUser, async (req, res) => {
    try {
      const session = await withTransaction((client) =>
        resumeAudioSession(client, req.params.id, req.authUserId),
      );
      res.json({
        session,
        audio: publicAudioState(session, { providerConfigured: audio.isConfigured }),
        biddingContinues: true,
      });
    } catch (err) {
      audioError(res, err);
    }
  });

  router.post('/:id/audio/end', auth, requireSessionUser, async (req, res) => {
    try {
      const session = await withTransaction((client) =>
        endAudioSession(client, req.params.id, req.authUserId, {
          reason: req.body?.reason,
        }),
      );
      res.json({
        session,
        audio: publicAudioState(session, { providerConfigured: audio.isConfigured }),
        biddingContinues: true,
      });
    } catch (err) {
      audioError(res, err);
    }
  });

  router.post('/:id/audio/token', auth, requireSessionUser, async (req, res) => {
    try {
      const publish = req.body?.publish === true;
      const token = await withTransaction((client) =>
        mintAudioToken(client, req.params.id, req.authUserId, audio, { publish }),
      );
      res.json({ token, biddingContinues: true });
    } catch (err) {
      audioError(res, err);
    }
  });
}

module.exports = { registerAuctionAudioRoutes };
