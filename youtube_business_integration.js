'use strict';

const crypto = require('node:crypto');
const express = require('express');

const OAUTH_AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN = 'https://oauth2.googleapis.com/token';
const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3';
const YOUTUBE_UPLOAD = 'https://www.googleapis.com/upload/youtube/v3';
const YOUTUBE_ANALYTICS = 'https://youtubeanalytics.googleapis.com/v2';

const DEFAULT_SCOPES = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function signState(payload, secret) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return encoded + '.' + signature;
}

function readState(value, secret) {
  const [encoded, signature] = String(value || '').split('.');
  if (!encoded || !signature) return null;
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  if (!safeEqual(signature, expected)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); } catch { return null; }
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

async function parseResponse(response) {
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  if (!response.ok) {
    const error = new Error('YouTube API request failed');
    error.status = response.status;
    error.details = body;
    throw error;
  }
  return body;
}

async function refreshAccessToken(refreshToken, config, fetchImpl = fetch) {
  const response = await fetchImpl(OAUTH_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  return parseResponse(response);
}

async function apiRequest(path, { accessToken, params = {}, origin = YOUTUBE_API, fetchImpl = fetch } = {}) {
  if (!accessToken) throw Object.assign(new Error('YouTube access token is not configured'), { status: 503 });
  const url = new URL(origin + '/' + String(path).replace(/^\/+/, ''));
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const response = await fetchImpl(url, { headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' } });
  return parseResponse(response);
}

function createYouTubeRouter(options = {}) {
  const router = express.Router();
  const fetchImpl = options.fetchImpl || fetch;
  const audit = options.audit || (async () => {});
  const config = {
    clientId: options.clientId || process.env.YOUTUBE_CLIENT_ID || '',
    clientSecret: options.clientSecret || process.env.YOUTUBE_CLIENT_SECRET || '',
    redirectUri: options.redirectUri || process.env.YOUTUBE_REDIRECT_URI || '',
    stateSecret: options.stateSecret || process.env.YOUTUBE_STATE_SECRET || '',
  };
  const adminToken = () => options.adminToken || process.env.YOUTUBE_ADMIN_TOKEN || '';
  const tokenStore = options.tokenStore || {
    async get() { return { access_token: process.env.YOUTUBE_ACCESS_TOKEN || '', refresh_token: process.env.YOUTUBE_REFRESH_TOKEN || '' }; },
    async set() { throw Object.assign(new Error('A durable encrypted token store is required'), { status: 503 }); },
  };

  function requireAdmin(req, res, next) {
    if (!adminToken() || !safeEqual(req.get('x-richo-admin-token'), adminToken())) {
      return res.status(401).json({ error: 'Human administrator approval required' });
    }
    next();
  }

  async function accessToken() {
    const stored = await tokenStore.get('richo-youtube');
    if (stored.access_token && (!stored.expires_at || stored.expires_at > Date.now() + 60000)) return stored.access_token;
    if (!stored.refresh_token) throw Object.assign(new Error('YouTube account is not connected'), { status: 401 });
    const refreshed = await refreshAccessToken(stored.refresh_token, config, fetchImpl);
    await tokenStore.set('richo-youtube', {
      ...stored,
      access_token: refreshed.access_token,
      expires_at: Date.now() + Number(refreshed.expires_in || 3600) * 1000,
    });
    return refreshed.access_token;
  }

  router.get('/connect', requireAdmin, (req, res) => {
    if (!config.clientId || !config.redirectUri || !config.stateSecret) return res.status(503).json({ error: 'YouTube OAuth is not configured' });
    const state = signState({ nonce: crypto.randomUUID(), exp: Math.floor(Date.now() / 1000) + 600 }, config.stateSecret);
    const url = new URL(OAUTH_AUTHORIZE);
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', config.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('include_granted_scopes', 'true');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('scope', (options.scopes || DEFAULT_SCOPES).join(' '));
    url.searchParams.set('state', state);
    res.redirect(url.toString());
  });

  router.get('/callback', async (req, res) => {
    if (!config.clientId || !config.clientSecret || !config.redirectUri || !config.stateSecret) {
      return res.status(503).json({ error: 'YouTube OAuth is not configured' });
    }
    const state = readState(req.query.state, config.stateSecret);
    if (!state || !req.query.code) return res.status(400).json({ error: 'Invalid OAuth callback' });
    try {
      const response = await fetchImpl(OAUTH_TOKEN, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code: String(req.query.code),
          grant_type: 'authorization_code',
          redirect_uri: config.redirectUri,
        }),
      });
      const tokens = await parseResponse(response);
      const existing = (await tokenStore.get('richo-youtube')) || {};
      await tokenStore.set('richo-youtube', {
        ...existing,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token || existing.refresh_token,
        scope: tokens.scope || existing.scope,
        expires_at: Date.now() + Number(tokens.expires_in || 3600) * 1000,
      });
      await audit('youtube.connected', { scope: tokens.scope });
      res.json({ connected: true });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message, details: error.details });
    }
  });

  router.get('/channel', requireAdmin, async (req, res) => {
    try {
      const data = await apiRequest('channels', {
        accessToken: await accessToken(),
        params: { part: 'snippet,statistics,contentDetails', mine: 'true' },
        fetchImpl,
      });
      await audit('youtube.channel.read', { count: (data.items || []).length });
      res.json(data);
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message, details: error.details });
    }
  });

  router.get('/analytics', requireAdmin, async (req, res) => {
    const endDate = String(req.query.endDate || new Date().toISOString().slice(0, 10));
    const startDate = String(req.query.startDate || new Date(Date.now() - 28 * 86400000).toISOString().slice(0, 10));
    try {
      const report = await apiRequest('reports', {
        accessToken: await accessToken(),
        origin: YOUTUBE_ANALYTICS,
        params: {
          ids: 'channel==MINE',
          startDate,
          endDate,
          metrics: 'views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost',
          dimensions: 'day',
          sort: 'day',
        },
        fetchImpl,
      });
      res.json(report);
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message, details: error.details });
    }
  });

  router.post('/uploads/resumable', requireAdmin, express.json({ limit: '256kb' }), async (req, res) => {
    const title = String(req.body.title || '').trim();
    const description = String(req.body.description || '').trim();
    const privacyStatus = String(req.body.privacyStatus || 'private');
    if (!title || title.length > 100) return res.status(400).json({ error: 'title is required and must be 100 characters or fewer' });
    if (!['private', 'unlisted'].includes(privacyStatus)) return res.status(400).json({ error: 'Initial uploads must be private or unlisted' });
    const publishAt = req.body.publishAt ? new Date(req.body.publishAt) : null;
    if (publishAt && (Number.isNaN(publishAt.getTime()) || publishAt.getTime() <= Date.now() || privacyStatus !== 'private')) {
      return res.status(400).json({ error: 'publishAt must be a valid future timestamp and requires private status' });
    }
    const url = new URL(YOUTUBE_UPLOAD + '/videos');
    url.searchParams.set('uploadType', 'resumable');
    url.searchParams.set('part', 'snippet,status');
    url.searchParams.set('notifySubscribers', 'false');
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + await accessToken(),
          'Content-Type': 'application/json',
          'X-Upload-Content-Type': String(req.body.mimeType || 'video/mp4'),
        },
        body: JSON.stringify({
          snippet: { title, description, tags: Array.isArray(req.body.tags) ? req.body.tags.slice(0, 30) : [], categoryId: String(req.body.categoryId || '28') },
          status: { privacyStatus, selfDeclaredMadeForKids: Boolean(req.body.madeForKids), ...(publishAt ? { publishAt: publishAt.toISOString() } : {}) },
        }),
      });
      if (!response.ok) await parseResponse(response);
      const uploadUrl = response.headers.get('location');
      if (!uploadUrl) throw Object.assign(new Error('YouTube did not return a resumable upload URL'), { status: 502 });
      await audit('youtube.upload.approved', { title, privacyStatus, publishAt: publishAt && publishAt.toISOString() });
      res.status(201).json({ uploadUrl, expires: 'session-defined', next: 'PUT video bytes to uploadUrl' });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message, details: error.details });
    }
  });

  return router;
}

module.exports = {
  DEFAULT_SCOPES,
  apiRequest,
  createYouTubeRouter,
  readState,
  refreshAccessToken,
  safeEqual,
  signState,
};
