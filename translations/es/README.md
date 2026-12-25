<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · **Español** · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - Dar a cada agente de IA el mismo cerebro

**Un motor local que proporciona a las 29 herramientas de codificación IA de tu máquina la misma memoria, las mismas guardrails y el mismo contexto, en cada sesión.**

[Install](#install) · [Cómo funciona](#how-it-works) · [Biblioteca Prompt](#prompt-library-optional) · [Docs](#documentation)

</div>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-fmarzochi-egc-06dd6e7d/badge.svg)](https://www.tensorblock.co/mcp/servers/github-fmarzochi-egc-06dd6e7d)


---

Cada herramienta de codificación de IA parte de cero. El cursor no sabe lo que usted decidió en Claude Code hace una hora. Un segundo terminal no sabe lo que está editando el primero. Cada herramienta ejecuta cualquier comando que escriba, y lee cada línea de ruido que una compilación imprime.

EGC corrige los cuatro con una instalación. Mantiene una memoria cifrada de sus proyectos que todas las herramientas soportadas leen y escriben, una comprobación de seguridad frente a los comandos que ejecutan sus herramientas, un filtro que comprime la salida ruidosa antes de que llegue al modelo, y un bus en vivo que permite que sus sesiones abiertas se vean entre sí.

Todo permanece en su máquina: `~/.egc`, cifrado con AES-256-GCM, mantenido por proyecto y por sucursal, nunca comprometido con su repositorio. Abandona la máquina sólo si activas eso: el cerebro del equipo sella el estado con la llave de tu equipo antes de que alcance una git remota propia y la Mesh de la Sesión a través de las máquinas sella lo que lleva el fin a su fin en su camino a un centro de la tuya, mientras que quien observa el camino todavía ve qué máquina habla con la cual, cuándo y cuánto, así que usa una dirección `wss://` a través de una red en la que no confías ([qué viaja y qué permanece](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Funciona nativamente con Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere y Vertex AI, más OpenRouter para Qwen3, Lama 4, y más.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## Instalar

```bash
npm install -g @egchq/egc && egc install
```

`egc install` detecta las herramientas que tienes, prepara los dos servidores MCP locales, escribe el protocolo de memoria que lee cada agente, registra los dos servidores MCP locales en cada uno de ellos e instala el Crusher de Token. En un terminal interactivo se hace una pregunta, si también quieres la [Biblioteca de Prompt](#prompt-library-optional); el valor por defecto es no.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

Entonces abra cualquiera de sus herramientas y trabaje como de costumbre: "recuerde esta decisión", "¿qué decidimos acerca de la autenticidad?", en cualquier idioma. No hay comando que aprender. Un tablero local con actividad, tokens y costos comienza con la instalación.

[Guía completa de instalación](../../docs/installation.md) · [Qué herramientas obtienen qué] (docs/spec/integration-tiers.md)

---

## Cómo funciona

### Memoria compartida

Decisiones, contexto de proyecto, memoria de trabajo y lecciones aprendidas se capturan a medida que trabajas y vuelven a cualquier otra herramienta, o IDE que abre en el mismo proyecto. La memoria tiene un ámbito por proyecto y por rama, y dos salidas de un repositorio que nombre el mismo remoto son un proyecto.

[Intercambio de memoria](../../docs/spec/agent-memory-interchange.md)

#### Cerebro de Equipo (opcional)

Para mantener la memoria en paso a través de sus propias máquinas, apunte EGC a un mando remoto git que controles: un repositorio en un host git, o una máquina en casa donde `egc team host` hace la bóveda en un paso. El estado está sellado con una clave de equipo antes de que salga de la máquina, ningún servidor del nuestro está implicado, y una clave que no abre ninguno de los archivos de estado ya en el control remoto no emite nada (un remoto vacío toma la primera clave). Con `egc mesh serve` en una máquina, el bus de sesión también cruza a los demás.

```bash
egc team host # en la máquina que mantiene la bóveda
egc team invite # allí, cuando otra máquina suya se une; en él: egc team join
egc team sync # by hand; sesiones también sincronizadas por sí mismas
```

[Guía del Cerebro del Equipo](../../docs/TEAM-BRAIN.md)

### Mesh de la sesión

Dos pestañas Cursor, un terminal Claude Code y una sesión Codex comparten un bus en vivo. Anuncian en qué trabajan, reclaman los archivos que editan y trabajan a mano unos a otros; una sesión aparcada en `session_wait` despierta el momento en que un evento llega. Herramientas con un enganche (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi y OpenCode 2) reciben el aviso en su próximo turno; los demás leen el bus a través de las herramientas de sesión donde su soporte MCP lo permite, y los [niveles de integración](../../docs/spec/integration-tiers.md) dicen cuándo.

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Mesh de la sesión en la guía del cerebro del equipo](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Guardián

El guardián comprueba un comando antes de que funcione, rechaza los destructivos, compuertas escritas arriesgadas y evita que el contexto se desborde, en segundo plano. La cobertura sigue el soporte de cada gancho de cada herramienta: la mayoría de las herramientas dan a Guardian un gancho delante de cada comando, unos pocos exponen ninguno todavía, y los [niveles de integración](../../docs/spec/integration-tiers.md) dicen cuál.

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[Evaluación de seguridad](../../docs/security/SECURITY-ASSESSMENT.md)

### Triturador de Token

Antes de que la salida del shell alcance el modelo, el triturador de Token comprime git logs, prueba se ejecuta, instalar ruido y un gran JSON de hasta un 90 por ciento y mantiene todos los errores y advertencias. `egc gain` lee el guardado de tu contador local.

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[Optimización del token](../../docs/token-optimization.md)

---

## Biblioteca de Prompt (opcional)

Separado del motor y apagado de forma predeterminada, EGC también envía una biblioteca escrita de sesiones de ingeniería real: usted tiene acceso a 61 agentes, 232 habilidades, y 77 comandos, más 109 reglas. Revisores que leen su código por su cuenta, guías por idioma y situación, atajos que ejecutan una secuencia de tareas, y reglas de estilo que mantienen el código consistente. Agregue a cada herramienta detectada con `egc install --prompt-library`, o a una herramienta con `egc install --target <tool> --profile full`. Sin él, el motor funciona exactamente igual.

[Biblioteca de anuncios en la guía de instalación](../../docs/installation.md#3-full-profile)

---

## Documentación

- [Installation](../../docs/installation.md)
- [Niveles de integración: lo que obtiene cada una de las 29 herramientas](../../docs/spec/integration-tiers.md)
- [Explosión del equipo: memoria y tiempo real en tus máquinas](../../docs/TEAM-BRAIN.md)
- [Evaluación de seguridad](../../docs/security/SECURITY-ASSESSMENT.md)
- [Optimización del token](../../docs/token-optimization.md)
- [Visión y mapa de ruta](../../docs/VISION.md) · [Changelog](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · **Español** · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## Soporte EGC

EGC es construido por un desarrollador, mantenido en abierto, y libre. El motor es Apache-2. y permanece gratis: si alguna vez el EGC ofrece algo pagado, será una capa de equipo encima de ella, nunca la memoria de su máquina.

- **[Website](https://fmarzochi.github.io/EGCSite)**: documentos completos, resumen de características y demo en vivo
- **[Vision](../../docs/VISION.md)**: adónde va EGC y qué permanece libre
- **[Únete al Discord](https://discord.gg/FmXbgUmdmM)**: haz preguntas, comparte comentarios
- **[Patrocinador en GitHub](https://github.com/sponsors/Fmarzochi)**: cualquier cantidad
- **[Donar a través de PayPal](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: no se necesita una cuenta de GitHub
- **Destaca el repositorio**: ayuda a otros desarrolladores a encontrarlo
- **[Contribute](../../.github/CONTRIBUTING.md)**: agentes, habilidades, comandos, correcciones de errores, documentos
- **Compartir**: si el EGC cambió cómo trabajas, cuéntale a alguien

### Patrocinadores

El apoyo de la comunidad mantiene vivo e independiente este proyecto.

#### Socios de herramienta

Herramientas de codificación de IA que se integran nativamente con EGC. Los socios obtienen la colocación del logotipo a través de todos los README y EGCSite.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### Patrocinadores Anuales · _Sé el primer patrocinador anual._

---

#### Respaldos

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a>

#### Patrocinadores mensuales · _ser el primero_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
