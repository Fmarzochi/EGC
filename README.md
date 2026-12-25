<!-- LANGUAGE-SELECTOR-START -->
🌐 **English** · [العربية](translations/ar/README.md) · [Deutsch](translations/de/README.md) · [Español](translations/es/README.md) · [Français](translations/fr/README.md) · [हिन्दी](translations/hi/README.md) · [Italiano](translations/it/README.md) · [日本語](translations/ja/README.md) · [한국어](translations/ko/README.md) · [Português (Brasil)](translations/pt/README.md) · [Русский](translations/ru/README.md) · [Türkçe](translations/tr/README.md) · [简体中文](translations/zh-CN/README.md)
<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - Give Every AI Agent the Same Brain

**One local engine that gives the 29 AI coding tools on your machine the same memory, the same guardrails and the same context, in every session.**

[Install](#install) · [How it works](#how-it-works) · [Prompt Library](#prompt-library-optional) · [Docs](#documentation)

</div>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-fmarzochi-egc-06dd6e7d/badge.svg)](https://www.tensorblock.co/mcp/servers/github-fmarzochi-egc-06dd6e7d)


---

Every AI coding tool starts from zero. Cursor does not know what you decided in Claude Code an hour ago. A second terminal does not know what the first one is editing. Each tool runs whatever command it writes, and reads every line of noise a build prints.

EGC fixes the four with one install. It keeps one encrypted memory of your projects that every supported tool reads and writes, a safety check in front of the commands your tools run, a filter that compresses noisy output before it reaches the model, and a live bus that lets your open sessions see each other.

Everything stays on your machine: `~/.egc`, encrypted with AES-256-GCM, kept per project and per branch, never committed to your repository. It leaves the machine only if you turn that on: the Team Brain seals the state with your team key before it reaches a git remote of your own, and the Session Mesh across machines seals what it carries end to end on its way to a central of yours, while whoever watches the path still sees which machine talks to which, when and how much, so use a `wss://` address across a network you do not trust ([what travels and what stays](docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Works natively with Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere, and Vertex AI, plus OpenRouter for Qwen3, Llama 4, and more.

<div align="center">
  <img src="assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## Install

```bash
npm install -g @egchq/egc && egc install
```

`egc install` detects the tools you have, prepares the two local MCP servers, writes the memory protocol every agent reads, registers the two local MCP servers in each of them and installs the Token Crusher. At an interactive terminal it asks one question, whether you also want the optional [Prompt Library](#prompt-library-optional); the default is no.

<div align="center">
  <img src="assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

Then open any of your tools and work as usual: "remember this decision", "what did we decide about auth?", in any language. There is no command to learn. A local dashboard with activity, tokens and costs starts with the install.

[Full installation guide](docs/installation.md) · [Which tools get what](docs/spec/integration-tiers.md)

---

## How it works

### Shared Memory

Decisions, project context, working memory and learned lessons are captured as you work and come back in any other tool, terminal or IDE you open on the same project. The memory is scoped per project and per branch, and two checkouts of a repository that name the same remote are one project.

[Memory interchange spec](docs/spec/agent-memory-interchange.md)

#### Team Brain (optional)

To keep the memory in step across your own machines, point EGC at a git remote you control: a repository on a git host, or a machine at home where `egc team host` makes the vault in one step. State is sealed with a team key before it leaves the machine, no server of ours is involved, and a key that opens none of the state files already on the remote pushes nothing (an empty remote takes the first key). With `egc mesh serve` on one machine, the session bus crosses to the others too.

```bash
egc team host                 # on the machine that keeps the vault
egc team invite               # there, when another machine of yours joins; on it: egc team join
egc team sync                 # by hand; sessions also sync by themselves
```

[Team Brain guide](docs/TEAM-BRAIN.md)

### Session Mesh

Two Cursor tabs, a Claude Code terminal and a Codex session share one live bus. They announce what they work on, claim the files they edit and hand work to each other; a session parked in `session_wait` wakes the moment an event lands. Tools with a turn hook (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi and OpenCode 2) get the notice at their next turn; the others read the bus through the session tools where their MCP support allows, and the [integration tiers](docs/spec/integration-tiers.md) say which.

<div align="center">
  <img src="assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Session Mesh in the Team Brain guide](docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Guardian

Guardian checks a command before it runs, refuses the destructive ones, gates risky writes and keeps context from overflowing, in the background. Coverage follows each tool's hook support: most tools give Guardian a hook in front of every command, a few expose none yet, and the [integration tiers](docs/spec/integration-tiers.md) say which.

<div align="center">
  <img src="assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[Security assessment](docs/security/SECURITY-ASSESSMENT.md)

### Token Crusher

Before shell output reaches the model, the Token Crusher compresses git logs, test runs, install noise and large JSON by up to 90 percent and keeps every error and warning. `egc gain` reads the saving from your local ledger.

<div align="center">
  <img src="assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[Token optimization](docs/token-optimization.md)

---

## Prompt Library (optional)

Separate from the engine and off by default, EGC also ships a library written from real engineering sessions: you get access to 61 agents, 232 skills, and 77 commands, plus 109 rules. Reviewers that read your code on their own, guides per language and situation, shortcuts that run a sequence of tasks, and style rules that keep code consistent. Add it to every detected tool with `egc install --prompt-library`, or to one tool with `egc install --target <tool> --profile full`. Without it the engine works exactly the same.

[Prompt Library in the installation guide](docs/installation.md#3-full-profile)

---

## Documentation

- [Installation](docs/installation.md)
- [Integration tiers: what each of the 29 tools gets](docs/spec/integration-tiers.md)
- [Team Brain: memory and real time across your machines](docs/TEAM-BRAIN.md)
- [Security assessment](docs/security/SECURITY-ASSESSMENT.md)
- [Token optimization](docs/token-optimization.md)
- [Vision and roadmap](docs/VISION.md) · [Changelog](CHANGELOG.md)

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
