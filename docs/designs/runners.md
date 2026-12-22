---
type: Design
title: "Runners: Settings → Runners, the runner field, the move, notices and Team files"
description: "The designer's review of the T-22 runners spec (ed2dc639): layouts and copy for Settings → Runners, Add SSH runner and its checks, the runner field, the move confirm, the notices, Team files and the agent's Files page on the drive. The CPO's rulings (clarifications 11-12) are at the top and win over the body."
tags: [design, runners, settings, files, T-22]
x-of-generated-note: "designer-runners-12jzu, review of spec ed2dc639; CPO rulings recorded 2026-12-19"
---

# Runners design (T-22)

## CPO rulings (clarifications 11-12); these win over the review below

1. Team files empty state: "No team files yet" / "Drop files here to share them with every agent. Agents find this folder at `team` in their drive." / "Upload files". On coarse pointers the body is "Upload files to share them with every agent. Agents find this folder at `team` in their drive." Agent-facing text uses each agent's real path.
2. Team files delete: at once, with "Deleted report.pdf · Undo". Version restore stays out.
3. D4 risk copy, the badge "Host · full access" and the Docker inside lines: approved as listed.
4. C6 fuse.conf note on SSH: approved. Both versions show the copyable fix line.
5. E2 move confirm: approved as proposed, with the unreachable line, and no confirm when moving off This machine (Host). "This machine (Docker)" is capitalised everywhere, running text included: it's a name.
6. F1-F3 notices: approved. One Inbox item per ChatGPT account, updated in place; X is the account as Settings shows it.
7. H1/H3 Files page lines: approved.
8. B6 host-key change: the inline acknowledgement is approved with its copy.
9. Deleting a runner: approved, refused while anything names it, with each listed.
10. C4 check rows: approved as a whole. The FUSE fix becomes "Install fuse3 and load the module: `sudo apt install fuse3 && sudo modprobe fuse`."
11. Chief of Staff's runner: it starts on the team's default runner (Host only with the owner's acknowledgement). Afterwards the owner may move it only to sandboxed runners.

Blockers A1-A7 are settled in the spec (§6.2, §6.3, §6.6, §10.3).

---


Reviewer: designer-runners-12jzu. Scope: §14 UI contract, §7.7 Team files, §13 SSH add flow, §6.3–6.6, §9.3–9.4 warnings, §7.4 fuse note, §10.3 notice. Checked against DESIGN.md and the existing screens.

Tags: **[BLOCKER]** a state or flow the spec leaves undefined or gets wrong, which the plan has to settle. **[DESIGN.md]** conflicts with DESIGN.md; the spec has to list it as an explicit amendment. **[COPY→CPO]** a copy change that needs a CPO ruling. **[REC]** a design recommendation inside my remit.

## A. Blockers (flow or state problems)

A1 **[BLOCKER] Changing the default runner silently moves agents.** §6.3 says an unset `runner` means the team default, and §6.6 says any runner change is a move, which deletes the agent's home. So changing Settings → Runners → Default would move every agent whose runner is unset and delete all their homes, with no confirm. Recommendation: New agent (and create from a profile or kit) writes the resolved runner into the agent's config, so the default only affects new agents. The Default field's note then reads "Used for new agents. Existing agents stay where they are." The alternative is a move confirm that lists the N agents, which is worse. TL and CPO to decide.

A2 **[BLOCKER] Moving off a Host runner on this machine must not delete anything.** On this machine, a Host workload's home is the host user's own home (§5.4), but `isolation.remove` "deletes the home", and the confirm copy says files in its home are deleted. The spec needs to say:
- this-machine Host: `remove` deletes nothing (only the journal and mount entries), and the move needs no lost-files confirm;
- SSH Host: `remove` deletes `~/.brownie/homes/<ref>` and keeps the confirm.
The confirm has to come from the old runner's isolation (for example a `capabilities.homeDeletedOnMove`), not from a kind check.

A3 **[BLOCKER] Moving away from an unreachable runner.** §6.6 steps 1 and 3 need the old runner reachable. The spec doesn't say whether the move is refused, waits for the runner, or proceeds and leaves the home behind as an orphan that a later reconcile removes. This is exactly when people will want to move. Recommendation: allow it. The old home is removed when the runner comes back (§6.5 reconcile already removes leftovers of agents no longer on it). The confirm then says so (see C3).

A4 **[BLOCKER] Unavailable this-machine runners: shown or hidden?** §6.2 says they are "shown and usable only when available". §14 says the "Local runtime" line from Settings → Team moves to the Runners page. If This machine (Host) is hidden, the person can't find out how to turn it on. Recommendation: always list both this-machine rows. An unavailable one reads "Unavailable" with its reason and the fix (`BROWNIE_ALLOW_HOST_RUNNERS=true`, or "No Docker Engine on this machine"). The runner field leaves it out of its options unless the agent already names it.

A5 **[BLOCKER] Delete is "refused while agents name it". What about profiles and kits that name it?** Deleting would leave them with "Runner `x` doesn't exist", and every agent created from them would fail. Recommendation: refuse while agents, profiles or kits name it, and list each as a link.

A6 **[BLOCKER] Chief of Staff and spawned agents.** Today, a CoS owner can move a Local CoS to Docker only (DESIGN "Agent views"). The spec doesn't say what the CoS's runner field does. Recommendation: the owner may change it among sandboxed runners only. A spawned agent's field is a read-only line "Runner · gpu-box" with the note "Runs on its spawner's runner." (§6.3).

A7 **[BLOCKER] One expired ChatGPT sign-in means one Inbox item per account, not per agent.** Several agents share an account (§10.3), so a lost race would flood the Inbox with one item per agent. Recommendation: one item per account, updated in place, with the count of agents affected. The per-agent notice stays per agent. The push follows the existing rule: requester plus "ChatGPT sign-in expired", never the account name.

## B. Settings → Runners

B1 **[DESIGN.md] The sub-nav** becomes Credentials, Secrets, Runners, Users, Team (Projects removed). Amend DESIGN wherever Projects appears: "a credential, a project, a secret" in Forms and Overlays, the action-row object list, the Configure prerequisite list, and the path-field help if only Projects used it. Check first whether the Library folder source still uses `path-field`; it probably does, so the field stays.

B2 **[REC] Layout.** The page has three parts:
1. Default runner, a Select with the A1 note. It saves on change, with an inline "Saved" outcome, like the Notifications switch: one field doesn't need a save bar.
2. The list.
3. A ghost "Add SSH runner" in the list's label row (DESIGN Multi-pick: list actions sit in the label row).

Each list row is a link to the runner page, at least 40px on touch:
- line 1: the name (Geist, not mono: it's a human-chosen label in lists; mono only in config and raw contexts), then the status;
- line 2 (muted): "SSH · Docker · `ubuntu@gpu-box.lan`" (the address in mono, since it's literal), or "This machine · Host";
- right column: "3 agents" in tabular figures. Below 40rem it moves under line 2.

The this-machine rows come first, then SSH rows A–Z. No reordering while the list is live.

B3 **[REC] Status is never colour alone.** "Ready" uses a success dot plus the word. "Unreachable" uses the crimson alert glyph plus the word. "Unavailable" is muted text with no colour. "Not connected" (added but never connected) is muted with a dashed ring, like "Not fetched" on skills: it's not a failure. Warnings add a unit after the status, "· 2 warnings", with the warning triangle. Nothing is orange. Checking is a spinner next to "Checking…".

B4 **[REC] The runner page** is a page, not a peek: it's deep-linked from "<runner> is unreachable", and it's long. Route `/settings/runners/<name>`, inside the Settings sub-nav, with a "← Runners" lead row like the skill page. Sections in this order:
1. Status: the status line, "Last checked 14:32" (an absolute time), and an outline "Check again".
2. Checks.
3. Connection: Host, Port and User as read-only lines; "Isolation · Docker" with the note "Fixed at creation." (the harness row pattern); the public key; the host key.
4. Server address.
5. Agents: links, five shown and "Show N more".
6. Delete.

This-machine runners show only Status, Checks and Agents, and have no Delete (absent, not disabled).

B5 **[REC] Delete.** It's held (`aria-disabled`, focusable) and described by "3 agents and 1 profile use gpu-box. Move them first." with the links. When nothing names it, it opens a confirm dialog (irreversible: the key is destroyed):
- title "Delete gpu-box?";
- body "Its SSH key is deleted. Remove the key from `~/.ssh/authorized_keys` on gpu-box.";
- button "Delete gpu-box".

**[COPY→CPO]**

B6 **[DESIGN.md] A host key change needs a confirm, but DESIGN allows centred dialogs only for destructive, irreversible actions.** Re-pinning a host key is a security acknowledgement, not a destruction, so it fits DESIGN's **Risk acknowledgements** pattern: inline, behind a 1px left rule. Recommended block, at the top of the runner page:
- crimson alert "The host key changed.";
- the old and new SHA256 fingerprints (mono, wrap anywhere, selectable);
- the paragraph "If you didn't reinstall gpu-box or change its SSH host keys, someone may be intercepting the connection.";
- one checkbox "I checked the new fingerprint on gpu-box.";
- the button "Trust the new host key".

Either the spec changes "with a confirm" to this pattern, or DESIGN gets an amendment. **[COPY→CPO]** for the words.

## C. Add SSH runner (§13)

C1 **[REC] Two surfaces, not one long sheet.** The person has to leave and go to a terminal on the other machine, and a sheet closes when you leave its page. So:

**Step 1 is the right sheet "Add SSH runner"** (a bottom drawer below md). Fields in this order:
1. Host.
2. User.
3. Name, derived from the host and shown as a line, "Name · gpu-box · Change" (DESIGN Forms: derived identifier). Its note says "Can't be changed later.", because §6.1 makes it immutable.
4. Isolation: a segmented Docker | Host control. Host is held while the opt-in is off: "Host runners are turned off on this server." with the env var. Choosing Host opens the risk block (see D4).
5. More options, which holds Port (22) and Server address (see C5). Its summary line reads "Port 22 · Server address: tunnel over SSH".

The primary is "Add gpu-box". It creates the row and the key, closes the sheet and opens the runner page with focus on the Setup heading. The row in the list reads "Not connected".

**Step 2 is a Setup section** at the top of the runner page, shown until the first connect succeeds:
- "1. Add this key to `~/.ssh/authorized_keys` on gpu-box." (CPO copy from §13.1) over the public key in an untrusted-code block (mono, pre-wrap, wrap anywhere), with a ghost "Copy public key" (the 1.5s check feedback);
- "2. Connect": the primary "Connect".

The private key is never shown.

C2 **[REC] The host-key pin.** Connect fetches the key and expands the section in place (no dialog):
- "gpu-box's host key: SHA256:…" in mono;
- the help line "To check it, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on gpu-box." with a copy button;
- the primary "Trust and connect" and a ghost "Cancel".

While it runs: "Connecting…" with a spinner and the elapsed time after 10s (DESIGN Long operations). Failures are a crimson line under the button, in plain words:
- "gpu-box refused the key. Check it's in `authorized_keys` for ubuntu.";
- "Can't reach gpu-box:22.";
- "Timed out after 15 s."

**[COPY→CPO]**

C3 **[REC] The checks** run right after the pin, and the Setup section gives way to Checks. Rows:
- the order is fixed, the spec's order, and never re-sorted by status, so rows don't move as results land;
- each row is at least 32px: the status icon and word ("Passed", "Warning", "Failed", "Checking…" with a spinner), then the check's name;
- a warning or failed row has its fix below it at 13px, with any command in a code block with a copy button;
- a passed row has no second line.

Above the rows, one summary line, "2 failed · 1 warning · Checked 14:32", announced once in a polite region when the run ends, never per row. "Check again" keeps every row in place and swaps each to "Checking…" with no layout shift. A check can keep running on the server after the person navigates away.

C4 **Check rows: draft copy for §17 ("the check rows' copy, designer").** All of it is **[COPY→CPO]**. Name is the row label; fix is shown when the row is a warning or failed.

Docker isolation:

| Row | Failed or warning text and fix |
|---|---|
| Connection | "Can't connect to gpu-box." Fix: the connect error (C2). |
| Docker | "ubuntu can't use Docker." Fix: "Add ubuntu to the docker group: `sudo usermod -aG docker ubuntu`, then reconnect." |
| SSH forwarding | "gpu-box doesn't allow socket forwarding." Fix: "Set `AllowStreamLocalForwarding yes` in /etc/ssh/sshd_config and reload sshd. Brownie needs it for the drive, even with a typed server address." (CPO clarification 54) |
| FUSE | "gpu-box has no /dev/fuse." Fix: "Load the fuse module: `sudo modprobe fuse`." |
| Sysbox (warning) | "No Sysbox: agents here can't use Docker inside." Fix: a "How to install Sysbox" link (as today). |
| Server address | "This runner can't reach Brownie." / "This runner reaches a different Brownie server." (§9.3 copy). Fix: "Check the server address below." |
| LAN (warning) | "LAN not blocked" (brief copy). Fix: "Agents here can reach your local network and this machine. Add the firewall rules in Self-hosting → Hardening." with a docs link. |
| Plain http (warning) | "The server address uses http." Fix: "Traffic between agents and Brownie isn't encrypted on the network. Use https, or the tunnel." |

Host isolation:

| Row | Failed or warning text and fix |
|---|---|
| Connection | As above. |
| FUSE mounts | The CPO-approved line (see C6). |
| mindmount | "mindmount 0.0.1-rc.1 isn't installed." with the install line. |
| bwn | "bwn isn't at this server's version (1.2.3)." with the install line (§12.4). |
| Claude Code / Codex | One row per harness: "Codex isn't installed for ubuntu." with "Agents here can't use Codex." It's a warning if the other harness is there, and failed if neither is. |
| glibc | "gpu-box has glibc 2.31; it needs 2.35 or later." |
| Server address | As above. |

C5 **[REC] Server address.** A segmented control, "Tunnel over SSH" (the default) | "Address". Address opens a field behind the left rule. Its help: "A host and port, or a URL, that agents on gpu-box can reach." The plain-http warning sits in the field's note in warning tone (an icon and words), and it shows once the field is left (DESIGN Validation), never while typing. It also stays as a check row. It never blocks Save.

C6 **[COPY→CPO] The fuse.conf note** says "this machine". On an SSH Host runner the check is about the remote, so "this machine" reads as the Brownie server. Proposed: on SSH, "To mount the drive, gpu-box needs `user_allow_other` in /etc/fuse.conf (one root step)."; on this machine, keep the approved copy. In both cases add the copyable fix `echo user_allow_other | sudo tee -a /etc/fuse.conf`.

C7 **[REC] Mobile.** The sheet becomes a bottom drawer, with full-width buttons, the action first. Keys and fingerprints wrap anywhere and never truncate; the copy button sits on its own row under the block below 40rem. Check rows stack the fix under the name. Every copy button is a 40px hit.

## D. The runner field (New agent, Configure, profiles and kits)

D1 **[DESIGN.md] The field replaces "Runtime" everywhere DESIGN names it.** Amend:
- Forms: "the runtime with its settings" → "the runner with its settings";
- Forms: "Runtime · Docker" → "Runner · gpu-box";
- Agent views: the CoS lines "Runtime · Docker" and ", and move it to Docker";
- Agent details: the Runtime section, the Docker inside row's "On · not used (Local)", and the Tools folder row (removed with the tools folder);
- Risk acknowledgements: the "Local · full access" badge, and "First use: running Codex on the local runtime";
- Choice cards: "Docker's Image, Local's risk paragraph".

D2 **[REC] Control.** Runners can be many, so use a Select, not segmented or choice cards. Each item reads:
- line 1: the name, then "· Unreachable" with the alert glyph when it isn't ready;
- line 2 (muted): "This machine · Docker" or "SSH · Host · gpu-box.lan".

Host runners add the "Host · full access" badge in the item. The item's accessible name includes the status. With exactly one usable runner, it collapses to the read-only line "Runner · This machine (Docker)" (DESIGN: a choice with one value is never a control). An unreachable runner is still choosable, with a warning-tone note "gpu-box is unreachable. @dev won't start until it's back." An agent that names an unavailable runner shows it in the trigger, "This machine (Host) · Unavailable", but not in the list.

D3 **[REC] Settings under the choice**, behind the 1px left rule, as today: Image when `capabilities.image`, the risk block when not `sandboxed`. Docker inside and Browser read capabilities from the chosen runner.

D4 **[COPY→CPO] The risk copy names "this machine" and "Local".** For an SSH Host runner, the paragraph and checkbox should name the runner and its user:
- paragraph: "Codex will run on gpu-box as ubuntu, with full access …";
- checkbox: "I understand this agent can read and change anything on gpu-box that ubuntu can.";
- the badge "Local · full access" → "Host · full access";
- `localDisabled`: "Host runners are turned off on this server: set `BROWNIE_ALLOW_HOST_RUNNERS`";
- Docker inside: "Ignored while Local." → "Ignored on Host runners."; "Local agents use this machine's Docker." → "Agents on Host runners use the machine's own Docker."; "Needs Sysbox on the host." → "Needs Sysbox on gpu-box."

D5 **[REC] Profiles and kits** add an unset option first: "Team default (This machine (Docker))" (the same UNSET pattern as Model). Its note: "Spawned agents always run on their spawner's runner." The create note "Only people can change this later, in Configure." stays.

D6 **[REC] Zero runners** (§6.3 "Add a runner first"). Following DESIGN's one-prerequisite rule, the field's slot shows "No runner is available." and the sheet's primary becomes a link button, "Add a runner", to Settings → Runners. The sheet closes and keeps its draft. A runner is a large prerequisite: it needs a terminal elsewhere, so it isn't created inline.

## E. The move confirm

E1 **[REC] When it fires.** Choosing in the Configure row never confirms. Save does, through the save bar, because the move is saved with the rest. Order:
1. If the target is a Host runner, the inline risk checkbox is validated first (existing pattern).
2. Then the confirm dialog (a bottom drawer on phones, via ConfirmDialog).

While the page is dirty with a runner change, the save bar's consequence reads "Moves @dev to gpu-box when idle.".

E2 **[COPY→CPO] Wording.** "<runner>" in the brief's copy is the OLD runner; the plan should say so. Proposal:
- title "Move @dev to gpu-box?";
- body "Files in its home on This machine (Docker) are deleted. Push code first." (the brief's copy);
- a muted detail: "Its drive folder, settings and sessions move with it.";
- button "Move @dev" (it may wrap; never "OK").

Also:
- Host on this machine as the old runner: no confirm (A2);
- unreachable old runner: the body adds "This Machine (Docker) is unreachable; its home is deleted when it's back." (A3);
- Copy question: "This machine (Docker)" mid-sentence reads oddly. Should it be lower-case "this machine (Docker)" in running text?

E3 **[REC] After save.** Agent details' Runner row keeps the current runner with the muted hint "gpu-box · moves after this turn", the same pattern as Docker inside's "Off · on after this turn". The action row in chat: "Moved @dev to gpu-box".

## F. Notices

F1 **[COPY→CPO] "Runner unreachable".** Propose naming it: "gpu-box is unreachable". (Ruled: "<runner> is unreachable", and every undelivered row reads "Not delivered yet: gpu-box is unreachable"; CPO clarifications 6 and 48.) Placement, with no new component:
- the errored live line in the agent header, with the link "Open runner" to the runner page;
- Agent details' Runner row: "gpu-box · Unreachable" with the alert glyph, linking to the runner page;
- the timeline error row, with the fix link;
- a failed wake from a Chat send: the outcome line "Not started: gpu-box is unreachable · Open runner".

When the runner comes back, the agent stays errored until the next wake (§6.4), so the line should then read "gpu-box is back · Wake @dev"? That's a product question for the CPO; without it, people see a stale error.

F2 **[REC] Unavailable runner** (this machine): the same places, with the reason: "Host runners are turned off on this server." / "This machine has no Docker Engine." **[COPY→CPO]**

F3 **[COPY→CPO] ChatGPT expired.** The Inbox row is "ChatGPT sign-in for X expired" over "3 agents can't run Codex until you sign in again.", and its action "Sign in again" deep-links to Settings → Credentials (`?credential=`), with the arrival tint. The agent notice is a quiet notice row (DESIGN "Notice rows": warning icon plus words) with the same link. Push: "ChatGPT sign-in expired", with no account name.

## G. Team files (/files)

G1 **[DESIGN.md] The file browser gains a third root and three new actions.** Today DESIGN says "one browser, two roots" (a workspace and a skill), and the browser has no upload, new folder or delete. DESIGN needs anatomy for each. Proposal:
- **Upload:** an outline "Upload" in the page header, beside Refresh. Dropping files anywhere on the listing pane shows its edge in ink, with no animation (DESIGN Attachments). Each file gets a pending row at the top of the current folder's listing, with the file-chip anatomy and a 2px determinate bar. A failure keeps the row with a crimson reason. Over the 72 MiB limit (§7.1): "Too large. The limit is 72 MB." A name clash asks inline on the row: "report.pdf exists · Replace · Keep both". Nothing is overwritten silently.
- **New folder:** a ghost in the header. It inserts an inline name row in the listing: Enter creates it, Esc cancels. Names the drive refuses (`.cache`, `__pycache__`, `*.swp`, §3) get "The drive doesn't allow this name." in the row's note slot.
- **Delete:** in the row's ⋯ menu and the file strip. See G2.
- **Edit and Download:** as the workspace root does today.

G2 **[COPY→CPO / TL] Delete: undo over confirm.** DESIGN says to prefer undo: "do it immediately and offer an inline undo". /team has drive history on (CPO clarification 4). Restoring versions is out of scope (clarification 7), but un-deleting the last version is narrower. If the drive API can restore a just-deleted path, delete immediately with a toast "Deleted report.pdf · Undo". If not, confirm:
- title "Delete report.pdf?";
- body "Every agent loses access to it.";
- button "Delete report.pdf";
- for a folder, "Delete specs and its 14 items?".

TL: can mindmount rc.1 restore a deleted path from history?

G3 **[COPY→CPO] The empty-state copy** has two problems:
- `~/brownie/team` is wrong for agents on Host runners, whose drive is at `~/.brownie/drive/<ref>` (§7.3), so their team folder is `~/.brownie/drive/<ref>/team`. Option: "Agents find this folder at `$BROWNIE_DRIVE/team`." The approved copy is fine if Host agents are accepted as an exception.
- "Drop files here" is wrong on touch screens. On coarse pointers use "Upload files to share them with every agent."

It's also a **[DESIGN.md]** amendment: DESIGN's empty states are "one plain line in muted text". This one is a heading (Archivo 16/600), a muted line and an outline "Upload files", centred in the listing pane, not the page. Record it as the file browser's empty-root state.

G4 **[DESIGN.md] Navigation.**
- Nav order becomes Inbox, Tasks, Team files, Profiles, …, which amends the DESIGN nav order.
- The label "Team files" is a nav noun, so it's fine.
- Icon: lucide `Folder`. Avoid `FolderOpen`/`Files`, which the agent Files menu item uses; check.
- Shortcut: `g f` is free; add it to the shortcuts sheet and DESIGN's shortcut list.
- The palette's Go to group gets "Team files".
- DESIGN's "File browser is not a nav item" stays true for the agent root; say Team files is the exception.

G5 **[REC] Live changes.** Agents write to /team all the time, and the page doesn't update live (DESIGN: absolute times). Keep Refresh. The editor's existing stale-file block handles an agent's write under an open draft.

## H. The agent's Files page, now the drive folder

H1 **[REC] Generated files are read-only in the browser.** These are `settings.json`, the instruction file, `mcp.json`, `config.toml` and `rules/`. The server rewrites them (§7.6), so an edit there is lost. Open them read-only, with the note "Brownie writes this file. Change it in Configure." and a link. **[COPY→CPO]**

H2 **[REC] The ChatGPT `auth.json` link must never open.** It's in `.codex-home*/`; reuse `CredentialProtected`. This matters for security: a manager has read on the folder, and the link target's ACL is the only guard.

H3 **[REC] Say once that the home isn't here.** A muted tree footer: "Its home (`/home/agent`), where it clones and builds, isn't shown here." People will look for the clones. **[COPY→CPO]**

## I. Removed (§14): no issues

- Settings → Projects;
- the projects sections;
- the tools row (also DESIGN's ToolsRow paragraph, see D1);
- the "Local runtime" line in Settings → Team, which moves to the Runners page as the This machine (Host) row (A4).

## J. Accessibility

- Status in rows, the select and checks is always icon plus word. Glyphs are `role="img"` with names.
- Check runs: one polite announcement at the end, never one per row.
- Copy buttons are named "Copy public key", "Copy fingerprint command" and so on. Fingerprints and keys are selectable text, not just copy targets.
- Held controls (Host while the opt-in is off, Delete while used) are `aria-disabled`, focusable, and `aria-describedby` points at the reason.
- The runner page's Setup step focus: after Add, focus goes to the Setup heading. After Trust and connect, focus goes to the Checks heading. After Check again, focus stays on the button.
- Upload's drop zone is never the only way: the Upload button is always present.
- Pending upload rows announce completion politely.

## K. Motion

Nothing new. Status changes are colour only, 150ms. Spinners sit beside a label. The sheet→page handoff after Add is instant navigation. Setup→Checks is an in-place swap with no animation. Upload progress has no transition. Copy feedback is the existing 1.5s check. Every rule here comes from DESIGN Motion; nothing new needs authoring.

## L. Questions for the TL

1. Does the agent payload carry the runner's name, label, status and capabilities, so the web never kind-checks?
2. Does the runner list come with warnings counted per runner?
3. Does the drive API offer an undelete (G2)?
4. Who removes an orphaned home on reconnect (A3)?

## Files viewed

- docs/superpowers/specs/2026-12-19-runners-design.md (ed2dc639, all)
- DESIGN.md (all)
- /tmp/cto-runners/brief.md
- apps/web/src/routes/_app/ (listing), routes/_app/settings.tsx
- apps/web/src/features/agents/local-risk.tsx, restart-confirm.tsx, create-agent-form.tsx (Runtime, constants)
- apps/web/src/features/config/run-settings-section.tsx (RuntimeRow), runtime-risk.tsx, messages.ts (RUNTIME_COPY)
- apps/web/src/features/settings/team-section.tsx (the local runtime line)
- apps/web/src/features/session/agent-details.tsx (Runtime section, grep)
- apps/web/src/features/files/file-browser.tsx, page-states.tsx, disk-note.tsx, messages.ts, file-tree.tsx (grep)
- apps/web/src/components/confirm-dialog.tsx, read-only-line.tsx, app-sidebar.tsx (nav)
- apps/web/src/features/shortcuts/global-shortcuts.tsx, shortcuts-sheet.tsx
