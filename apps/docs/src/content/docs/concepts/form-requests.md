---
title: Form requests
description: How an agent asks a person for input, including secrets that never pass through chat.
---

An agent can ask a person for input with a **form request**: a short form instead of a back-and-forth in chat. Your [Chief of Staff](../chief-of-staff/) uses one whenever it needs a secret, such as an API token.

## Who sees it

Any agent can send a form request. It goes to the first person up the agent's [reporting line](../reporting-line/) (for a Chief of Staff, its owner), and only that person sees it and answers it.

The request appears as a card in the agent's chat and as an item in your Inbox, and a push notification if you've turned them on. The notification never includes the form's title, its fields or the name of a secret.

## What a form can ask

A form has up to 8 fields, each one of three types:

- **Text:** a free-text answer.
- **Choice:** pick one of the agent's options.
- **Secret:** a new value, or an existing team secret picked by name.

Text and choice answers go back to the agent. You can also decline the request, with a note. A request expires after 24 hours, and an agent can have up to 10 open at a time, access requests included.

## How secrets are handled

When you fill in a secret field, the value is saved as an ordinary team secret, marked with who provided it. It is granted to the agent under the field's name, and the agent restarts to pick it up. The secret is not in the agent's environment: the agent uses it by running a command with `bwn run`.

Brownie never shows secret values in chats, messages, the Inbox, push notifications or the request history, and never writes them into the conversation. An agent can still read a secret it is granted by running a command with `bwn run`, as it can for any secret. See [Secrets](../../self-hosting/secrets/).

## Requesting access

An agent can also ask for a capability that a person turns on for it. In this release that is the [built-in browser](../../self-hosting/browser/). The agent calls the `request_access` tool with the capability `browser` and a reason of up to 500 characters. The request goes to the same person as a form request, and appears as a card in the agent's chat and as an item in your Inbox.

The card lists what approving gives: the agent's own browser, which you can watch and take over, a profile that stays with the agent, and a restart when the agent is idle.

- **Approve** turns the Browser setting on in the agent's `agent.yaml`. The agent restarts with it on when it is idle, then gets a notice that your approval is in effect. Approve is never focused by default, and it has no keyboard shortcut.
- **Decline** closes the request. You can add a note, and the agent gets it. After a decline or an expiry, the agent can ask again at once.

The tool refuses at once, and stores nothing, when:

- the agent was spawned by another agent. Ask the spawner to request the Browser, then spawn again;
- the Browser is already on in the agent's saved configuration. It may apply at the agent's next restart;
- the agent already has an open request for the Browser;
- the agent's runner can't run the browser: its Docker is rootless, Brownie runs as root, or it is a Host runner. A person has to change the setup;
- no person is up the agent's reporting line;
- the agent was terminated or archived while it was asking.
