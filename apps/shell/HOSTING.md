# Hosting the Brownie app

This folder is the Brownie app: static files (HTML, scripts, styles, icons and a service worker) with no server of its own. Serve it from its own https origin, for example `https://app.example.com`. It frames and talks to your Brownie servers, each at its own origin.

## Headers

Every response needs the headers listed in `_headers`, in this same folder. That file is the authoritative list: copy from it, and don't copy values from anywhere else, since they change between releases. Cloudflare Pages and Netlify read `_headers` as it is, so a static upload of this folder needs nothing more.

For nginx, Caddy or another server, translate each line of `_headers`. In nginx, a header is an `add_header ... always;` line. For example, the Content-Security-Policy line of `_headers` becomes:

```nginx
add_header Content-Security-Policy "<the value from _headers, on one line>" always;
```

Repeat that for `Referrer-Policy`, `X-Content-Type-Options` and `Permissions-Policy`. `_headers` also sets `Cache-Control: no-store` on everything except `/assets/*`, whose hashed files are immutable, so `/`, `/index.html`, `/sw.js`, `/manifest.webmanifest` and `/theme-boot.js` are never cached. In nginx, put the security headers and `add_header Cache-Control "no-store" always;` at the server level, and give `/assets/` its own `location` with the `Cache-Control` line from `_headers`. A `location` that has any `add_header` drops the ones from the level above, so repeat the security headers inside it.

## Single-page fallback

Unknown paths such as `/w/...` and `/add` must serve `index.html` with status 200 (not a 404 or a redirect). In nginx: `try_files $uri /index.html;`.

## Allow your app on your servers

Each Brownie server only accepts an app origin it has been told about. On each server set:

```
BROWNIE_CLIENT_ORIGINS=https://app.example.com
```

Use exact origins, separated by commas: no wildcards and no paths. Keep `https://web.runbrownie.com` in the list if people also use the hosted app, for example `BROWNIE_CLIENT_ORIGINS=https://app.example.com,https://web.runbrownie.com`. Then restart the server.

## https only

Serve the app over https only. The service worker, notifications and installing to the Home Screen need a secure origin, and the app's policy only lets it talk to https servers.
