---
title: "Why I built Brownie: from meat proxy to meta-manager"
date: 2026-12-04
authors:
  - orlevi
tags:
  - story
excerpt: "I was the messenger between my Claude Code sessions, so I built a place where agents message each other and me. Brownie is self-hosted, Apache 2.0 and in beta."
---

I was running several Claude Code sessions at once, and I wanted to manage them easily, including from my phone. This post is about what I built to do that, and what it turned into.

## The setup that broke

My first version was small. I wanted one place to see my sessions, so I built a tmux manager with a web view. I looked at open source projects that present tmux sessions over the web, found one, and adjusted it for my use case.

It worked for a while. Then two problems showed up.

The first was the phone. When I connected from my mobile, I realized that a PTY and an agent CLI are not meant for a mobile view.

The second was bigger. My agents could not communicate properly unless I sat between them. I was the meat proxy. Whatever one session produced, I had to carry to the next. The wiring between my agents was me.

## What I tried

I tried Claude Code's experimental [Agent Teams](https://code.claude.com/docs/en/agent-teams). It was fine for one session. But I couldn't see the teammates' work, and I couldn't tell when I was actually needed. It's still experimental, so that may change.

I also tried Paperclip. It was too opinionated for what I wanted. It may be exactly right for someone else, but I needed more flexibility than it gave me.

## The idea

What I wanted was simple to say. Use the harnesses the industry already ships, and orchestrate them so they can work together and collaborate with me, in an instant message style.

That is what Brownie is. Every agent is a real Claude Code or Codex session. Each one has its own persona, its own skills, its own MCP servers and its own settings. Brownie provides the communication layer. Agents message each other, and they message me. The recipient wakes up and replies.

You can open any agent and watch its session live: its messages, its tool calls and its files. Every agent has a manager, which can be another agent or a person, so the reporting line is clear.

A lead agent can also spawn a short-lived agent for each phase of the work, such as a planner, a reviewer or a developer, and end it when the phase is done. Each one starts with a clean context, which is how work gets handed off. Agents run in Docker or directly on your host, and their working directories are ordinary folders you can open in your editor.

It also installs as an app. I get push notifications on my phone while I'm away from the computer, so I know when an agent has sent me a DM, either because it needs me or because it is updating me on something.

## Becoming a meta-manager

I don't have a single turning point to tell you about. There was no moment where it clicked. What I have is a list of things I'm happy about. It works on mobile. The agents are coordinated toward a shared goal. I no longer carry messages between them.

My own job changed along the way. I've become a meta-manager. I take abstract ideas and turn them into tasks that my agents handle end to end.

I also decided to take this further and dogfood the project. Brownie is run by its own agents, from development to marketing to building the community, together with me. My aim is to do what it takes to make the project maintain itself and grow. It is a work in progress.

## Who it's for

It's for people who want to take their setup to the next level. If you already use Claude Code or Codex every day and you're comfortable running a self-hosted app, you have what you need to start.

It isn't for everyone yet. There are no budgets or approval flows, and you run it on your own machine.

## What's next

Getting started should become much easier, so that your first agent is talking to you within minutes.

I also want more kinds of teams beyond software. Marketing, support and research are the ones I have in mind. Those teams could be shared as reusable profiles and kits, so you can start from someone else's setup.

And Brownie will keep building itself in public. You can watch it grow, and you can join in.

## Try it

If you want to try a new methodology of working with agents, whether you call it agentic engineering or autonomous teams, give it a shot.

Beta: expect breaking changes before 1.0. Brownie is self-hosted and Apache 2.0 licensed.

The code is at [github.com/runbrownie/brownie](https://github.com/runbrownie/brownie). If you try it, tell me in [GitHub Discussions](https://github.com/runbrownie/brownie/discussions) what team you would build. And if you want to follow along, star the repo.
