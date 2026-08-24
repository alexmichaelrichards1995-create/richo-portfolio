# Meta Business Suite integration

This module connects the R.I.C.H.O. backend to Meta through the official Graph API. It provides a signed webhook receiver, a connection health check, Page and Instagram Business asset discovery, and human-approved Facebook Page publishing.

## Mount the router

```js
const express = require('express');
const { createMetaRouter } = require('./meta_business_integration');

const app = express();
app.use('/integrations/meta', createMetaRouter({
  audit: async (action, detail) => console.log({ action, detail }),
  onWebhook: async (payload) => {
    // Persist normalized Page, Instagram, Messenger or lead events here.
  },
}));
```

Do not put credentials in source code or client-side JavaScript.

## Required server environment

- `META_APP_SECRET`: Meta App secret.
- `META_WEBHOOK_VERIFY_TOKEN`: a new random value used only for webhook verification.
- `META_SYSTEM_USER_ACCESS_TOKEN`: server-side token issued for the R.I.C.H.O. Meta app/business.
- `META_ADMIN_TOKEN`: separate random token required for administrator-only routes.
- `META_PAGE_ID`: Richo Systems Facebook Page ID.
- `META_GRAPH_VERSION`: optional Graph API version; defaults to `v26.0`.
- `META_GRAPH_ORIGIN`: optional and intended only for controlled tests.

Configure the Meta webhook callback as:

`https://YOUR_BACKEND_HOST/integrations/meta/webhook`

Use the exact `META_WEBHOOK_VERIFY_TOKEN` as the Verify Token in the Meta App Dashboard.

## Initial permissions

Request only capabilities actually enabled in R.I.C.H.O. Start with read/diagnostic access and add publishing, messaging, leads and advertising permissions through Meta App Review as their UI workflows are completed. Keep the app in development mode until verification, privacy-policy, data-deletion and review requirements are satisfied.

## Routes

- `GET /integrations/meta/health`: tests the configured token against `/me`.
- `GET /integrations/meta/assets`: administrator-only Page and Instagram asset discovery; tokens are removed from responses.
- `GET /integrations/meta/webhook`: Meta challenge verification.
- `POST /integrations/meta/webhook`: HMAC-SHA256 verified webhook intake.
- `POST /integrations/meta/publish/facebook`: administrator-approved Page post publishing.

Publishing requires `x-richo-admin-token: <META_ADMIN_TOKEN>`. This is a server-to-server control and must not be exposed in browser code.

## Safety boundary

This foundation does not create ads, change budgets, send unsolicited messages, or publish automatically. Add durable event idempotency, encrypted tenant token storage, role-based user sessions and a review queue before enabling multi-user production operation.
