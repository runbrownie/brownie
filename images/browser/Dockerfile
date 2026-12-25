# The factory's built-in browser: Debian's Chromium under Xvfb, with a token-checking
# CDP forwarder (nginx) and an optional proxy helper (tinyproxy). Spec §3.
# Not built FROM base. The container runs as the host uid:gid; no user is created.
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates tini xvfb xauth \
      fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-dejavu fonts-freefont-ttf \
      nginx-light tinyproxy \
 && rm -rf /var/lib/apt/lists/*

# The big layer goes last, so a font bump doesn't download it again.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium \
 && rm -rf /var/lib/apt/lists/*

COPY launch.sh /usr/local/bin/launch.sh
COPY nginx.conf.template /etc/nginx/browser.conf.template

RUN chmod 0755 /usr/local/bin/launch.sh \
 && mkdir -p /profile /tmp/home \
 && chmod 1777 /profile /tmp/home

ENV HOME=/tmp/home DISPLAY=:99
EXPOSE 9410
ENTRYPOINT ["tini","--","/usr/local/bin/launch.sh"]
