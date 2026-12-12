<!-- LANGUAGE-SELECTOR-START -->
🌐 **English** · [العربية](translations/ar/README.md) · [Deutsch](translations/de/README.md) · [Español](translations/es/README.md) · [Français](translations/fr/README.md) · [हिन्दी](translations/hi/README.md) · [Italiano](translations/it/README.md) · [日本語](translations/ja/README.md) · [한국어](translations/ko/README.md) · [Português (Brasil)](translations/pt/README.md) · [Русский](translations/ru/README.md) · [Türkçe](translations/tr/README.md) · [简体中文](translations/zh-CN/README.md)
<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="assets/images/hero.png" alt="EGC - Extended Global Context" width="100%" />
</div>

<div align="center">

# EGC - Give Every AI Agent the Same Brain

**One local engine that gives every AI coding tool on your machine the same memory, the same guardrails and the same context, in every session.**

</div>

---

EGC is a local-first runtime for AI coding tools. Install it once and Cursor, Claude Code, Codex, Copilot, Aider and the rest of the 29 AI coding tools it supports share one encrypted memory of your projects, one filter that keeps noisy output away from the model, and one live bus that lets your open sessions see each other. Most of them also get a safety layer in front of every command; a few, like Auggie, expose no hook surface for it yet, and [the integration tiers](docs/spec/integration-tiers.md) say exactly which. Works natively with Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere, and Vertex AI, plus OpenRouter for Qwen3, Llama 4, and more.

EGC keeps its memory on your machine: it lives in `~/.egc`, encrypted with AES-256-GCM and kept per project and branch, and it is never committed to your project's git repository. It leaves the machine only if you turn on the Team Brain, which syncs sealed project state to a private git remote of your own.

---

## Install

```bash
npm install -g @egchq/egc && egc install
```

That is the whole engine. `egc install` detects the tools you have, registers the two local MCP servers in each of them, writes the memory protocol every agent reads, and sets up the Token Crusher. It asks one question, whether you also want the optional prompt library, and the default is no.

<div align="center">
  <img src="assets/gifs/install.gif" alt="One command installs EGC across 29 AI coding tools" width="800" />
</div>

[Full installation guide](docs/installation.md)

---

## The Engine: How EGC Works

EGC is one brain with four faculties. Each one is on from the first install, in every supported tool, with no command to learn.

<div align="center">
  <img src="assets/gifs/sharedbrain.gif" alt="A decision made in Cursor is already known in Claude Code" width="900" />
</div>

### Memory: What One Agent Learns, Every Agent Knows

Decisions, session context, working memory and learned lessons are captured as you work and are available in any other terminal, IDE or agent you open. You speak naturally, in any language: "save this session", "what did we decide about auth?", "remember this decision". EGC understands the intent and stores or recalls the context. There is no command to memorize.

#### Team Brain: Your Memory on Every Machine

To keep your project state in step across your own machines, point EGC at a private git remote you control. The state is sealed with a team key before it leaves the machine; no EGC server is involved and the memory database no longer travels (a remote used with an earlier version may still hold it in its history, see [what travels](docs/TEAM-BRAIN.md#what-travels-and-what-stays)). A key that opens none of the state files already on the remote pushes nothing, so a wrong key cannot damage the shared state, while a first sync into an empty remote pushes as before; the [Team Brain guide](docs/TEAM-BRAIN.md#rejected-sync-file-not-a-verified-team-envelope-for-its-path) says how to read a sync result.

```bash
egc team init --backend git --remote https://github.com/you/egc-memory.git
egc team invite   # on that machine when another of yours joins; on the new one, on the same network: egc team join. The same six digits on both screens, you confirm on both, no key to copy
egc team init --backend git --remote https://github.com/you/egc-memory.git --key   # on a machine on another network: asks for the key and does not show it (nothing in the process list or the shell history); with --key <team key> on the line, the key shows in both
egc team sync   # by hand; the sessions also sync by themselves on a machine whose init ran with this version (a team.json from before keeps its own switch: egc team autosync on turns it on, egc team autosync off turns it off)
```

A GitHub remote is one place for the vault, not the only one. The guide walks through [five setups](docs/TEAM-BRAIN.md#where-the-central-runs-and-how-the-machines-reach-it-five-setups) for where the vault and the real-time central can live: your own computer (`egc team host` makes the vault there in one step, and `egc mesh serve --install` keeps the central back at every login), a device that stays on such as a Raspberry Pi or a NAS, a server of yours, a private GitHub, GitLab or Gitea repository as the vault with the central at home or on that server, and the machine away from home, whose memory keeps syncing through the vault (on a git host, or on a machine of yours wherever it is reachable) and whose real time needs only a central it can reach: a server of yours, or a port of your router forwarded to the machine at home, behind `wss://` where the path is not trusted (a VPN you already have does the same; none is required). A NATS server you already run takes the place of the central (`egc mesh connect nats://<host>:4222`). Without a central or a NATS server the state still syncs through the git remote, and the machines only miss the real time; with one of them, `egc mesh status` and `egc doctor` show the central (or the NATS server), the bridge and the other machines online.

### Session Mesh: Your Open Sessions See Each Other

Two Cursor tabs, a Claude Code terminal and an Antigravity session share one live bus. They announce what they are working on, claim the files they edit, hand work to each other and pick up events: a session parked in `session_wait` wakes the moment one lands, the tools with a turn hook that can inject context (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi and OpenCode 2) get the notice at their next turn, and Cursor or Copilot read the bus through the session tools. Parallel sessions cooperate instead of colliding. With `egc mesh serve` on one of your machines, or a NATS server you already run, the bus crosses to your other machines too, with no server of ours: what is said is sealed end to end and a box moved, replayed or forged is dropped, while whoever watches the path still sees which machine talks to which, when and how much, so use a `wss://` address (`tls://` for a NATS server) or a VPN across a network you do not trust. The [Team Brain guide](docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps) shows five setups for the central.

### Guardian: A Safety Layer in Front of Every Command

Guardian validates commands before they run, gates risky writes and keeps context from overflowing, in the background, without you invoking anything. Coverage depends on each tool's own hook support; the [Security Assessment](docs/security/SECURITY-ASSESSMENT.md#known-limitations) documents the exception. When a task starts, `orchestrate_task` also returns the code the task is about, found through a local graph of your project; see [Token Optimization](docs/token-optimization.md).

### Token Crusher: Noise Never Reaches the Model

Before shell output reaches the model, the Token Crusher compresses git logs, test spam, install noise and giant JSON by up to 90 percent while keeping every error and warning. Ask "how much did I save?" in any language and the answer comes straight from your local ledger.

---

## Quick Start

There is no step two. Open any of your AI tools and just talk: "hi", "let's continue", "remember this decision", in any language. Sessions connect, memory loads, and every open tab already knows what the others are doing.

A live dashboard with agent activity, tokens and costs starts right after installation. Prefer explicit control? Every command is documented in the [installation guide](docs/installation.md): you will probably never need to type one.

---

## Prompt Library (Optional)

Separate from the engine, and off by default, EGC also ships a library written from real engineering sessions: you get access to 61 agents, 232 skills, and 77 commands, plus 109 rules. Specialists that review your code on their own, best-practice guides for every language and situation, shortcuts that run a whole sequence of tasks, and style rules that keep your code consistent. Add it to every detected tool with `egc install --prompt-library`, or to one tool with `egc install --target <tool> --profile full`. Skip it and the engine works exactly the same.

---

🌐 **English** · [العربية](translations/ar/README.md) · [Deutsch](translations/de/README.md) · [Español](translations/es/README.md) · [Français](translations/fr/README.md) · [हिन्दी](translations/hi/README.md) · [Italiano](translations/it/README.md) · [日本語](translations/ja/README.md) · [한국어](translations/ko/README.md) · [Português (Brasil)](translations/pt/README.md) · [Русский](translations/ru/README.md) · [Türkçe](translations/tr/README.md) · [简体中文](translations/zh-CN/README.md)

---

## Support EGC

EGC is built by one developer, maintained in the open, and free. The engine is Apache-2.0 and stays free: if EGC ever offers something paid, it will be a team layer on top of it, never the memory on your machine.

- **[Website](https://fmarzochi.github.io/EGCSite)**: full docs, feature overview, and live demo
- **[Vision](docs/VISION.md)**: where EGC is going, and what stays free
- **[Join the Discord](https://discord.gg/FmXbgUmdmM)**: ask questions, share feedback
- **[Sponsor on GitHub](https://github.com/sponsors/Fmarzochi)**: any amount
- **[Donate via PayPal](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: no GitHub account needed
- **Star the repository**: helps other developers find it
- **[Contribute](.github/CONTRIBUTING.md)**: agents, skills, commands, bug fixes, docs
- **Share**: if EGC changed how you work, tell someone

### Sponsors

Support from the community keeps this project alive and independent.

#### Tool Partners

AI coding tools that integrate natively with EGC. Partners get logo placement across all READMEs and EGCSite.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### Annual Sponsors · _Be the first annual sponsor._

---

#### Backers

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a>

#### Monthly sponsors · _be the first_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;
<a href="https://www.linkedin.com/in/felipemarzochi"><img src="assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
