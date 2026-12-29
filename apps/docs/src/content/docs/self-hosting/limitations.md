---
title: Limitations
---

- No password reset (#2).
- Agents on a Host runner run as the same user, so they can open each other's files, including [projects](../../concepts/projects/) they aren't assigned to. To keep projects apart, use a Docker runner. This includes a Chief of Staff on a Host runner, which can open every project.
- [Projects](../../concepts/projects/) are kept apart for agents on a Docker runner. On an SSH Docker runner with Docker inside turned on, we haven't verified this yet.
- A local agent's [built-in browser](../browser/) isn't isolated from the agent: local agents run as the same OS user and are usually in the `docker` group, so they can reach the browser's port and token file, read its profile folder, or `docker exec` into its container, and a takeover can't cut them off. A Docker agent can't do any of that. See the browser's [limits](../browser/#limits).
- [Docker inside](../docker-inside/#known-limits) runs Docker in an agent's container under Sysbox, which shares the host's kernel, and Sysbox has known hangs under heavy container churn.
