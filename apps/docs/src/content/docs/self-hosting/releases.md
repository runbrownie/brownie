---
title: Releases and upgrades
---

Brownie has one version number, `0.0.N`, shared by the server, the web app, the CLI and the two images (`base` and `browser`). It lives only in the root `package.json`.

## What a release is

A release is a git tag `v0.0.N` on `main`, with a GitHub Release whose notes list the merged pull requests. Each release publishes `ghcr.io/runbrownie/brownie/base:0.0.N` and `ghcr.io/runbrownie/brownie/browser:0.0.N`. An image whose inputs didn't change since the previous release is the previous release's image under the new tag, not a rebuild. Base's inputs are `images/base/`, the CLI and its dependencies; browser's are `images/browser/`.

Between releases, `main` publishes `:main` for each image, rebuilt whenever its inputs change and once a week. There is no `:latest` tag.

## Deploying a release

Run Brownie from a release tag, not from `main`:

```
git fetch --tags
git checkout v0.0.N
pnpm install && pnpm build
```

Then restart the server. A build made at a release tag uses `base:0.0.N` and `browser:0.0.N` by default; any other build (a branch, `main`, or `pnpm dev`) uses `:main`, and at startup pulls the newest `:main` images in the background. Set `BROWNIE_IMAGE_TAG=main` to track `:main` on a release build. `BROWNIE_DEFAULT_IMAGE` and `BROWNIE_BROWSER_IMAGE` still override either image (see [Configuration](../configuration/)).

To roll back, deploy the previous tag the same way.

## What happens to agents

After the server restarts on a new version, each Docker agent on Brownie's default image gets the new image on its next start: its container is recreated, and the agent is told "Your image was updated to v0.0.N; your workspace and tools are kept." A hibernated agent moves over when it next wakes. The first start after an upgrade pulls the new image, so the agent shows as queued ("Pulling the image…") for a moment.

An agent's home, with its tools, and its files on the drive are kept. Agents that set their own `image:` are never changed by an upgrade.

## Custom images

Build custom images `FROM ghcr.io/runbrownie/brownie/base:0.0.N`, matching the Brownie version you run, and rebuild them after each upgrade: Brownie never rebuilds or updates a custom image. Install system-wide in your Dockerfile; the [base image README](https://github.com/runbrownie/brownie/blob/main/images/base/README.md#extending) shows how.

## Making a release

Maintainers run the **Release** workflow from the Actions tab, on `main`. It bumps the version, commits "release v0.0.N" as `github-actions[bot]`, tags and pushes it, builds or retags both images, and creates the GitHub Release last, once both images are published. Its `force_rebuild` input rebuilds both images even if nothing changed (for OS security updates). If a run fails part-way, resume it with **Re-run failed jobs**.

### Before you release: the Safari pass (required)

Playwright's WebKit hangs whenever a service worker is registered, so the WebKit end-to-end run blocks service workers (see PR #446), and no automated run covers service workers in a Safari engine. Before each release, check these by hand in real Safari, on macOS and on iOS (with the app installed to the Home Screen). Tick each box on both.

- [ ] **Add a workspace by link.** Open a server's "Add to the app" link in the Brownie app. You should see the server's tile appear and open to its own UI, with no sign-in prompt.
- [ ] **Turn on notifications.** In the app's menu choose "Turn on notifications" and accept Safari's prompt. You should see the switch show on, with no error.
- [ ] **A push and its click.** Make an agent send a message while the app is in the background. You should get a notification naming the workspace, and clicking it should open that workspace at the right place.
- [ ] **Mute.** Mute that workspace from its tile menu, then trigger another push. You should get no notification, and unmuting brings them back.
- [ ] **The offline launch.** Turn the network off and open the app from the Home Screen (iOS) or a fresh tab (macOS). You should see the app and your workspace tiles, with the offline state shown instead of a blank page.
