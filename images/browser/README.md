# Browser image

The factory's built-in browser: one container per agent running Debian's Chromium under Xvfb, with a token-checking CDP forwarder in front. Spec: `docs/superpowers/specs/2026-12-04-builtin-browser.md` (§3, §6.3). It is not built from `images/base`.

## Contents

- `chromium` (Debian bookworm build), `xvfb`, `xauth`
- fonts: liberation, noto core, noto CJK, noto color emoji, dejavu, freefont
- `nginx-light`: the forwarder on `0.0.0.0:9410` (TLS), proxying to Chromium's CDP on `127.0.0.1:9222`
- `openssl` (through `ca-certificates`): makes the forwarder's key and certificate at each start
- `tinyproxy`: the optional proxy helper on `127.0.0.1:8118`
- `tini`, `ca-certificates`

No node, agent-browser or Playwright. About 1.4 GB uncompressed (Chromium adds about 500 MB).

## Licences

Debian's `chromium` is BSD-3-Clause and others (its source comes from Debian: `apt-get source chromium`). tinyproxy is GPL-2.0-or-later. nginx is BSD-2-Clause. The fonts are OFL or Apache-2.0 or similar free licences (see each package's `/usr/share/doc/<pkg>/copyright`).

## Contract

- Entrypoint: `tini -- /usr/local/bin/launch.sh`. It runs as any uid (the factory passes the host uid:gid; no user exists in the image) with `HOME=/tmp/home`.
- Mounts: `/profile` (rw), and a tmpfs at `/run/browser` writable by the container's uid.
- Secrets: after the start, an exec as the container's uid runs the factory's provisioning script with the token and `proxy.conf` on stdin: it makes `key.pem` and `cert.pem` with `openssl`, writes `proxy.conf` (when given) and the `token` (last), all 0600, and prints the certificate. `launch.sh` waits up to 30 s for `token`.
- Env: `TZ`, `LANG`, and `BROWSER_PROXY=1` when there is a `proxy.conf`.
- Port: 9410, TLS 1.3 only, with the certificate made at this start (the factory pins its SHA-256). Requests need `Authorization: Bearer <token>`; without it they get 401.
- Exit: 0 when Chromium exits (for example after `Browser.close`).

## Run it by hand

```sh
mkdir -p /tmp/bp && chmod 777 /tmp/bp
docker run -d --name bb --user 4242:4242 \
  --security-opt seccomp=images/browser/seccomp/chromium.json \
  --cap-drop ALL --security-opt no-new-privileges --init --shm-size 1g \
  -p 127.0.0.1:9410:9410 \
  --tmpfs /run/browser:mode=0700,uid=4242,gid=4242 \
  -v /tmp/bp:/profile \
  brownie-browser:test
# The token on stdin (here a test value), then the script makes the certificate and prints it.
printf 'secret\n' | docker exec -i bb /bin/sh -c 'set -eu; umask 077; cd /run/browser;
  /usr/bin/openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
    -subj /CN=brownie-browser -keyout key.pem -out cert.pem 2>/dev/null;
  IFS= read -r t; printf "%s" "$t" > token; /bin/cat cert.pem' > /tmp/bb-cert.pem
curl --cacert /tmp/bb-cert.pem --resolve brownie-browser:9410:127.0.0.1 \
  -H 'Authorization: Bearer secret' https://brownie-browser:9410/json/version
```

Smoke test: `docker build -t brownie-browser:test images/browser && images/browser/test/smoke.sh brownie-browser:test` (needs docker, curl, jq and node 24).

## Seccomp

Chromium's sandbox needs user namespaces, so the container runs with `seccomp/chromium.json`, which is Docker's default profile plus a recorded diff: `clone`, `clone3`, `unshare`, `setns` and `chroot` allowed without the capability or argument filters (`seccomp/diff.json`, each rule with its reason). `seccomp/generate.sh` rebuilds it from the pinned `seccomp/upstream-default.json` (commit noted in the script). `--no-sandbox` is never used.
