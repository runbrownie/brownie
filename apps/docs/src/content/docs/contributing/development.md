---
title: Development
---

- `pnpm dev`: server on :3000, Vite on :5173 with a proxy. Open :5173.
- `pnpm test`: needs the compose Postgres.
- `pnpm typecheck`
- `pnpm lint` / `pnpm lint:fix`
- `pnpm db:generate` after schema changes.

The Base image workflow installs Sysbox CE v0.7.2 on its throwaway GitHub runners, sha256-pinned, and runs `images/base/test/sysbox-check/run-check.sh single` against the built image. That check is blocking, so Docker inside is exercised on every image change. The parallel churn check and our own kernel are run by hand on a Sysbox host, as described in the [check's README](https://github.com/runbrownie/brownie/blob/main/images/base/test/sysbox-check/README.md).
