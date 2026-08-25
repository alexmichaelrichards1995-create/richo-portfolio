# YouTube integration for R.I.C.H.O.

This server-side module connects the R.I.C.H.O. operating system to the official YouTube Data API and YouTube Analytics API.

## Included

- OAuth 2.0 authorization with signed, expiring state.
- Encrypted-token-store interface and automatic access-token refresh.
- Current channel and statistics discovery.
- 28-day analytics reporting.
- Approval-gated resumable video upload sessions.
- Private/unlisted-first publishing policy.
- Subscriber notifications disabled during controlled uploads.
- Audit hooks for connections and publishing approvals.

## Mounting

```js
const express = require('express');
const { createYouTubeRouter } = require('./youtube_business_integration');

app.use('/integrations/youtube', createYouTubeRouter({
  tokenStore: encryptedTokenStore,
  audit: async (action, detail) => auditLog.write(action, detail),
}));
```

## Required protected environment variables

- `YOUTUBE_CLIENT_ID`
- `YOUTUBE_CLIENT_SECRET`
- `YOUTUBE_REDIRECT_URI`
- `YOUTUBE_STATE_SECRET`
- `YOUTUBE_ADMIN_TOKEN`

The redirect URI should be:

`https://YOUR_BACKEND_HOST/integrations/youtube/callback`

Do not store OAuth credentials or refresh tokens in the repository, browser JavaScript, logs, analytics events or customer downloads.

## Google Cloud configuration

Enable the YouTube Data API v3 and YouTube Analytics API. Create an OAuth client of type Web application and register the exact redirect URI. Begin in testing mode with Alex as a test user. Request only the scopes present in `DEFAULT_SCOPES`.

Unverified API projects created after 28 July 2020 can have uploads restricted to private viewing. Complete Google's audit before representing public publishing as production-ready.

## Upload flow

1. A R.I.C.H.O. administrator approves metadata.
2. Call `POST /integrations/youtube/uploads/resumable` with `x-richo-admin-token`.
3. The module returns the Google resumable session URL.
4. The trusted backend uploads video bytes directly to that URL.
5. Keep the video private while captions, thumbnail, checks and final approval are completed.
6. Use a separately reviewed publish transition after Google API compliance and end-to-end tests.

The API currently rejects direct public uploads to preserve the R.I.C.H.O. human-approval boundary.
