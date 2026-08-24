'use strict';

const crypto = require('node:crypto');
const express = require('express');

const DEFAULT_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v26.0';
const DEFAULT_GRAPH_ORIGIN = process.env.META_GRAPH_ORIGIN || 'https://graph.facebook.com';

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyMetaSignature(rawBody, signature, appSecret) {
  if (!Buffer.isBuffer(rawBody) || !appSecret || !String(signature || '').startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');
  return safeEqual(expected, signature);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw Object.assign(new Error('Missing required environment variable: ' + name), { status: 503 });
  return value;
}

function graphUrl(pathname, params = {}, graphVersion = DEFAULT_GRAPH_VERSION) {
  const path = String(pathname).replace(/^\/+/, '');
  const url = new URL('/' + graphVersion + '/' + path, DEFAULT_GRAPH_ORIGIN);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  return url;
}

async function graphRequest(pathname, { accessToken, method = 'GET', params = {}, body, fetchImpl = fetch, graphVersion } = {}) {
  if (!accessToken) throw Object.assign(new Error('Meta access token is not configured'), { status: 503 });
  const url = graphUrl(pathname, params, graphVersion);
  const response = await fetchImpl(url, {
    method,
    headers: {
      Authorization: 'Bearer ' + accessToken,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let result;
  try { result = text ? JSON.parse(text) : null; } catch { result = { raw: text }; }
  if (!response.ok) {
    const error = new Error('Meta Graph API request failed');
    error.status = response.status;
    error.meta = result;
    throw error;
  }
  return result;
}

function createMetaRouter(options = {}) {
  const router = express.Router();
  const fetchImpl = options.fetchImpl || fetch;
  const audit = options.audit || (async () => {});
  const onWebhook = options.onWebhook || (async () => {});
  const accessToken = () => options.accessToken || process.env.META_SYSTEM_USER_ACCESS_TOKEN || '';
  const pageId = () => options.pageId || process.env.META_PAGE_ID || '';
  const appSecret = () => options.appSecret || process.env.META_APP_SECRET || '';
  const verifyToken = () => options.verifyToken || process.env.META_WEBHOOK_VERIFY_TOKEN || '';
  const adminToken = () => options.adminToken || process.env.META_ADMIN_TOKEN || '';

  function requireAdmin(req, res, next) {
    if (!adminToken() || !safeEqual(req.get('x-richo-admin-token'), adminToken())) {
      return res.status(401).json({ error: 'Human administrator approval required' });
    }
    next();
  }

  router.get('/health', async (req, res) => {
    try {
      const account = await graphRequest('me', {
        accessToken: accessToken(),
        params: { fields: 'id,name' },
        fetchImpl,
        graphVersion: options.graphVersion,
      });
      res.json({ ok: true, graph_version: options.graphVersion || DEFAULT_GRAPH_VERSION, account });
    } catch (error) {
      res.status(error.status || 502).json({ ok: false, error: error.message, meta: error.meta });
    }
  });

  router.get('/assets', requireAdmin, async (req, res) => {
    try {
      const pages = await graphRequest('me/accounts', {
        accessToken: accessToken(),
        params: { fields: 'id,name,access_token,instagram_business_account{id,username,name}' },
        fetchImpl,
        graphVersion: options.graphVersion,
      });
      const sanitized = (pages.data || []).map(({ access_token, ...asset }) => asset);
      await audit('meta.assets.read', { count: sanitized.length });
      res.json({ data: sanitized, paging: pages.paging || null });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message, meta: error.meta });
    }
  });

  router.get('/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && verifyToken() && safeEqual(token, verifyToken())) return res.status(200).send(challenge);
    return res.status(403).json({ error: 'Webhook verification failed' });
  });

  router.post('/webhook', express.raw({ type: 'application/json', limit: '2mb' }), async (req, res) => {
    const signature = req.get('x-hub-signature-256');
    if (!verifyMetaSignature(req.body, signature, appSecret())) return res.status(401).json({ error: 'Invalid webhook signature' });
    let payload;
    try { payload = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
    res.status(200).json({ accepted: true });
    Promise.resolve(onWebhook(payload))
      .then(() => audit('meta.webhook.processed', { object: payload.object, entries: Array.isArray(payload.entry) ? payload.entry.length : 0 }))
      .catch((error) => audit('meta.webhook.failed', { error: error.message }));
  });

  router.post('/publish/facebook', requireAdmin, express.json({ limit: '256kb' }), async (req, res) => {
    if (!pageId()) return res.status(503).json({ error: 'META_PAGE_ID is not configured' });
    const message = String(req.body.message || '').trim();
    if (!message || message.length > 63206) return res.status(400).json({ error: 'message is required and must be within Facebook limits' });
    try {
      const result = await graphRequest(pageId() + '/feed', {
        accessToken: accessToken(),
        method: 'POST',
        body: { message },
        fetchImpl,
        graphVersion: options.graphVersion,
      });
      await audit('meta.facebook.published', { page_id: pageId(), post_id: result.id });
      res.status(201).json({ published: true, id: result.id });
    } catch (error) {
      res.status(error.status || 502).json({ error: error.message, meta: error.meta });
    }
  });

  return router;
}

module.exports = { createMetaRouter, graphRequest, graphUrl, safeEqual, verifyMetaSignature };
