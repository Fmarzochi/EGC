<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · **Deutsch** · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC - Extended Global Context" width="100%" />
</div>

<div align="center">

# EGC - Gib jedem KI-Agent das gleiche Gehirn

**Ein lokaler Motor, der jedem KI-Codierwerkzeug auf deiner Maschine in jeder Sitzung den gleichen Arbeitsspeicher, denselben Wächtern und den gleichen Kontext verleiht.**

</div>

---

EGC ist eine lokale Laufzeit für AI-Codierungswerkzeuge. Installiere es einmal und Cursor, Claude Code, Codex, Copilot, Aider und der Rest der 29 AI-Codierungstools teilen einen verschlüsselten Speicher Ihrer Projekte ein Filter, der die laute Ausgabe vom Modell fernhält, und ein Live-Bus, der Ihre offenen Sitzungen sehen lässt. Die meisten von ihnen erhalten auch eine Sicherheitsschicht vor jedem Befehl; ein paar wie Auggie, enthüllen noch keine Hakenfläche für sie und [die Integrationsebenen](../../docs/spec/integration-tiers.md) genau angeben. Funktioniert nativ mit Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere, Vertex AI, plus OpenRouter für Qwen3, Llama 4 und mehr.

EGC behält seinen Speicher auf Ihrem Rechner: es lebt in `~/. gc`, verschlüsselt mit AES-256-GCM und wird pro Projekt und Zweig aufbewahrt, und es wird nie in das Git-Repository Ihres Projekts eingetragen. Es verlässt die Maschine nur, wenn Sie das Team Brain aktivieren, welches den versiegelten Projektstatus auf ein privates Git Remote synchronisiert.

---

## Installieren

```bash
npm install -g @egchq/egc && egc install
```

Das ist der ganze Motor. `egc install` erkennt die Werkzeuge, die du hast, registriert die beiden lokalen MCP-Server in jedem von ihnen schreibt das Memory-Protokoll, das jeder Agent liest und setzt den Token Crusher ein. Es stellt eine Frage, ob Sie auch die optionale Eingabeaufforder-Bibliothek wollen, und die Standardeinstellung ist nein.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="One command installs EGC across 29 AI coding tools" width="800" />
</div>

[Vollständige Installationsanleitung](../../docs/installation.md)

---

## Der Motor: Wie EGC funktioniert

EGC ist ein Gehirn mit vier Fakultäten. Jeder ist von der ersten Installation an, in jedem unterstützten Werkzeug, ohne dass ein Befehl zu erlernen ist.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision made in Cursor is already known in Claude Code" width="900" />
</div>

### Speicher: Was ein Agent lernt, jeder Agent kennt

Entscheidungen, Sitzungskontexte, Arbeitsspeicher und gelernte Lektionen werden während Ihrer Arbeit erfasst und stehen in jedem anderen Terminal, IDE oder Agenten zur Verfügung, den Sie öffnen. Sie sprechen natürlich in jeder Sprache: "Speichern Sie diese Sitzung", "Was haben wir beschlossen über auth?", "erinnern Sie sich an diese Entscheidung". EGC versteht die Absicht und speichert oder erinnert den Kontext. Es gibt keinen Befehl zum Speichern.

#### Team-Gehirn: Dein Gedächtnis auf jeder Maschine

Um Ihren Projektstatus über Ihre eigenen Maschinen hinweg im Schritt zu halten, zeigen Sie EGC auf eine private Git-Fernbedienung, die Sie steuern. Der Zustand ist mit einem Teamschlüssel versiegelt, bevor er die Maschine verlässt; kein EGC-Server involviert ist und die Speicherdatenbank nicht mehr verkehrt (eine entfernte, die mit einer früheren Version verwendet wird, kann ihn noch in seiner Geschichte halten siehe [was Reisen](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Ein Schlüssel, der keine der Zustandsdateien öffnet, die bereits auf der Fernbedienung sind, drückt nichts, so dass ein falscher Schlüssel den gemeinsamen Zustand nicht beschädigen kann, während ein erstes Synchronisieren mit einem leeren Remote-Push wie zuvor erfolgt; die [Team Brain guide](../../docs/TEAM-BRAIN.md#rejected-sync-file-not-a-verified-team-envelope-for-its-path) sagt, wie man ein Sync-Ergebnis liest.

```bash
egc team init --backend git --remote https://github.com/you/egc-memory. es
egc Team lädt # auf dieser Maschine ein, wenn ein anderer von Ihnen beitritt; im neuen Netz, im selben Netzwerk: egc Team join. Die gleichen sechs Ziffern auf beiden Bildschirmen, Sie bestätigen auf beiden Seiten, kein Schlüssel zum Kopieren von
egc Team init --backend git --remote https://github.com/you/egc-memory. es --key # auf einem Rechner eines anderen Netzwerks: fragt nach dem Schlüssel und zeigt ihn nicht an (nichts in der Prozessliste oder der Shellhistorie); mit --key <team key> auf der Zeile, zeigt der Schlüssel sowohl
egc Team Sync # von Hand an; die Sessions auch selbst auf einem Rechner synchronisieren, dessen init mit dieser Version (einem Team. son von vor hält seinen eigenen Schalter: egc team autosync bei eingeschaltet, egc team autosync deaktiviert ihn)
```

Ein GitHub Fernbedienung ist ein Ort für den Tresor, nicht der einzige. Die Anleitung geht durch [fünf Setups](../../docs/TEAM-BRAIN.md#where-the-central-runs-and-how-the-machines-reach-it-five-setups), wo der Tresor und die Zentrale in Echtzeit leben können: Dein eigener Computer (`egc team host` macht den Tresor dort in einem Schritt. und `egc mesh serve --install` hält die zentrale Rückseite bei jedem Login), ein Gerät, das auf einem Raspberry Pi oder einem NAS bleibt ein Server Ihrer, ein privates GitHub, GitLab oder Gitea Repository als Tresor mit der Zentrale zu Hause oder auf diesem Server und die Maschine weg von zu Hause, deren Speicher durch den Tresor (auf einem Git-Host, oder auf einer Maschine von Ihnen, wo immer sie erreichbar ist) und deren Echtzeit nur einen zentralen benötigt wird: einen Server von Ihnen, oder ein Port Ihres Routers zu Hause an die Maschine weitergeleitet hinter `wss://` wo der Pfad nicht vertrauenswürdig ist (ein VPN, das du bereits hast, macht das gleiche; keine erforderlich ist). Ein NATS-Server, den du bereits ausführst, nimmt den Platz des Zentrums ein (`egc mesh connect nats://<host>:4222`). Ohne einen zentralen oder NATS-Server synchronisiert sich der Zustand noch über die Git-Fernbedienung und die Maschinen verpassen nur die Echtzeit; mit einem von ihnen, zeigen `egc mesh status` und `egc doctor` den zentralen (oder den NATS Server), die Bridge und die anderen Maschinen online.

### Sitzungsnetz: Ihre offenen Sitzungen sehen jede andere

Zwei Cursor-Registerkarten, ein Claude Code Terminal und eine Antigravity Session teilen sich einen Live-Bus. Sie verkünden, woran sie arbeiten, beanspruchen die Dateien, die sie bearbeiten, handarbeit sich gegenseitig und holt Events ab: Eine Sitzung, die in `session_wait` geparkt ist, weckt den Moment eines Landes die Werkzeuge mit einem Turn Hook, der Kontext injizieren kann (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi und OpenCode 2) erhalten die Meldung beim nächsten Zug, und Cursor oder Copilot lesen Sie den Bus durch die Session-Tools. Parallele Sitzungen kooperieren statt kollidieren. Mit `egc mesh serve` auf einem deiner Maschinen, oder einem NATS-Server, den du bereits ausführst, der Bus überquert auch Ihre anderen Maschinen, ohne dass wir Server haben: Was gesagt wird, ist versiegeltes Ende und eine Box bewegt, wiedergespielte oder geschmiedete wird fallen gelassen, während wer auch immer den Pfad beobachtet, wer immer noch sieht, mit wem die Maschine spricht, wann und wie viel, also verwende eine `wss://` Adresse (`tls://` für einen NATS Server) oder ein VPN in einem Netzwerk, dem du nicht vertraust. Die [Team Brain Guide](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps) zeigt fünf Setups für die Zentrale an.

### Wächter: Eine Sicherheitsebene vor jedem Kommando

Wächter prüft Befehle, bevor sie ausgeführt werden, aktiviert riskante Schreibvorgänge und schützt den Kontext vor Überlaufen im Hintergrund, ohne dass Sie irgendetwas aufrufen. Die Abdeckung hängt von der eigenen Hakenunterstützung jedes Tools ab; die [Sicherheitsprüfung](../../docs/security/SECURITY-ASSESSMENT.md#known-limitations) dokumentiert die Ausnahme. Wenn eine Aufgabe startet, gibt `orchestrate_task` auch den Code zurück, um den es bei der Aufgabe geht, durch eine lokale Grafik deines Projekts gefunden; siehe [Tokenoptimierung](../../docs/token-optimization.md).

### Token Crusher: Rauschen erreicht nie das Modell

Bevor die Shell-Ausgabe das Modell erreicht, komprimiert der Token Crusher Git-Logs, Test-Spam, installieren Sie Rauschen und gigantische JSON um bis zu 90 Prozent, während jeder Fehler und jede Warnung beachtet wird. Fragen Sie nach "Wie viel habe ich gespart?" in jeder Sprache und die Antwort kommt direkt von Ihrem lokalen Ledger.

---

## Schnellstart

Es gibt keinen zweiten Schritt. Öffnen Sie eines Ihrer KI-Tools und sprechen Sie einfach: "hi", "Let's continue", "remember this decision ", in jeder Sprache. Sessions verbinden sich, Speicher lädt und jeder geöffnete Tab weiß bereits, was die anderen tun.

Ein Live-Dashboard mit Agentenaktivität, Token und Kosten beginnt unmittelbar nach der Installation. explizite Kontrolle bevorzugen? Jeder Befehl ist in der [Installationsanleitung] dokumentiert (docs/installation.md): Sie werden wahrscheinlich nie eines eingeben müssen.

---

## Prompt-Bibliothek (optional)

Getrennt vom Motor und standardmäßig ausgeschaltet, liefert EGC auch eine Bibliothek, die von realen Engineering-Sitzungen geschrieben wurde: Sie erhalten Zugriff auf 61 Agenten, 232 Fähigkeiten und 77 Befehle plus 109 Regeln. Spezialisten, die Ihren Code einzeln überprüfen, Best Practice-Führer für jede Sprache und jede Situation Verknüpfungen, die eine ganze Reihe von Aufgaben ausführen, und Stilregeln, die Ihren Code konsistent halten. Fügen Sie es zu jedem erkannten Werkzeug mit `egc install --prompt-library` oder einem Werkzeug mit `egc install --target <tool> --profile full` hinzu. Überspringen und der Motor funktioniert genau dasselbe.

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
