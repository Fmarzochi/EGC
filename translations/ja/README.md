<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · **日本語** · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - すべてのAIエージェントに同じ脳を

\*\*マシン上の29個のAIコーディングツールを同じメモリに提供するローカルエンジンの1つです。 同じガードレールと同じ状況の全セッションで

[Install](#install) · [How it works](#how-it-works) · [Prompt Library](#prompt-library-optional) · [Docs](#documentation)

</div>

---

すべてのAIコーディングツールはゼロから始まります。カーソルは1時間前にクロード・コードで何を決めたのか分かりません。 2番目の端末は、最初の端末が何を編集しているのか分かりません。各ツールは、それが書くコマンドを実行し、ビルドプリントのノイズのすべての行を読み込みます。

EGCは、1回のインストールで4つを修正します。サポートされているすべてのツールが読み書きできるように、プロジェクトの暗号化されたメモリを1つ保持します。 ツールのコマンドの前の安全チェック モデルに到達する前にノイズの出力を圧縮するフィルターと、ライブバスでセッションを開いてお互いを見ることができます

`~/.egc`、AES-256-GCMで暗号化された、プロジェクトごととブランチごとに保持され、リポジトリにコミットすることはありません。それをオンにすると、マシンはそのまま残ります:チームブレインは、自分のgitリモコンに到達する前にチームキーで状態を密封します。 そしてセッションメッシュはマシンの中心に向かう途中で終わりを告げます 道を見る人は誰でもマシンがどの程度に話すか ですから、信頼しないネットワーク全体で `wss://` アドレスを使用してください ([何が移動し、何が滞在するのか](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays) )。 Claude、GPT-4o、Gemini、DeepSeek、Mistral、Groq、Coher、Vertex AI、加えてQwen3、Lama 4などのOpenRouterでネイティブに動作します。

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## インストール

```bash
npm install -g @egchq/egc && egc install
```

`egc install` は、2つのローカルMCPサーバを準備するツールを検出し、エージェントが読むすべてのメモリプロトコルを書き込みます。 2つのローカルMCPサーバーをそれぞれに登録し、トークンクラッシャーをインストールします。インタラクティブターミナルでは、オプションの [Prompt Library](#prompt-library-optional)を使用するかどうかを1つの質問をします。デフォルトは no です。

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

次に、あなたのツールを開き、いつものように動作します:「この決定を覚えておいてください」、「私たちは何を決めましたか?」、任意の言語で。学ぶためのコマンドはありません。アクティビティ、トークン、コストを含むローカルダッシュボードは、インストールから始まります。

[Full installation guide](../../docs/installation.md) · [What tools get what](../../docs/spec/integration-tiers.md)

---

## 仕組み

### 共有メモリ

意思決定、プロジェクトコンテキスト、作業記憶、学習したレッスンは、作業中にキャプチャされ、他のツールに戻ってきます ターミナルまたはIDEで同じプロジェクトを開きます。メモリはプロジェクトごととブランチごとにスコープされ、同じリモートに名前を付けるリポジトリの 2 つのチェックアウトは 1 つのプロジェクトです。

[メモリ相互交換の仕様](../../docs/spec/agent-memory-interchange.md)

#### チームブレイン (オプション)

自分のマシン上でメモリをステップ状に保つために、EGCをgitリモコンに指定します:Gitホスト上のリポジトリ。 「egcチームホスト」が保管庫をワンステップで作る自宅のマシン。ステートは、マシンを離れる前にチームキーで密封されます。私達のサーバーは関係しません。 そして、リモートで既に状態ファイルを開かないキーは何もプッシュしません(空のリモートは最初のキーを取ります)。 1台のマシンで「egcメッシュサーブ」を使用すると、セッションバスも他のマシンと交差します。

```bash
egc team host                 # ボールトを保持するマシン上
egc team invite               # そこで、別のマシンが参加する際。そのマシン上: egc team join
egc team sync                 # 手動。セッションは自動的にも同期されます
```

[Team Brain ガイド](../../docs/TEAM-BRAIN.md)

### セッションメッシュ

2つのカーソルタブ、Claude Codeターミナル、Codexセッションは1つのライブバスを共有します。彼らは、彼らが何に取り組むかを発表し、彼らが編集し、互いに手作業ファイルを主張します; `session_wait`に駐車されたセッションはイベントが始まった瞬間を覚醒させます。ターンフックを備えたツール（Claude Code、Antigravity、Codex、Trae、Amp、Kiro、Droid、Pi、OpenCode 2）は、次のターンで通知を受け取ります。その他のツールは、MCPサポートが許可する範囲でセッションツールを介してバスを読み取り、どのツールが対応しているかは[統合ティア](../../docs/spec/integration-tiers.md)に記載されています。

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Team Brainガイド内のSession Mesh](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### 守護者

Guardianはコマンドが実行される前にコマンドをチェックし、破壊的なものを拒否し、gatiskyはバックグラウンドでコンテキストがオーバーフローすることを防ぎます。カバレッジは各ツールのフックサポートに従います:ほとんどのツールはGuardianにすべてのコマンドの前にフックを与えます [integration tiers](../../docs/spec/integration-tiers.md)はまだどれも公開していないと言います。

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[セキュリティ評価](../../docs/security/SECURITY-ASSESSMENT.md)

### トークンクラッシャー

シェル出力がモデルに到達する前に、Token Crusherはgit ログを圧縮し、テスト実行します。 最大90%のノイズと大きなJSONをインストールし、すべてのエラーと警告を保持します。 `egc gain`は、ローカルの元帳から節約を読み取ります。

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[トークンの最適化](../../docs/token-optimization.md)

---

## プロンプトライブラリ (オプション)

エンジンとは別に、デフォルトでは、EGCは実際のエンジニアリングセッションから書かれたライブラリも出荷します。61人のエージェントにアクセスできます。 232のスキルと77のコマンドに109のルールを加えました自分でコードを読み取るレビューア、言語や状況ごとのガイド 一連のタスクを実行するショートカットと、コードの一貫性を保つスタイルルール。 `egc install --prompt-library` で検出されたすべてのツールに追加するか、 `egc install --target <tool> --profile full` で1つのツールに追加します。それがなければ、エンジンはまったく同じ動作します。

[インストールガイド内のPrompt Library](../../docs/installation.md#3-full-profile)

---

## ドキュメント

- [Installation](../../docs/installation.md)
- [統合ティア: 29の各ツールに提供される機能](../../docs/spec/integration-tiers.md)
- [Team Brain: memory and realtime over your machine](../../docs/TEAM-BRAIN.md)
- [セキュリティ評価](../../docs/security/SECURITY-ASSESSMENT.md)
- [トークンの最適化](../../docs/token-optimization.md)
- [Vision and roadmap](../../docs/VISION.md) · [Changelog](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · **日本語** · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## EGCを支援する

EGCは1人の開発者によって作られ、オープンにメンテナンスされている無料のプロジェクトです。エンジンは Apache-2 です。 EGCが有料のサービスを提供する場合は、無料のままにしてください。 マシンのメモリではなくチーム・レイヤーの上にあります

- **[Website](https://fmarzochi.github.io/EGCSite)**: 完全なドキュメント、機能概要、ライブデモ
- **[Vision](../../docs/VISION.md)**: EGCが行っている場所、そして無料のままにする
- **[Join the Discord](https://discord.gg/FmXbgUmdmM)**: 質問やフィードバックの共有
- **[Sponsor on GitHub](https://github.com/sponsors/Fmarzochi)**: 金額はいくらでも
- **[Donate via PayPal](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: GitHubアカウントなしでも可能
- **Star the repository**: 他の開発者が見つけやすくなります
- **[Contribute](../../.github/CONTRIBUTING.md)**: エージェント、スキル、コマンド、バグ修正、ドキュメント
- **Share**: EGCによって働き方が変わったなら、誰かに伝えてください

### スポンサー情報

コミュニティからの支援が、このプロジェクトを生かし、独立した状態に保ちます。

#### ツールパートナー

EGCとネイティブに統合されたAIコーディングツール。 EGCとネイティブに統合するAIコーディングツールです。パートナーはすべてのREADMEとEGCSiteにロゴを掲載できます。

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### 年次スポンサー・_最初の年次スポンサーになってください。_

---

#### バッター

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a> <a href="https://github.com/VIUK-XV"><img src="https://avatars.githubusercontent.com/u/216173586?v=4" width="52" height="52" alt="@VIUK-XV" title="@VIUK-XV, Japanese translation" /></a>

#### 毎月のスポンサー・_最初のスポンサーになる_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
