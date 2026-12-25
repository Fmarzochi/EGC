<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · **العربية** · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - منح كل عامل ذكاء الذكاء نفس الدماغ

**محرك محلي واحد يعطي أدوات برمجة الذكاء الاصطناعي الـ 29 على جهازك نفس الذاكرة، نفس الحرس والسكك الحديدية ونفس السياق في كل دورة**\*

[Install](#install) · [كيف تعمل](#how-it-works· [مكتبة فورية](#prompt-library-optional· [Docs](#documentation)

</div>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-fmarzochi-egc-06dd6e7d/badge.svg)](https://www.tensorblock.co/mcp/servers/github-fmarzochi-egc-06dd6e7d)


---

كل أداة برمجة الذكاء الاصطناعي تبدأ من الصفر. المؤشر لا يعرف ما قررته في "كلود" قبل ساعة. ولا يعرف المحطة الطرفية الثانية ما هو المحرر الأول. وتدير كل أداة أي أمر تكتبه، وتقرأ كل سطر من الضوضاء مطبوعات البناء.

ويقوم مكتب إدارة الموارد البشرية بإصلاح الأربعة بتثبيت واحد. يحافظ على ذاكرة مشفرة واحدة لمشاريعك التي تقوم كل أداة مدعومة بقراءتها وكتابتها، تحقق من الأمان أمام الأوامر الخاصة بك يتم تشغيلها، عامل تصفية يضغط على المخرجات الضوئية قبل أن يصل إلى النموذج، وحافلة حية تتيح للجلسات المفتوحة رؤية بعضها البعض.

كل شيء يبقى على جهازك: '~/.egc'، مشفرة باستخدام AES-256-GCM، محتفظ به لكل مشروع وكل فرع، لا يلتزم أبدا بمستودعك. لا تترك الآلة إلا إذا قمت بتشغيل ما يلي: يختم عقل الفريق الحالة بمفتاح فريقك قبل أن يصل إلى بوابة بعيداً من الخاص بك، ودورة الشبكة عبر الآلات تختم ما تحمله حتى تنتهي في طريقها إلى نقطة مركزية بالنسبة لك، بينما من يراقب المسار مازال يرى أي آلة تتحدث معها، ومتى وكم تتحدث، لذلك استخدم عنوان 'wss://' عبر شبكة لا تثق بها ([ما يسافر وما يبقى](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). يعمل مع كلاود, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere, and Vertex AI, بالإضافة إلى OpenRouter لـ Qwen3, Llama 4, وغيرها.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## تثبيت

```bash
npm install -g @egchq/egc && egc install
```

\`egc install' يكشف الأدوات التي لديك، ويعد خوادمي MCP المحليين، ويكتب بروتوكول الذاكرة لكل وكيل يقرأ، يسجل خواديم MCP المحلية في كل واحد منها ويثبِّت الكشوف الرمزية (Token Crusher). في المحطة الطرفية التفاعلية تسأل سؤالاً واحداً، هل تريد أيضًا [المكتبة الفورية] الاختيارية(#prompt-library-optional)؛ الافتراضي هو لا.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

ثم افتح أياً من أدواتك وعملت كالمعتاد: "تذكر هذا القرار"، "ماذا قررنا بشأن الكتابة؟"، بأي لغة. لا يوجد أمر للتعلم. لوحة تحكم محلية مع النشاط، الرموز المميزة والتكاليف تبدأ بالتثبيت.

[دليل التثبيت الكامل](../../docs/installation.md) · [أي الأدوات تحصل على ما](../../docs/spec/integration-tiers.md)

---

## كيف يعمل

### الذاكرة المشتركة

القرارات وسياق المشروع والذاكرة العملية والدروس المستفادة يتم استخلاصها أثناء العمل والعودة إلى أي أداة أخرى، محطة طرفية أو IDE تفتح على نفس المشروع. ويتم تحديد نطاق الذاكرة لكل مشروع ولكل فرع، وهناك عمليتان تدقيقيقيتان لمستودع يُطلق على نفس الاسم البعيد هما مشروع واحد.

[عرض تبادل الذاكرة](../../docs/spec/agent-memory-interchange.md)

#### عقل الفريق (اختياري)

للحفاظ على الذاكرة في خطوة عبر الآلات الخاصة بك، حدد EGC عند جهاز التحكم عن بعد يمكنك التحكم: مستودع على مضيف git ، أو آلة في المنزل حيث يقوم "مضيف فريق بيجك" بإعداد الخزان في خطوة واحدة. تكون الدولة مختومة بمفتاح فريق قبل أن تغادر الآلة، ولا يوجد خادوم خاص بنا. المفتاح الذي يفتح أي ملف من ملفات الولاية بالفعل على بعد لا يدفع شيئا (جهاز بعيد فارغ يأخذ المفتاح الأول). ومع "خدمة شبكة بيجك" على آلة واحدة، تعبر حافلة الجلسة إلى الآلات الأخرى أيضا.

```bash
فريق البيض المضيف # على الآلة التي تحتفظ بالخزن
فريق البيض دعوة # هناك، عندما تدخل آلة أخرى من آلتك؛ على: فريق البيض انضم إلى
فريق بيك المزامنة # باليد؛ الجلسات أيضا مزامنة بنفسها
```

[دليل دماغ الفريق](../../docs/TEAM-BRAIN.md)

### شبكة الجلسة

يشترك اثنان من علامات تبويب المؤشر، محطة كلود للبرمجة و جلسة لشفرة حافلة حية واحدة. إنهم يعلنون ما يعملون عليه، ويطالبون بالملفات التي يقومون بتحريرها والأعمال اليدوية لبعضهم البعض؛ جلسة متوقفة في "session_wait" تستيقظ لحظة وقوع حدث ما. الأدوات مع ربط دوري (الكود البرمجي، مضاد الجاذبية، الكود (Tra)، Amp، Kiro, Droid، Pi و OpenCode 2) تحصل على الإشعار في دورتها التالية؛ يقرأ الآخرون الحافلة من خلال أدوات الجلسة حيث يسمح لهم دعم MCP ، و [مستويات التكامل] (docs/spec/integration-tiers.md) يقولون أيهما.

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[شبكة الجلسة في دليل دماغ الفريق](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### الحارس

ويتحقق الحارس من أمر ما قبل تشغيله، ويرفض الأوامر المدمرة، ويفتح الباب للمخاطر ويمنع السياق من الإفراط، في الخلفية. التغطية تتبع دعم ربط كل أداة: معظم الأدوات تعطي الغارديان وصلة أمام كل أمر، قلة لا تكشف عن شيء حتى الآن، و [مستويات التكامل] (docs/spec/integration-tiers.md) تقول أي.

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[تقييم الأمن] (docs/security/SECURITY-ASSESSMENT.md)

### كريستر رمزي

قبل أن يصل إخراج القذيفة إلى النموذج، تضغط قشور القذيفة المميزة على سجلات git ، اختبار التشغيل، قم بتثبيت الضوضاء وكبير JSON بنسبة تصل إلى 90 في المائة وحافظ على كل خطأ وتحذير. "الحصول على البيئة" يقرأ التوفير من دفتر الأستاذ المحلي الخاص بك.

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[تحسين الرمز المميز](../../docs/token-optimization.md)

---

## المكتبة الفورية (اختياري)

بمعزل عن المحرك وإيقافه بشكل افتراضي، تشحن أيضا مكتبة مكتوبة من جلسات الهندسة الحقيقية: يمكنك الوصول إلى 61 وكيلا، 232 مهارة و 77 أمر بالإضافة إلى 109 قواعد. مراجعين الذين يقرأون تعليماتك البرمجية بمفردهم، يوجهون في كل لغة وموقف، الاختصارات التي تشغل سلسلة من المهام، وقواعد النمط التي تحافظ على اتساق التعليمة البرمجية. أضفه إلى كل أداة تم اكتشافها مع `egc install --prompt-library'، أو إلى أداة واحدة مع `egc install --target <tool> --كامل الملف الشخصي. فبدون ذلك يعمل المحرك نفسه تماما.

[فتح المكتبة في دليل التثبيت](../../docs/installation.md#3-full-profile)

---

## الوثائق

- [Installation](../../docs/installation.md)
- [مستويات التكامل: ما تحصل عليه كل أداة من الأدوات الـ 29] (docs/spec/integration-tiers.md)
- [دماغ الفريق: الذاكرة والوقت الحقيقي عبر الآلات الخاصة بك](../../docs/TEAM-BRAIN.md)
- [تقييم الأمن] (docs/security/SECURITY-ASSESSMENT.md)
- [تحسين الرمز المميز](../../docs/token-optimization.md)
- [رؤية وخريطة طريق](../../docs/VISION.md) · [Changelog](CHANGELOG.md)

---

🌐 [English](../../README.md) · **العربية** · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## دعم EGC

يتم بناء EGC من قبل مطور واحد، يتم الحفاظ عليه في إطار مفتوح ومجاني. المحرك هو Apache-2. والبقاء مجاناً: إذا كانت EGC تقدم شيئًا مدفوعًا، ستكون طبقة فريق فوقها، لن تكون الذاكرة على جهازك.

- **[Website](https://fmarzochi.github.io/EGCSite)**: المستندات الكاملة، استعراض الميزات، العرض التجريبي الحي
- **[Vision](../../docs/VISION.md)**: إلى أين تذهب EGC وما تبقى مجانا
- **[انضم إلى ديسكورد](https://discord.gg/FmXbgUmdmM)**: طرح أسئلة، شارك الملاحظات
- **[راعي على GitHub](https://github.com/sponsors/Fmarzochi)**: أي مبلغ
- **[تبرع عبر PayPal](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: لا حاجة إلى حساب GitHub
- **نجم المستودع**: يساعد المطورين الآخرين على العثور عليه
- **[Contribute](../../.github/CONTRIBUTING.md)**: الوكلاء، المهارات، الأوامر، إصلاحات الشوائب، مستندات
- **مشاركة**: إذا غيرت EGC طريقة عملك، أخبر شخصا ما

### الراعيون

ويبقي الدعم المقدم من المجتمع هذا المشروع حيا ومستقلا.

#### شركاء الأدوات

أدوات برمجة الذكاء الاصطناعي التي تدمج محلياً مع EGC. يحصل الشركاء على وضع الشعار عبر جميع READMEs و EGCSite.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### الجهات الراعية السنوية · - كن أول جهة راعية سنوية._

---

#### الداعمون

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a>

#### الرعاية الشهرية · _كن أول _

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
