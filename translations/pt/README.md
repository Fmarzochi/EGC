<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · **Português (Brasil)** · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - Dê o Mesmo Cérebro a Todos os Seus Agentes de IA

**Um mecanismo local que dá a 29 ferramentas de codificação IA em sua máquina a mesma memória, os mesmos guardas e o mesmo contexto, em cada sessão.**

[Instalação](#install) · [Como funciona](#how-it-works) · [Biblioteca de Prompts](#prompt-library-optional) · [Documentação](#documentation)

</div>

---

Toda ferramenta de programação de IA começa a partir de zero. O cursor não sabe o que você decidiu no Claude Code há uma hora. Um segundo terminal não sabe o que é o primeiro a editar. Cada ferramenta executa qualquer comando que escreva e lê cada linha de ruído que uma compilação imprime.

O EGC corrige os quatro com uma instalação. Ela mantém uma memória criptografada de seus projetos que todas as ferramentas são lidas e escritas por cada ferramenta suportada, uma verificação de segurança na frente dos comandos que suas ferramentas executam, um filtro que compõe a saída barulhenta antes que ela atinja o modelo, e um ônibus ao vivo que permite que vocês se vejam sessões abertas.

Tudo permanece no seu computador: `~/.egc`, criptografado com AES-256-GCM, mantido por projeto e por ramo, nunca comprometido com o seu repositório. Ele deixa a máquina somente se você virar isso: o Team Brain sela o estado com sua chave de equipe antes que ela chegue a um controle remoto git e a malha da sessão através de máquinas sela o que ele continua acabando a caminho de um centro de suas, enquanto quem vigia o caminho ainda vê qual máquina fala com quem, quando e quanto, então use um endereço `wss://` através de uma rede em que você não confia ([o que viaja e o que fica](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Funciona nativamente com Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere e Vertex AI, além do OpenRouter para Qwen3, Llama 4 e mais.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## Instalação

```bash
npm install -g @egchq/egc && egc install
```

`egc install` detecta as ferramentas que você tem, preparando os dois servidores MCP locais, escreve o protocolo de memória que cada agente lê, registra os dois servidores MCP locais em cada um deles e instala o Token Crusher. Em um terminal interativo, ele faz uma pergunta, se você também quer o opcional [Prompt Library](#prompt-library-optional); o padrão é não.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

Em seguida, abra suas ferramentas e trabalhe como de costume: "lembre-se dessa decisão", "o que decidimos sobre autor?", em qualquer língua. Não há nenhum comando para aprender. Um painel local com atividade, tokens e custos começa com a instalação.

[Guia completo de instalação](../../docs/installation.md) · [Quais ferramentas conseguem o quê](../../docs/spec/integration-tiers.md)

---

## Como funciona

### Memória compartilhada

Decisões, contexto do projeto, memória de trabalho e lições aprendidas são capturadas à medida que você trabalha e voltam em qualquer outra ferramenta, terminal ou IDE que você abre no mesmo projeto. A memória é escopo por projeto e por branch, e dois checkouts de um repositório que nomeia o mesmo controle remoto são um projeto.

[Espectro de troca de memória](../../docs/spec/agent-memory-interchange.md)

#### Time Brain (opcional)

Para manter a memória em um passo entre suas próprias máquinas, aponte o EGC em um controle remoto que você controla: um repositório em um host git, ou uma máquina em casa onde `a equipe de ovos host` faz o cofre em um passo. O Estado está selado com uma chave de equipe antes de sair da máquina, nenhum servidor nosso está envolvido. e uma chave que não abre nenhum dos arquivos de estado já existentes no remote pushes nada (um controle remoto vazio pega a primeira chave). Com uma malha de egc servir" em uma máquina, o ônibus de sessão cruza para os outros também.

```bash
a equipe de egc hospeda # na máquina que mantém a equipe de cofre
egc convite # lá, quando outra máquina da sua se junta; sobre isso: a equipe egc junta-se a
a sincronização da equipe egc sessões também sincronizadas sozinhas
```

[Guia do time Brain](../../docs/TEAM-BRAIN.md)

### Malha da Sessão

Abas de duas cursoras, um terminal de Claude Code e uma sessão do Codex compartilham um ônibus ao vivo. Anunciam o que trabalham, reivindicam os arquivos que editam e trabalham uns com os outros; uma sessão estacionada em `session_wait` acorda o momento em que um evento cai. Ferramentas com um gancho de virada (Claude Code, Antigraity, Codex, Trae, Amp, Kiro, Droid, Pi e OpenCode 2) recebem o aviso no próximo turno; os outros leem o ônibus através das ferramentas de sessão onde o suporte do seu MCP permite, e os [níveis de integração](../../docs/spec/integration-tiers.md) dizem quem.

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Malha da sessão no guia do Cérebro](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Responsável

O Guardião verifica um comando antes que ele corra, recusa os destrutivos, corre risco de escrever e evita que o contexto transborde, em segundo plano. Cobertura segue suporte de gancho de cada ferramenta: a maioria das ferramentas dão um gancho ao Guardião na frente de cada comando, alguns ainda não expõem nenhum, e os [níveis de integração](../../docs/spec/integration-tiers.md) dizem qual.

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[Avaliação de segurança](../../docs/security/SECURITY-ASSESSMENT.md)

### Triturador de Fichas

Antes que a saída do shell chegue ao modelo, o Token Crusher compõe logs git, execução de testes, instalar o ruído e um grande JSON em até 90 por cento e mantém todos os erros e avisos. `ganho de egc` lê a economia no seu livro razão local.

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[otimização de token](../../docs/token-optimization.md)

---

## Biblioteca de Sugestões (opcional)

Separar do motor e fora por padrão, o EGC também publica uma biblioteca escrita de sessões de verdadeira engenharia: você tem acesso a 61 agentes, 232 habilidades e 77 comandos, mais 109 regras. Revisores que leiam seu código sozinhos, guias por idioma e situação, atalhos que executam uma sequência de tarefas, e regras de estilo que mantêm o código consistente. Adicione-a a cada ferramenta detectada com `egc install --prompt-library`, ou a uma ferramenta com `egc install --target <tool> --profile full`. Sem isso, o motor funciona exactamente da mesma maneira.

[Biblioteca de Sugestões no guia de instalação](../../docs/installation.md#3-full-profile)

---

## Documentação

- [Installation](../../docs/installation.md)
- [Níveis de integração: quanto cada uma das 29 ferramentas ganha](../../docs/spec/integration-tiers.md)
- [Time Brain: memória e tempo real nas suas máquinas](../../docs/TEAM-BRAIN.md)
- [Avaliação de segurança](../../docs/security/SECURITY-ASSESSMENT.md)
- [otimização de token](../../docs/token-optimization.md)
- [Visão e planejamento](../../docs/VISION.md) · [Changelog](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · **Português (Brasil)** · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## Apoie o EGC

O EGC é desenvolvido por um único desenvolvedor, mantido de forma aberta e gratuito. O motor é Apache-2. e continua livre: se o EGC oferecer algo pago, será uma camada de equipe em cima dela, nunca a memória na sua máquina.

- **[Website](https://fmarzochi.github.io/EGCSite)**: documentação completa, análise de recursos e demonstração ao vivo
- **[Vision](../../docs/VISION.md)**: para onde o EGC está e o que permanece livre
- **[Entre no Discord](https://discord.gg/FmXbgUmdmM)**: faça perguntas, compartilhe comentários
- **[Patrocine no GitHub](https://github.com/sponsors/Fmarzochi)**: qualquer valor ajuda
- **[Doe pelo PayPal](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: sem necessidade de conta no GitHub
- **Marque o repositório com estrela**: ajuda outros desenvolvedores a encontrá-lo
- **[Contribua](../../.github/CONTRIBUTING.md)**: agentes, skills, comandos, correções de bugs, documentação
- **Compartilhe**: se o EGC mudou sua forma de trabalhar, conte para alguém

### Apoiadores

O apoio da comunidade mantém este projeto vivo e independente.

#### Parceiros de ferramentas

Ferramentas de programação com IA que se integram nativamente com o EGC. Os parceiros recebem espaço para logo em todos os READMEs e no EGCSite.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### Patrocinadores anuais · _Seja o primeiro patrocinador anual._

---

#### Patrocinadores

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a>

#### Patrocinadores mensais · _seja o primeiro_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
