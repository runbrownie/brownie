# The relay: socat and nothing else. One container per Docker runner forwards a fixed port to a fixed endpoint (the
# drive, and the agent listener on each agent network). Spec §9.2. The factory runs it as its own uid:gid with every capability
# dropped and a read-only root, so the user below only matters when the image is run by hand.
FROM public.ecr.aws/docker/library/alpine:3.22

RUN apk add --no-cache socat \
 && adduser -D -H -u 10001 relay

USER 10001:10001
ENTRYPOINT ["/usr/bin/socat"]
