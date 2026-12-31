<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · **한국어** · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - 모든 AI 에이전트에게 같은 뇌를

**사용자의 머신에 있는 29개의 AI 코딩 도구에 모든 세션에서 동일한 메모리, 동일한 가드레일, 동일한 컨텍스트를 부여하는 하나의 로컬 엔진.**

[설치](#install) · [작동 방식](#how-it-works) · [프롬프트 라이브러리](#prompt-library-optional) · [문서](#documentation)

</div>

---

모든 AI 코딩 도구는 Zero 상태에서 시작합니다. Cursor는 한 시간 전에 Claude Code에서 결정한 내용을 알지 못합니다. 두 번째 터미널은 첫 번째 터미널이 무엇을 편집하고 있는지 알지 못합니다. 각 도구는 자신이 작성한 명령을 그대로 실행하고, 빌드가 출력하는 모든 노이즈 라인을 읽습니다.

EGC는 한 번의 설치로 이 네 가지 문제를 해결합니다. 지원되는 모든 도구가 읽고 쓰는 프로젝트의 암호화된 단일 메모리, 도구가 실행하는 명령 전면의 안전 검사, 모델에 도달하기 전에 노이즈 출력을 압축하는 필터, 열려 있는 세션이 서로를 볼 수 있도록 하는 라이브 버스를 유지합니다.

모든 것은 내 머신에 남아 있습니다. `~/.egc`에 AES-256-GCM으로 암호화되어 프로젝트 및 브랜치별로 보관되며, 저장소에 절대 커밋되지 않습니다. 사용자가 해당 기능을 켰을 때만 머신을 벗어납니다. Team Brain은 상태가 사용자의 git 원격 저장소에 도달하기 전에 팀 키로 상태를 봉인하며, 머신 간의 Session Mesh는 중앙으로 이동하는 동안 제공되는 내용을 종단 간 암호화로 봉인합니다. 이때 경로를 지켜보는 사람은 어느 머신이 어느 머신과 언제 얼마나 통신하는지 여전히 볼 수 있으므로, 신뢰하지 않는 네트워크에서는 `wss://` 주소를 사용하세요 ([이동하는 항목과 남아 있는 항목](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere, Vertex AI를 기본 지원하며, OpenRouter를 통해 Qwen3, Llama 4 등도 지원합니다.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## 설치

```bash
npm install -g @egchq/egc && egc install
```

`egc install`은 사용자가 보유한 도구를 감지하고, 두 개의 로컬 MCP 서버를 준비하며, 모든 에이전트가 읽는 메모리 프로토콜을 작성하고, 각 도구에 두 개의 로컬 MCP 서버를 등록하고 Token Crusher를 설치합니다. 대화형 터미널에서 선택 사항인 [프롬프트 라이브러리](#prompt-library-optional)를 추가할지 하나의 질문을 던지며, 기본값은 '아니요'입니다.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

그런 다음 평소처럼 원하는 도구를 열고 작업하세요. 언어에 관계없이 "이 결정 기억해 줘", "인증에 대해 무엇을 결정했지?"처럼 사용할 수 있습니다. 새로 배워야 할 명령어가 없습니다. 활동, 토큰 및 비용을 보여주는 로컬 대시보드가 설치와 함께 시작됩니다.

[전체 설치 가이드](../../docs/installation.md) · [도구별 제공 기능](../../docs/spec/integration-tiers.md)

---

## 작동 방식

### 공유 메모리

결정 사항, 프로젝트 컨텍스트, 작업 메모리 및 습득한 레슨은 작업하는 동안 캡처되며, 동일한 프로젝트에서 열어보는 다른 모든 도구, 터미널 또는 IDE에서 다시 불러올 수 있습니다. 메모리는 프로젝트 및 브랜치별로 범위가 지정되며, 동일한 원격 저장소를 가리키는 두 개의 저장소 체크아웃은 하나의 프로젝트로 취급됩니다.

[메모리 교환 사양](../../docs/spec/agent-memory-interchange.md)

#### Team Brain (선택 사항)

자신의 머신 전반에서 메모리를 동기화하려면 EGC에 사용자가 제어하는 git 원격을 지정하세요: git 호스트의 저장소이거나 `egc team host`로 한 번에 볼트를 만드는 집의 머신이면 됩니다. 상태는 머신을 벗어나기 전에 팀 키로 봉인되며, 당사의 서버는 관여하지 않습니다. 원격 저장소에 이미 존재하는 상태 파일을 열 수 없는 키는 아무것도 푸시하지 않습니다(빈 원격 저장소는 첫 번째 키를 수락함). 한 머신에서 `egc mesh serve`를 실행하면 세션 버스가 다른 머신으로도 연결됩니다.

```bash
egc team host                 # 볼트를 보관하는 머신에서 실행
egc team invite               # 해당 머신에서 다른 머신이 참여할 때 실행; 참여하는 머신에서는: egc team join
egc team sync                 # 수동 동기화; 세션은 자동으로도 동기화됨
```

[Team Brain 가이드](../../docs/TEAM-BRAIN.md)

### Session Mesh

두 개의 Cursor 탭, Claude Code 터미널, Codex 세션이 하나의 라이브 버스를 공유합니다. 작업 중인 내용을 알리고, 편집하는 파일을 점유하며, 서로에게 작업을 전달합니다. `session_wait` 상태로 대기 중인 세션은 이벤트가 발생하는 즉시 깨어납니다. 턴 후크가 있는 도구(Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi 및 OpenCode 2)는 다음 턴에 알림을 받습니다. 나머지 도구는 MCP 지원이 허용하는 세션 도구를 통해 버스를 읽으며, 자세한 사항은 [통합 계층](../../docs/spec/integration-tiers.md)에서 확인할 수 있습니다.

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Team Brain 가이드의 Session Mesh](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Guardian

Guardian은 백그라운드에서 실행 전 명령을 검사하고, 파괴적인 명령을 거부하며, 위험한 쓰기 작업을 차단하고, 컨텍스트 오버플로를 방지합니다. 커버리지는 각 도구의 후크 지원 여부에 따릅니다. 대부분의 도구는 모든 명령 전면에 Guardian 후크를 제공하고, 일부 도구는 아직 노출하지 않으며, [통합 계층](../../docs/spec/integration-tiers.md)에서 자세한 정보를 확인할 수 있습니다.

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[보안 평가](../../docs/security/SECURITY-ASSESSMENT.md)

### Token Crusher

셸 출력이 모델에 도달하기 전에 Token Crusher가 git 로그, 테스트 실행 결과, 설치 노이즈 및 대용량 JSON을 최대 90%까지 압축하면서 모든 오류와 경고를 유지합니다. `egc gain`은 로컬 원장에서 절감량을 읽어옵니다.

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[토큰 최적화](../../docs/token-optimization.md)

---

## 프롬프트 라이브러리 (선택 사항)

엔진과 별도로 기본적으로 비활성화되어 있는 EGC는 실제 엔지니어링 세션에서 작성된 라이브러리도 함께 제공합니다. 61개의 에이전트, 232개의 스킬, 77개의 명령, 그리고 109개의 규칙에 액세스할 수 있습니다. 스스로 코드를 읽는 리뷰어, 언어 및 상황별 가이드, 일련의 작업을 실행하는 단축 명령, 코드를 일관되게 유지하는 스타일 규칙이 포함되어 있습니다. `egc install --prompt-library`를 사용하여 감지된 모든 도구에 추가하거나, `egc install --target <tool> --profile full`을 사용하여 하나의 도구에 추가하세요. 라이브러리가 없어도 엔진은 완전히 동일하게 작동합니다.

[설치 가이드의 프롬프트 라이브러리](../../docs/installation.md#3-full-profile)

---

## 문서

- [설치](../../docs/installation.md)
- [통합 계층: 29개 도구별 제공 기능](../../docs/spec/integration-tiers.md)
- [Team Brain: 내 머신 전체에서 유효한 메모리 및 실시간 동기화](../../docs/TEAM-BRAIN.md)
- [보안 평가](../../docs/security/SECURITY-ASSESSMENT.md)
- [토큰 최적화](../../docs/token-optimization.md)
- [비전 및 로드맵](../../docs/VISION.md) · [변경 이력](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · **한국어** · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## EGC 후원하기

EGC는 한 명의 개발자가 만들고, 공개적으로 유지·관리되며, 무료로 제공됩니다. 이 엔진은 Apache-2.0 라이선스이며 무료로 유지됩니다. EGC가 유료 기능을 제공하게 되더라도 그것은 그 위에 구축되는 팀 레이어일 뿐, 사용자의 머신에 있는 메모리는 결코 유료화되지 않습니다.

- **[웹사이트](https://fmarzochi.github.io/EGCSite)**: 전체 문서, 기능 소개 및 라이브 데모
- **[비전](../../docs/VISION.md)**: EGC가 나아가는 방향과 무료로 유지되는 요소
- **[Discord 참여하기](https://discord.gg/FmXbgUmdmM)**: 질문하고 피드백을 공유하세요
- **[GitHub에서 후원하기](https://github.com/sponsors/Fmarzochi)**: 금액에 상관없이 후원할 수 있습니다.
- **[PayPal로 후원하기](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: GitHub 계정이 없어도 후원할 수 있습니다.
- **저장소에 Star 남기기**: 다른 개발자들이 이 프로젝트를 더 쉽게 찾을 수 있도록 도와줍니다.
- **[기여하기](../../.github/CONTRIBUTING.md)**: 에이전트, 스킬, 명령어, 버그 수정 및 문서
- **공유하기**: EGC가 여러분의 작업 방식을 바꿔주었다면, 다른 사람에게도 알려주세요.

### 후원자

커뮤니티의 후원은 이 프로젝트가 지속적으로 발전하고 독립성을 유지하는 데 큰 힘이 됩니다.

#### EGC 파트너

EGC와 기본적으로 통합되는 AI 코딩 도구입니다. 파트너의 로고는 모든 README와 EGCSite에 게재됩니다.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### 연간 후원자 · _첫 번째 연간 후원자가 되어 주세요._

---

#### 후원자

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a> <a href="https://github.com/minus43"><img src="https://avatars.githubusercontent.com/u/58040485?v=4" width="52" height="52" alt="@minus43" title="@minus43, Korean translation" /></a>

#### 월간 후원자 · _첫 번째 월간 후원자가 되어 주세요_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
