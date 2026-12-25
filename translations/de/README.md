<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · **Deutsch** · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - Gib jedem KI-Agent das gleiche Gehirn

**Eine lokale Engine, die den 29 KI-Codierwerkzeugen auf Ihrem Rechner den gleichen Speicher gibt, die gleichen Wächter und den gleichen Kontext in jeder Sitzung.**

[Install](#install) · [Wie es funktioniert](#how-it-works) · [Prompt Library](#prompt-library-optional) · [Docs](#documentation)

</div>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-fmarzochi-egc-06dd6e7d/badge.svg)](https://www.tensorblock.co/mcp/servers/github-fmarzochi-egc-06dd6e7d)


---

Jedes KI-Codierungswerkzeug beginnt bei Null. Cursor weiß nicht, was Sie vor einer Stunde in Claude Code beschlossen haben. Ein zweites Terminal weiß nicht, was das erste ist, zu bearbeiten. Jedes Werkzeug führt den Befehl aus, den es schreibt, und liest jede Zeile von Rauschen aus, die ein Build ausgibt.

EGC behebt die vier mit einer Installation. Es speichert einen verschlüsselten Speicher Ihrer Projekte, den jedes unterstützte Werkzeug liest und schreibt, eine Sicherheitsüberprüfung vor den Befehlen, die Ihre Werkzeuge ausführen, einen Filter, der den Geräuschpegel komprimiert, bevor er das Modell erreicht, und einen Live-Bus, der Ihre offenen Sitzungen sehen lässt.

Alles bleibt auf Ihrem Rechner: `~/.egc`, verschlüsselt mit AES-256-GCM, wird pro Projekt und pro Filiale gespeichert und nie in Ihr Projektarchiv. Es verlässt die Maschine nur, wenn du dies aktivierst: Das Team-Gehirn versiegelt den Zustand mit deinem Team-Schlüssel, bevor es einen Git entfernt von dir selbst erreicht und das Session Mesh über die Maschinen hinweg dichtet, was es transportiert, bis es auf dem Weg zu einem zentralen von Ihnen endet. wo, wann und wie viel der Weg verfolgt wird und wer immer noch sieht, mit welcher Maschine spricht, wann und wie viel also verwende eine `wss://` Adresse in einem Netzwerk, dem du nicht vertraust ([was reist und was bleibt](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Funktioniert nativ mit Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere, Vertex AI, plus OpenRouter für Qwen3, Llama 4 und mehr.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## Installieren

```bash
npm install -g @egchq/egc && egc install
```

`egc install` erkennt die Werkzeuge, die du hast, bereitet die beiden lokalen MCP-Server vor, schreibt das Speicherprotokoll, das jeder Agent liest registriert die beiden lokalen MCP-Server in jedem von ihnen und installiert den Token Crusher. In einem interaktiven Terminal stellt es eine Frage, ob Sie auch die optionale [Prompt Library](#prompt-library-optional); die Voreinstellung ist nr.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

Dann öffnen Sie eines Ihrer Tools und arbeiten wie üblich: "Erinnern Sie sich an diese Entscheidung", "Was haben wir uns für auth?", in jeder Sprache. Es gibt keinen Befehl zum Lernen. Ein lokales Dashboard mit Aktivität, Token und Kosten beginnt mit der Installation.

[Vollständige Installationsanleitung](../../docs/installation.md) · [Welche Werkzeuge bekommen was](../../docs/spec/integration-tiers.md)

---

## So funktioniert es

### Geteilter Speicher

Entscheidungen, Projekt-Kontext, Arbeitsspeicher und gelernte Lektionen werden erfasst, während Sie arbeiten und in jedem anderen Werkzeug wiederkommen, -Terminal oder IDE öffnen Sie im selben Projekt. Der Speicher wird pro Projekt und pro Filiale gespeichert und zwei Checkouts eines Projektarchivs, die denselben entfernten Namen haben, sind ein Projekt.

[Speicheraustauschspekte](../../docs/spec/agent-memory-interchange.md)

#### Team Gehirn (optional)

Um den Speicher auf Ihren eigenen Rechnern im Schritt zu halten, zeigen Sie EGC auf eine Fernbedienung, die Sie steuern: ein Repository auf einem Git-Host, oder eine Maschine zu Hause, wo `egc team host` den Tresor in einem Schritt macht. Zustand ist mit einem Teamschlüssel versiegelt, bevor er die Maschine verlässt, es ist kein Server von uns beteiligt. und ein Schlüssel, der keine der Zustandsdateien öffnet, die bereits auf der Fernbedienung vorhanden sind, schiebt nichts an (eine leere Fernbedienung nimmt die erste Taste). Mit `egc mesh serve` auf einem Rechner überquert der Sessionbus auch die anderen.

```bash
egc team host # auf der Maschine, die den Tresor
egc team einlädt # wenn ein anderer Rechner von dir beitritt; darauf: egc team join
egc team sync # per Hand; auch selbst synchronisiert
```

[Team Gehirnführer](../../docs/TEAM-BRAIN.md)

### Sitzungsnetz

Zwei Cursor-Registerkarten, ein Claude Code Terminal und eine Codex Session teilen sich einen Live-Bus. Sie verkünden, woran sie arbeiten, beanspruchen die Dateien, die sie bearbeiten und verarbeiten können; eine Sitzung, die in `session_wait` geparkt ist, weckt den Moment eines Ereignisses auf. Tools mit einem Turn Hook (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi und OpenCode 2) erhalten die Nachricht bei der nächsten Runde; die anderen lesen den Bus durch die Session-Tools, wo ihre MCP-Unterstützung zulässt, und die [Integrationsebenen](../../docs/spec/integration-tiers.md) sagen, wem.

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Session Mesh im Team Brain Guide](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Wächter

Wächter prüft einen Befehl bevor er ausgeführt wird, verweigert die destruktiven, verwehrt riskante Schreiboperationen und hält Kontext vor Überlaufen im Hintergrund. Coverage folgt dem Hook-Support jedes Tools: Die meisten Werkzeuge geben dem Wächter einen Hook vor jedem Befehl, ein paar enthüllt noch keine, und die [Integration Ebenen](../../docs/spec/integration-tiers.md) sagen, wem.

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[Sicherheitsbewertung](../../docs/security/SECURITY-ASSESSMENT.md)

### Token-Kreuzzug

Bevor die Shell-Ausgabe das Modell erreicht, komprimiert der Token Crusher Git-Protokolle, Testläufe, installieren Sie Rauschen und große JSON um bis zu 90 Prozent und behalten Sie alle Fehler und Warnungen. `egc gain` liest die Ersparnis von deinem lokalen Ledger.

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[Tokenoptimierung](../../docs/token-optimization.md)

---

## Prompt Bibliothek (optional)

Separate from the engine and off by default, EGC liefert auch eine Bibliothek aus realen Engineering-Sitzungen: Sie erhalten Zugriff auf 61 Agenten, 232 Fähigkeiten und 77 Befehle plus 109 Regeln. Prüfer, die Ihren Code einzeln lesen, Leitfäden pro Sprache und Situation Verknüpfungen, die eine Sequenz von Aufgaben ausführen, und Stilregeln, die Code konsistent halten. Fügen Sie es zu jedem erkannten Werkzeug mit `egc install --prompt-library` oder einem Werkzeug mit `egc install --target <tool> --profile full` hinzu. Ohne ihn funktioniert der Motor genau dasselbe.

[Bibliothek in der Installationsanleitung](../../docs/installation.md#3-full-profile)

---

## Dokumentation

- [Installation](../../docs/installation.md)
- [Integrationsstufen: was jedes der 29 Tools erhält](../../docs/spec/integration-tiers.md)
- [Team Gehirn: Speicher und Echtzeit auf deinen Rechnern](../../docs/TEAM-BRAIN.md)
- [Sicherheitsbewertung](../../docs/security/SECURITY-ASSESSMENT.md)
- [Tokenoptimierung](../../docs/token-optimization.md)
- [Vision und Roadmap](../../docs/VISION.md) · [Changelog](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · **Deutsch** · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## EGC unterstützen

EGC wird von einem Entwickler gebaut, der offen und kostenlos gewartet wird. Der Motor ist Apache-2. und bleibt kostenlos: wenn EGC jemals etwas bezahlt, es wird eine Team-Ebene auf ihm, nie den Speicher auf Ihrem Computer.

- **[Website](https://fmarzochi.github.io/EGCSite)**: Vollständige Dokumentation, Funktionsübersicht und Live-Demo
- **[Vision](../../docs/VISION.md)**: wohin das EGC geht und was frei bleibt
- **[Join the Discord](https://discord.gg/FmXbgUmdmM)**: stelle Fragen, teile Feedback
- **[Sponsor auf GitHub](https://github.com/sponsors/Fmarzochi)**: beliebiger Betrag
- **[Spenden via PayPal](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: Kein GitHub Konto benötigt
- **Starte das Repository**: Hilf anderen Entwicklern diese zu finden
- **[Contribute](../../.github/CONTRIBUTING.md)**: Agenten, Fähigkeiten, Befehle, Bugfixes, Dokumentation
- **Teilen**: wenn EGC deine Arbeitsweise geändert hat, sag jemandem

### Sponsoren

Die Unterstützung durch die Community hält dieses Projekt lebendig und unabhängig.

#### Werkzeugpartner

AI Coding Tools, die sich nativ in EGC integrieren. Partner erhalten Logoplatzierung über alle READMEs und EGCSite.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### Jährliche Sponsoren · _Seien Sie der erste jährliche Sponsor._

---

#### Backers

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a>

#### Monatliche Sponsoren · _be der Erste_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
