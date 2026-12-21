# Temporary Netlify address for the pilot dashboard

Owner, 2026-12-02: "put it on netlify domain for now, make sure it is wired".

- Address: https://example-netlify-site.netlify.app/admin (Netlify project `example-netlify-site`, id
  `00000000-0000-4000-8000-000000000001`, team founder-a-gh). Not linked to a repository.
- It forwards `/admin` and `/admin/*` to the cloud's existing public listener
  (`https://cloudhost.example-tailnet.ts.net:10000`, docs/ops/PUBLIC_DASHBOARD.md). No cloud setting was changed.
- Deploy again after an edit: `netlify deploy --prod --dir site --site <id> --no-build` from this folder.
- Remove: delete the project in Netlify. The Funnel address keeps working either way.

MEASURED 2026-12-03 ~01:50Z: `/admin/login` 200 with the cloud's security headers and a Secure cookie; `/admin` 303 to
the login on the Netlify address; an empty sign-in form with the page's token reaches the cloud ("Wrong email or
password", 401); `/v1/device`, `/healthz`, `/remote-sign-in/x` 404.

Known limits (NOT tested signed in):
- Live pictures (Facebook sign-in from the Accounts page, the Browsers live view) use a WebSocket; Netlify's
  forwarding does not carry WebSockets, so these need the Funnel address.
- Salesperson sign-in links still open on the Funnel address (`META_LISTER_REMOTE_SIGN_IN_ORIGIN` unchanged).
- Netlify ends TLS, so dashboard traffic is readable by Netlify; with Funnel alone it was not.
- The cloud's sign-in limit sees Netlify's address for everyone who comes this way, so they share one limit.
