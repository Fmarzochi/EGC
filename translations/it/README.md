<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · **Italiano** · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - Dare ad ogni agente AI lo stesso cervello

**Un motore locale che fornisce 29 strumenti di codifica AI sulla tua macchina la stessa memoria, le stesse guardie e lo stesso contesto, in ogni sessione.**

[Install](#install) · [Come funziona](#how-it-works) · [Libreria pronta](#prompt-library-optional) · [Docs](#documentation)

</div>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-fmarzochi-egc-06dd6e7d/badge.svg)](https://www.tensorblock.co/mcp/servers/github-fmarzochi-egc-06dd6e7d)


---

Ogni strumento di codifica AI parte da zero. Cursore non sa cosa hai deciso in Claude Code un'ora fa. Un secondo terminale non sa cosa stia modificando il primo. Ogni strumento esegue qualsiasi comando scrive, e legge ogni riga di rumore che una build stampa.

EGC fissa i quattro con una installazione. Mantiene una memoria crittografata dei vostri progetti che ogni strumento supportato legge e scrive, un controllo di sicurezza davanti ai comandi eseguiti dagli strumenti, un filtro che comprime l'output rumoroso prima che raggiunga il modello, e un bus live che permette alle sessioni aperte di vedersi a vicenda.

Tutto rimane sulla tua macchina: `~/.egc`, crittografato con AES-256-GCM, mantenuto per progetto e per ramo, mai impegnato nel tuo repository. Lascia la macchina solo se accende: il Team Brain sigilla lo stato con la chiave della tua squadra prima che raggiunga un git remoto della tua, e la Sessione Mesh attraverso le macchine sigilla ciò che porta fine per finire sulla sua strada verso un centro del vostro, mentre chi guarda il sentiero vede ancora quale macchina parla con cui, quando e quanto, quindi usa un indirizzo `wss://` attraverso una rete di cui non ti fidi ([cosa viaggia e cosa resta](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Funziona nativamente con Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere e Vertex AI, più OpenRouter per Qwen3, Llama 4 e altro ancora.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## Installa

```bash
npm install -g @egchq/egc && egc install
```

`egc install` rileva gli strumenti che hai, prepara i due server MCP locali, scrive il protocollo di memoria che ogni agente legge, registra i due server MCP locali in ciascuno di essi e installa il Token Crusher. In un terminale interattivo si pone una domanda, se si desidera anche la [Libreria Prompt opzionale](#prompt-library-optional); il valore predefinito è no.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

Allora apri uno qualsiasi dei tuoi strumenti e lavori come al solito: "ricorda questa decisione", "che cosa abbiamo deciso di auth?", in qualsiasi lingua. Non c'è alcun comando da imparare. Un cruscotto locale con attività, token e costi inizia con l'installazione.

[Guida completa all'installazione](../../docs/installation.md) · [Quali strumenti ottengono cosa](../../docs/spec/integration-tiers.md)

---

## Come funziona

### Memoria Condivisa

Decisioni, contesto del progetto, memoria di lavoro e lezioni apprese sono catturati mentre si lavora e tornare in qualsiasi altro strumento, terminale o IDE che si apre sullo stesso progetto. La memoria è portata per progetto e per ramo, e due checkout di un repository che il nome dello stesso telecomando sono un progetto.

[Memory interchange spec](../../docs/spec/agent-memory-interchange.md)

#### Cervello Di Squadra (Opzionale)

Per mantenere la memoria al passo attraverso le proprie macchine, puntare EGC a un telecomando git: un repository su un host git, o una macchina a casa dove `egc team host` fa la cassaforte in un solo passo. Lo stato è sigillato con una chiave di squadra prima che lasci la macchina, nessun nostro server è coinvolto, e una chiave che non apre nessuno dei file di stato già sul telecomando pushes nulla (un remoto vuoto prende la prima chiave). Con `egc mesh serve` su una macchina, il bus di sessione attraversa anche gli altri.

```bash
egc team host # sulla macchina che mantiene la cassaforte
egc team invitano # lì, quando un'altra macchina del vostro unisci; su di esso: egc team join
egc team sync # a mano; sessioni anche sincronizzare da soli
```

[Team Brain guide](../../docs/TEAM-BRAIN.md)

### Sessione Mesh

Due schede Cursore, un terminale Codice Claude e una sessione Codex condividono un bus live. Essi annunciano ciò su cui lavorano, rivendicano i file che modificano e lavorano a mano gli uni agli altri; una sessione parcheggiata in `session_wait` risveglia il momento delle terre di un evento. Strumenti con un gancio girevole (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi e OpenCode 2) ottenere l'avviso al loro turno successivo; gli altri leggono il bus attraverso gli strumenti di sessione in cui il loro supporto MCP consente, e i [livelli di integrazione](../../docs/spec/integration-tiers.md) dicono quale.

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Sessione Mesh nella guida Cervello di squadra](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Guardiano

Il guardiano controlla un comando prima che funzioni, rifiuta quelli distruttivi, cancelli che rischiano scrive e mantiene il contesto da traboccare, sullo sfondo. La copertura segue il supporto del gancio di ogni strumento: la maggior parte degli strumenti danno a Guardian un gancio davanti ad ogni comando, alcuni non esporre ancora, e i [livelli di integrazione](../../docs/spec/integration-tiers.md) dicono quale.

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[Valutazione della sicurezza](../../docs/security/SECURITY-ASSESSMENT.md)

### Token Crusher

Prima che l'uscita della shell raggiunga il modello, il Token Crusher comprime git log, test eseguiti, installare rumore e grande JSON fino al 90 per cento e mantiene ogni errore e avvertimento. `egc gain` legge il salvataggio dal tuo registro locale.

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[Ottimizzazione del token](../../docs/token-optimization.md)

---

## Chiedi Libreria (Opzionale)

Separato dal motore e spento per impostazione predefinita, EGC fornisce anche una libreria scritta da sessioni di ingegneria reale: si ottiene l'accesso a 61 agenti, 232 abilità, e 77 comandi, più 109 regole. Revisori che leggono il tuo codice da soli, guide per lingua e situazione, scorciatoie che eseguono una sequenza di attività e regole di stile che mantengono il codice coerente. Aggiungilo ad ogni strumento rilevato con `egc install --prompt-library`, o a uno strumento con `egc install --target <tool> --profile full`. Senza di esso il motore funziona esattamente lo stesso.

[Avverte la libreria nella guida all'installazione](../../docs/installation.md#3-full-profile)

---

## Documentazione

- [Installation](../../docs/installation.md)
- [Livelli di integrazione: ciò che ognuno dei 29 strumenti ottiene](../../docs/spec/integration-tiers.md)
- [Team Brain: memoria e tempo reale attraverso le tue macchine](../../docs/TEAM-BRAIN.md)
- [Valutazione della sicurezza](../../docs/security/SECURITY-ASSESSMENT.md)
- [Ottimizzazione del token](../../docs/token-optimization.md)
- [Visione e roadmap](../../docs/VISION.md) · [Changelog](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · **Italiano** · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## EGC Di Sostegno

EGC è costruito da un unico sviluppatore, mantenuto all'aperto e libero. Il motore è Apache-2. e rimane gratis: se EGC offre qualcosa di pagato, sarà uno strato di squadra sopra di esso, mai la memoria sulla vostra macchina.

- **[Website](https://fmarzochi.github.io/EGCSite)**: documenti completi, panoramica delle funzionalità e demo live
- **[Vision](../../docs/VISION.md)**: dove sta andando EGC e cosa rimane gratis
- **[Unisciti a Discord](https://discord.gg/FmXbgUmdmM)**: fai domande, condividi il feedback
- **[Sponsor su GitHub](https://github.com/sponsors/Fmarzochi)**: qualsiasi importo
- **[Dona tramite PayPal](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: nessun account GitHub necessario
- **Star il repository**: aiuta gli altri sviluppatori a trovarlo
- **[Contribute](../../.github/CONTRIBUTING.md)**: agenti, abilità, comandi, correzioni di bug, documenti
- **Condividi**: se EGC cambia come lavori, dica a qualcuno

### Sponsor

Il sostegno della comunità mantiene questo progetto vivo e indipendente.

#### Partner Strumenti

Strumenti di codifica AI che si integrano nativamente con EGC. I partner ottengono il posizionamento del logo su tutti i README ed EGCSite.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### Sponsor annuali · _Sii il primo sponsor._

---

#### Sostenitori

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a>

#### Sponsor mensili · _essere il primo_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
