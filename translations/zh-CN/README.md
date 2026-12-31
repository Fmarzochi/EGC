<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · **简体中文**

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - 每个 AI Agent 的共享智脑

**一个本地引擎，给您机器上的 29 AI编码工具同一个内存， 在每次会议上都有相同的警卫和环境。**

[Install](#install) · [它如何工作](#how-it-works) · [提示库](#prompt-library-optional) · [Docs](#documentation)

</div>

---

每一个 AI 编码工具从零开始。光标不知道您一个小时前在 Claude 代码中决定了什么。第二个终端不知道第一个终端在编辑什么。每个工具运行它写的任何命令，并读取每条噪音线的构建图纸。

EGC 用一个安装来修复这四个。它保存一个你每个支持的工具读写的项目加密内存， 在您的工具运行的命令前面进行安全检查。 一个在达到模型之前压缩噪音输出的滤镜，以及一个让您打开的会话相互见到的实时客车。

所有东西都停留在您的机器上：`~/.egc`, 使用 AES-256-GCM 加密, 每个项目和每个分支, 从不承诺到您的仓库。只有当你打开机器：团队大脑封存你的团队密钥，然后才能到达你自己的地狱。 和Session Mesh穿过机器印章结束时到达你的中心位置， 不论谁在观看路径，都仍然看到哪个机器会说什么、什么时候和多少， 所以您不信任的网络使用`wss://`地址 ([旅行次数和停留时间](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays))。原生支持 Claude、GPT-4o、Gemini、DeepSeek、Mistral、Groq、Cohere 和 Vertex AI，还可通过 OpenRouter 接入 Qwen3、Llama 4 等更多模型。

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## 安装

```bash
npm install -g @egchq/egc && egc install
```

`egc install` 检测到您拥有的工具，准备两个本地 MCP 服务器，写入每个代理读取的内存协议， 注册两个本地的 MCP 服务器，然后安装 Token 粉碎器。在交互式终端中，它提出了一个问题，您是否也想要可选的 [提示库](#prompt-library-optional)；默认是否。

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

然后以任何语言打开您的任何工具并照常工作：“记住这个决定”、“我们对自己做出什么决定？”没有要学习的命令。本地仪表板的活动、令牌和成本始于安装。

[完整安装指南](../../docs/installation.md) · [哪些工具得到什么](../../docs/spec/integration-tiers.md)

---

## 它的工作方式

### 共享内存

决定、项目背景、工作记忆和吸取的教训在您工作时被抓住并回到任何其他工具中。 您在同一项目上打开的终端或IDE。内存是每个项目和每个分支的范围，而一个名为同一个远程的仓库的两次校验是一个项目。

[内存交换旁观](../../docs/spec/agent-memory-interchange.md)

#### 团队大脑(可选)

要在您自己的机器中一步步保持内存，请在git远程您控制的 EGC 位置：git主机上的存储库， 或者在家中的机器，`egc 团队主机`可以在一个步骤中制造保险库。状态在离开机器之前用团队密钥密封，不涉及我们的服务器。 和一个不打开已经在远程推送上的状态文件的密钥(空遥控用第一个密钥)。使用一台机器上的`egc mesh serve`，会话公共汽车也跨越其他机器。

```bash
egc team host                 # 在保存 Vault 的机器上执行
egc team invite               # 在该机器上执行，当你的另一台机器加入时；在另一台机器上执行：egc team join
egc team sync                 # 手动同步；会话也会自行同步
```

[团队布局指南](../../docs/TEAM-BRAIN.md)

### 会话网格

两个光标标签，一个Claude Code 终端和一个Codex 会话共用一辆实时客车。他们宣布他们正在做什么，声称他们编辑的文件并将工作交给对方。 一个停在`session_wait`中的会话将在事件发生地时唤醒。带有转向钩子的工具 (粗略代码、粗心、编码、Trae、Amp、Kiro、Droid、Pi 和 OpenCode 2) 在下次转向时收到通知； 其他人在他们的MCP 支持允许的情况下通过会话工具阅读公共汽车，[集成层级](../../docs/spec/integration-tiers.md) 则说。

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Team Brain 指南中的 Session Mesh](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### 守卫者

守卫者在命令运行前检查一个命令，拒绝破坏性命令，在后台隐藏危险的写字并防止环境过多。覆盖范围取决于各个工具对 Hook 的支持情况：大多数工具会在每个命令之前向 Guardian 提供 Hook，少数工具尚未公开任何 Hook，具体请参阅[集成层级](../../docs/spec/integration-tiers.md)。

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[安全评估](../../docs/security/SECURITY-ASSESSMENT.md)

### 令牌宝箱

Shell 输出到模型之前，令牌压缩机日志，测试运行， 安装噪音和大型JSON高达90%，并保留每个错误和警告。 `egc gain` 读取您本地分类账中的储蓄。

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[令牌优化](../../docs/token-optimization.md)

---

## 提示库(可选)

与引擎分开或默认关闭，EGC 也会投放一个书库，书库来自真正的工程会议：您可以访问61个代理人。 • 232种技能和77种命令，加上109条规则。审阅者自己阅读您的代码，每种语言和情况下的导游。 运行一系列任务的快捷方式，以及保持代码一致性的风格规则。将其添加到每个检测到的工具中，使用 `egc 安装 --mitt-library`，或使用 `egc 安装 --target <tool> --profile full`的工具。没有它，引擎就完全一样工作。

[安装指南中的提示库](../../docs/installation.md#3-full-profile)

---

## 文件

- [Installation](../../docs/installation.md)
- [集成层级：29 个工具各自支持的功能](../../docs/spec/integration-tiers.md)
- [Team Brain：跨机器的内存与实时同步](../../docs/TEAM-BRAIN.md)
- [安全评估](../../docs/security/SECURITY-ASSESSMENT.md)
- [令牌优化](../../docs/token-optimization.md)
- [Vision and roadmap](../../docs/VISION.md) · [Changelog](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · **简体中文**

---

## 支持 EGC

EGC 是一个由社区成员独立开发，公开维护的开源免费项目。引擎是 Apache-2。 并且免费：如果EGC 提供了付费， 它将是一个团队图层，它将永远不会是您机器上的内存。

- **[官网](https://fmarzochi.github.io/EGCSite)**：包含完整文档、功能概览与在线演示
- **[Vision](../../docs/VISION.md)**：EGC 去哪里，什么是免费的
- **[加入Discord](https://discord.gg/FmXbgUmdmM)**：提问、分享反馈
- **[在 GitHub 上赞助](https://github.com/sponsors/Fmarzochi)**：金额不限，每一份支持都很重要
- **[通过 PayPal 捐赠](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**：无需 GitHub 账号
- **点个 Star 关注**：让更多开发者发现此项目
- **[参与贡献](../../.github/CONTRIBUTING.md)**：开发 Agent、技能、命令、修复 Bug 以及完善文档
- **分享**：如果 EGC 改变了你的工作方式，欢迎向他人推荐

### 赞助者

社区支持是维持本项目生命力与独立性的基石。

#### 工具合作伙伴

与 EGC 原生集成的 AI 编程工具。合作伙伴的 Logo 将展示在所有项目的 README 文档和 EGCSite 官网上。

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### 年度赞助者 · _虚位以待，期待首个年度赞助_

---

#### 支持者

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a> <a href="https://github.com/jackmcwin"><img src="https://avatars.githubusercontent.com/u/135963880?v=4" width="52" height="52" alt="@jackmcwin" title="@jackmcwin, Chinese Simplified translation" /></a>

#### 月度赞助者 · _虚位以待_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
