<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · **Русский** · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - Дайте Каждому ИИ-Агенту Один Общий Мозг

**Один локальный движок, который предоставляет 29 утилит для ИИ кодирования на вашей машине в той же памяти, одинаковые поручительства и одинаковый контекст на каждой сессии.**

[Install](#install) · [Как это работает](#how-it-works) · [Библиотека Prompt](#prompt-library-optional) · [Docs](#documentation)

</div>

---

Каждый инструмент ИИ кодирования начинается с нуля. Курсор не знает, что вы решили в Claude Code час назад. Второй терминал не знает, что редактируется первым. Каждый инструмент запускает любую команду, которую он пишет, и читает каждую строку шума печати сборки.

EGC исправляет четыре из них с одной установкой. Он хранит одну зашифрованную память ваших проектов, которые каждый поддерживаемый инструмент читает и записывает, проверка безопасности перед командами ваших инструментов, фильтр, который сжимает шумовой выход до достижения модели, и живая шина, которая позволяет вашим открытым сессиям видеть друг друга.

Все остальное на вашей машине: `~/.egc`, зашифрованное AES-256-GCM, хранится в каждом проекте и в каждой ветке, никогда не совершается в вашем репозитории. Она покидает машину только в том случае, если вы включите это: «Командный мозг» уплотняет штат ключом вашей команды до того, как он достигнет сгита самостоятельно, и Сеансовая сетка через машины уплотняет то, что она несет конец на пути к центру вашего, в то время как кто смотрит путь все еще видит, к какой машине говорит, к которым, когда и насколько часто, так что используйте адрес `wss://` в сети, которым вы не доверяете ([что путешествует и что осталось](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Нативно работает с Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere и Vertex AI, плюс OpenRouter для Qwen3, Llama 4 и других.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## Установка

```bash
npm install -g @egchq/egc && egc install
```

`egc install` обнаруживает инструменты, которые вы имеете, готовит два локальных MCP сервера, записывает протокол памяти каждого агента, регистрирует два локальных MCP сервера в каждой из них и устанавливает Token Crusher. На интерактивном терминале он задает один вопрос, хотите ли вы также включить опциональную [Prompt Library](#prompt-library-optional); по умолчанию нет.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

Затем откройте любой из ваших инструментов и работайте как обычно: "помните это решение", "что мы решаем об авторе?", на любом языке. Нет команды для изучения. Локальная панель с активностью, токенами и затратами начинается с установки.

[Руководство по полной установке](../../docs/installation.md) · [Какие инструменты получится](../../docs/spec/integration-tiers.md)

---

## Как это работает

### Общая память

Решения, контекст проекта, рабочая память и уроки учтены при работе и возвращаются в любой другой инструмент, терминал или IDE, которые вы открываете в том же проекте. Память выделена на каждый проект и на каждую ветку, а также два проверки репозитория, назвавшего один и тот же удаленный проект.

[Спецификация обмена память](../../docs/spec/agent-memory-interchange.md)

#### Командный мозг (опционально)

Чтобы держать память пошагово напротив собственных машин, указывайте EGC на пульте пульта дистанционного управления, вы контролируете: репозиторий на git хосте; или машина дома, где `egc team host` делает хранилище одним шагом. Штат запечатан командным ключом до того, как он покинет машину, сервер нашего не используется, и ключ, который не открывает ни один из файлов состояний уже на удалённом сервере ничего не пропускает (пустой удалённый берет первый ключ). С `egc mesh serve` на одной машине, сессионный автобус также переходит к другим.

```bash
egc команда # на машине, которая хранит хранилище
egc команда приглашает # там, когда состыкуется другая машина; на нем: egc команда присоединяется к
egc team sync # вручную; сессии также синхронизируются сами по себе
```

[Руководство командного мозга](../../docs/TEAM-BRAIN.md)

### Сеанс сессии

Две вкладки курсора, терминал кода Claude Code и сеанс Codex имеют одну живую шину. Они сообщают, что работают над файлами, отредактированными и работающими друг с другом; Сессия, припаркованная в `session_wait`, просыпает момент события. Инструменты с крючком (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi и OpenCode 2) получают уведомление в следующий ход; другие читали шину через сессионные инструменты, где позволяет их поддержка MCP, и [интеграционные уровни](../../docs/spec/integration-tiers.md) говорят что.

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Сессионная сетка в руководстве по мозгу команды](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Защитник

Защитник проверяет команду, прежде чем запускать, отказывается от деструктивных, ворот рискованно записывает и сохраняет контекст от переполнения, в фоновом режиме. Покрытие следует за поддержкой хука каждого инструмента: большинство инструментов дают хук Guardian перед каждой командой, немногие из них пока не обнаружили, и [группы интеграции](../../docs/spec/integration-tiers.md) говорят что.

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[Оценка безопасности](../../docs/security/SECURITY-ASSESSMENT.md)

### Монетный Крушитель

Перед тем, как выход оболочки достигнет модели, логи Token Crusher сжимаются, тест запускается, устанавливайте шум и большой JSON до 90 процентов и храните все ошибки и предупреждения. `egc gain` читает сбережения из вашей локальной книги.

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[Оптимизация токен](../../docs/token-optimization.md)

---

## Библиотека подсказок (необязательно)

Отдельно от двигателя и выключен, EGC также отправляет библиотеку, написанную с реальных инженерных сессий: вы получаете доступ к 61 агентам, 232 навыка и 77 команд, плюс 109 правил. Рецензенты, которые читают ваш код самостоятельно, направляют по языку и положению ярлыки, выполняющие последовательность задач и правил стиля, которые сохраняют последовательность кода. Добавьте его к каждому обнаруженному инструменту с помощью `egc install --prompt-library`, или к одному инструменту с `egc install --target <tool> --profile full`. Без этого двигатель работает точно так же.

[Библиотека ответов в руководстве по установке](../../docs/installation.md#3-full-profile)

---

## Документация

- [Установка](../../docs/installation.md)
- [Интеграционные уровни: что получает каждый из 29 инструментов](../../docs/spec/integration-tiers.md)
- [Групповой мозг: память и реальное время между вашими машинами](../../docs/TEAM-BRAIN.md)
- [Оценка безопасности](../../docs/security/SECURITY-ASSESSMENT.md)
- [Оптимизация токен](../../docs/token-optimization.md)
- [Видение и дорожная карта](../../docs/VISION.md) · [Changelog](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · **Русский** · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## Поддержи EGC

EGC создан одним разработчиком, поддерживается в открытом доступе и является бесплатным. Движок Apache-2. и пребывание бесплатно: если EGC когда-либо предлагает что-то платное, он будет слоем команды поверх него, никогда не памяти на вашей машине.

- **[Сайт](https://fmarzochi.github.io/EGCSite)**: полная документация, обзор функций и демонстрация в реальном времени
- **[Vision](../../docs/VISION.md)**: где идет EGC, и что остается бесплатным
- **[Присоединиться к Discord](https://discord.gg/FmXbgUmdmM)**: задавайте вопросы, делитесь мнениями
- **[Спонсор на GitHub](https://github.com/sponsors/Fmarzochi)**: любая сумма
- **[Пожертвовать через PayPal](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: аккаунт GitHub не требуется
- **Поставьте звездочку репозиторию**: помогает другим разработчикам найти его
- **[Внесите свой вклад](../../.github/CONTRIBUTING.md)**: агенты, навыки, команды, исправления ошибок, документация
- **Поделитесь**: если EGC изменил ваш подход к работе, расскажите об этом кому-нибудь

### Спонсоры

Благодаря поддержке сообщества этот проект остается живым и независимым.

#### Партнеры по инструментам

Инструменты для программирования с использованием ИИ, интегрированные с EGC. Партнеры получают возможность разместить свой логотип во всех файлах README и на сайте EGCSite.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### Спонсоры года · _Станьте первым спонсором года._

---

#### Сторонники

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a> <a href="https://github.com/Vile93"><img src="https://avatars.githubusercontent.com/u/107775351?v=4" width="52" height="52" alt="@Vile93" title="@Vile93" /></a>

#### Ежемесячные спонсоры · _станьте первым_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
