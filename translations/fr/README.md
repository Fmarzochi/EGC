<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · **Français** · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - Donnez le même cerveau à chaque agent IA

**Un moteur local qui donne aux 29 outils de codage AI sur votre machine la même mémoire, les mêmes gardes et le même contexte, dans chaque session.**

[Install](#install) · [Comment ça marche](#how-it-works) · [Bibliothèque d'impulsion](#prompt-library-optional) · [Docs](#documentation)

</div>

---

Chaque outil de codage IA commence à partir de zéro. Curseur ne sait pas ce que vous avez décidé dans Claude Code il y a une heure. Un deuxième terminal ne sait pas ce que le premier est en train de modifier. Chaque outil exécute n'importe quelle commande qu'il écrit, et lit chaque ligne de bruit qu'une version imprimée.

EGC corrige les quatre avec une seule installation. Il garde une mémoire chiffrée de vos projets que chaque outil pris en charge lit et écrit, un contrôle de sécurité devant les commandes exécutées par vos outils, un filtre qui compresse les sorties bruyantes avant qu'elles n'atteignent le modèle, et un bus en direct qui permet à vos sessions ouvertes de se voir.

Tout reste sur votre machine : `~/.egc`, chiffré avec AES-256-GCM, conservé par projet et par branche, jamais validé dans votre référentiel. Il ne quitte la machine que si vous allumez cela : l'équipe Brain scelle l'état avec la clé de votre équipe avant qu'il n'atteigne une télécommande git de la vôtre, et le maillage de session à travers les machines scellent ce qu'il fait pour finir sur son chemin vers un centre de la vôtre, alors que celui qui regarde le chemin voit toujours à quelle machine parle à laquelle, quand et comment, alors utilisez une adresse `wss://` à travers un réseau auquel vous ne faites pas confiance ([ce qui voyage et ce qui reste](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Fonctionne nativement avec Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere et Vertex AI, plus OpenRouter pour Qwen3, Llama 4, et plus.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## Installer

```bash
npm install -g @egchq/egc && egc install
```

`egc install` détecte les outils que vous avez, prépare les deux serveurs MCP locaux, écrit le protocole mémoire que chaque agent lu, enregistre les deux serveurs MCP locaux dans chacun d'eux et installe le Token Crusher. Dans un terminal interactif, il pose une question, si vous voulez aussi l'option [bibliothèque d'impulsions](#prompt-library-optional); la valeur par défaut est non.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

Puis ouvrez l'un de vos outils et travaillez comme d'habitude : "souvenez-vous de cette décision", "qu'est-ce que nous avons décidé d'authentifier?", dans n'importe quelle langue. Il n'y a aucune commande à apprendre. Un tableau de bord local avec activité, jetons et coûts commence par l'installation.

[Guide d'installation complète](../../docs/installation.md) · [Quels outils obtiennent quoi](../../docs/spec/integration-tiers.md)

---

## Comment ça marche

### Mémoire partagée

Les décisions, le contexte du projet, la mémoire de travail et les leçons apprises sont capturées au fur et à mesure que vous travaillez et que vous revenez dans tout autre outil, vous ouvrez un terminal ou IDE sur le même projet. La mémoire est portée par projet et par succursale, et deux checkouts d'un référentiel qui nomment la même distante sont un projet.

[Spécification de l'échange de mémoire](../../docs/spec/agent-memory-interchange.md)

#### Cerveau de l'équipe (facultatif)

Pour garder la mémoire en étape sur vos propres machines, pointez EGC sur une télécommande git que vous contrôlez : un référentiel sur un hôte git, ou une machine à la maison où `egc team host` fait le coffre en une étape. L'état est scellé avec une clé d'équipe avant qu'il ne quitte la machine, aucun serveur de notre équipe n'est impliqué. et une clé qui n'ouvre aucun des fichiers d'état déjà sur la télécommande ne empile rien (une télécommande vide prend la première clé). Avec `egc mesh serve` sur une machine, le bus de session passe aux autres aussi.

```bash
egc équipe hôte # sur la machine qui maintient le coffre
egc d'invitation # là, quand une autre machine de votre machine se joigne; dessus: l'équipe egc rejoint
egc synchronisation # à la main ; sessions également synchroniser par elles-mêmes
```

[Team Brain guide](../../docs/TEAM-BRAIN.md)

### Mesure de session

Deux onglets Cursor, un terminal Claude Code et une session Codex partagent un bus en direct. Ils annoncent sur quoi ils travaillent, réclament les fichiers qu'ils modifient et travaillent les uns aux autres ; une session gardée dans `session_wait` réveille le moment où un événement arrive. Des outils avec un crochet de tour (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi et OpenCode 2) reçoivent la notification à leur prochain tour ; les autres lisent le bus à travers les outils de session où leur support MCP le permet, et les [niveaux d'intégration](../../docs/spec/integration-tiers.md) disent qui.

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Mesure de session dans le guide cerveau de l'équipe](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Gardien

Gardien vérifie une commande avant qu'elle ne s'exécute, refuse les destructeurs, porte les écritures risquées et empêche le contexte de se débrouiller, en arrière-plan. La couverture suit le support du crochet de chaque outil : la plupart des outils donnent un crochet Guardian devant chaque commande, quelques-uns n'en exposent pas encore un, et les [niveaux d'intégration] (docs/spec/integration-tiers.md) disent qui.

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[Évaluation de la sécurité](../../docs/security/SECURITY-ASSESSMENT.md)

### Broyeur de jetons

Avant que la sortie du shell n'atteigne le modèle, le broyeur de jeton compresse les logs git, les tests s'exécutent, installez le bruit et le gros JSON jusqu'à 90 % et garde toutes les erreurs et avertissements. `egc gain` lit la sauvegarde depuis votre livre local.

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[Optimisation des jetons](../../docs/token-optimization.md)

---

## Bibliothèque d'invitation (facultatif)

Séparé du moteur et du moteur par défaut, EGC expédie également une bibliothèque écrite à partir de véritables sessions d'ingénierie: vous avez accès à 61 agents, 232 compétences, et 77 commandes, plus 109 règles. Les réviseurs qui lisent votre code par langue et par situation qui exécutent une séquence de tâches, et des règles de style qui gardent la cohérence du code. Ajoutez-le à chaque outil détecté avec `egc install --prompt-library`, ou à un outil avec `egc install --target <tool> --profile full`. Sans elle, le moteur fonctionne exactement de la même façon.

[Inviter la bibliothèque dans le guide d'installation](../../docs/installation.md#3-full-profile)

---

## Documentation

- [Installation](../../docs/installation.md)
- [Niveaux d'intégration : ce que chacun des 29 outils reçoit] (docs/spec/integration-tiers.md)
- [Team Brain: mémoire et temps réel à travers vos machines](../../docs/TEAM-BRAIN.md)
- [Évaluation de la sécurité](../../docs/security/SECURITY-ASSESSMENT.md)
- [Optimisation des jetons](../../docs/token-optimization.md)
- [Vision et feuille de route](../../docs/VISION.md) · [Changelog](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · **Français** · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## Soutenir EGC

L'EGC est construit par un développeur, maintenu en ouvert, et gratuit. Le moteur est Apache-2. et reste gratuit : si EGC offre quelque chose de payé, ce sera une couche d'équipe, jamais la mémoire de votre machine.

- **[Website](https://fmarzochi.github.io/EGCSite)**: documentation complète, aperçu des fonctionnalités, et démo en direct
- **[Vision](../../docs/VISION.md)**: où va EGC, et ce qui reste gratuit
- **[Rejoignez Discord](https://discord.gg/FmXbgUmdmM)**: posez des questions, partagez vos commentaires
- **[Sponsor sur GitHub](https://github.com/sponsors/Fmarzochi)**: n'importe quel montant
- **[Faire un don via PayPal](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: aucun compte GitHub n'est nécessaire
- **Mettre en vedette le dépôt** : aide les autres développeurs à le trouver
- **[Contribute](../../.github/CONTRIBUTING.md)** : agents, compétences, commandes, corrections de bugs, docs
- **Partager** : si EGC a changé votre façon de travailler, dites-le à quelqu'un

### Sponsors

Le soutien de la communauté maintient ce projet vivant et indépendant.

#### Partenaires de l'outil

Outils de codage AI qui s'intègrent nativement à l'EGC. Les partenaires obtiennent un placement de logo dans tous les READMES et EGCSite.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### Sponsors annuels · _Soyez le premier sponsor annuel._

---

#### Carrières

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a>

#### Parrains mensuels · _être le premier_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
