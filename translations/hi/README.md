<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · **हिन्दी** · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - हर AI एजेंट को एक ही दिमाग़ दें

**एक लोकल इंजन जो आपकी मशीन पर मौजूद 29 AI कोडिंग टूल्स को हर सेशन में समान मेमोरी, समान गार्डरेल्स और समान संदर्भ देता है।**

[इंस्टॉल करें](#install) · [यह कैसे काम करता है](#how-it-works) · [प्रॉम्प्ट लाइब्रेरी](#prompt-library-optional) · [दस्तावेज़](#documentation)

</div>

---

हर AI कोडिंग टूल शून्य से शुरू होता है। Cursor को नहीं पता कि आपने एक घंटे पहले Claude Code में क्या तय किया था। दूसरे टर्मिनल को नहीं पता कि पहला क्या एडिट कर रहा है। प्रत्येक टूल अपनी बनाई हुई कोई भी कमांड चलाता है, और बिल्ड द्वारा प्रिंट की गई नॉइज़ की हर पंक्ति को पढ़ता है।

EGC केवल एक इंस्टॉल से इन चारों समस्याओं को ठीक करता है। यह आपके प्रोजेक्ट्स की एक एन्क्रिप्टेड मेमोरी रखता है जिसे हर समर्थित टूल पढ़ता और लिखता है, आपके टूल्स द्वारा चलाई जाने वाली कमांड्स से पहले एक सुरक्षा जांच, मॉडल तक पहुँचने से पहले नॉइज़ी आउटपुट को कंप्रेस करने वाला फ़िल्टर, और एक लाइव बस जो आपके ओपन सेशंस को एक-दूसरे को देखने की अनुमति देती है।

सब कुछ आपकी मशीन पर रहता है: `~/.egc`, AES-256-GCM के साथ एन्क्रिप्टेड, प्रति प्रोजेक्ट और प्रति ब्रांच सुरक्षित, आपकी रिपॉजिटरी में कभी कमिट नहीं किया जाता। यह मशीन से केवल तभी बाहर जाता है जब आप उसे ऑन करते हैं: Team Brain आपके खुद के git रिमोट तक पहुँचने से पहले आपकी टीम की कुंजी से स्टेट को सील करता है, और मशीनों के बीच Session Mesh आपके किसी केंद्रीय सिस्टम के रास्ते में एंड-टू-एंड डेटा को सील करता है, जबकि नेटवर्क देखने वाला कोई भी व्यक्ति यह देख सकता है कि कौन सी मशीन किससे, कब और कितनी बात कर रही है, इसलिए जिस नेटवर्क पर आप भरोसा नहीं करते हैं उस पर `wss://` एड्रेस का उपयोग करें ([क्या ट्रांसफर होता है और क्या रहता है](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays))। Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere और Vertex AI के साथ नेटिव रूप से काम करता है, साथ ही Qwen3, Llama 4 और अन्य के लिए OpenRouter भी सपोर्ट करता है।

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## इंस्टॉल

```bash
npm install -g @egchq/egc && egc install
```

`egc install` आपके टूल्स का पता लगाता है, दो लोकल MCP सर्वर तैयार करता है, मेमोरी प्रोटोकॉल लिखता है जिसे हर एजेंट पढ़ता है, उनमें से प्रत्येक में दो लोकल MCP सर्वर रजिस्टर्ड करता है और Token Crusher इंस्टॉल करता है। इंटरैक्टिव टर्मिनल में यह एक सवाल पूछता है, कि क्या आप वैकल्पिक [प्रॉम्प्ट लाइब्रेरी](#prompt-library-optional) भी चाहते हैं; डिफ़ॉल्ट रूप से उत्तर 'नहीं' होता है।

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

फिर अपना कोई भी टूल खोलें और हमेशा की तरह काम करें: "इस निर्णय को याद रखो", "हमने auth के बारे में क्या तय किया था?", किसी भी भाषा में। सीखने के लिए कोई नया कमांड नहीं है। गतिविधि, टोकन और लागत के साथ एक लोकल डैशबोर्ड इंस्टॉल के साथ ही शुरू हो जाता है।

[पूरा इंस्टॉलेशन गाइड](../../docs/installation.md) · [किस टूल को क्या मिलता है](../../docs/spec/integration-tiers.md)

---

## यह कैसे काम करता है

### शेयर्ड मेमोरी

निर्णय, प्रोजेक्ट संदर्भ, वर्किंग मेमोरी और सीखे गए सबक आपके काम करने के दौरान कैप्चर किए जाते हैं और उसी प्रोजेक्ट पर आपके द्वारा खोले गए किसी भी अन्य टूल, टर्मिनल या IDE में वापस आ जाते हैं। मेमोरी का दायरा प्रति प्रोजेक्ट और प्रति ब्रांच होता है, और एक रिपॉजिटरी के दो चेकआउट जो एक ही रिमोट का नाम देते हैं, वे एक ही प्रोजेक्ट माने जाते हैं।

[मेमोरी इंटरचेंज स्पेक](../../docs/spec/agent-memory-interchange.md)

#### Team Brain (वैकल्पिक)

अपनी खुद की मशीनों के बीच मेमोरी को सिंक में रखने के लिए, EGC को अपने नियंत्रण वाले git रिमोट पर पॉइंट करें: git होस्ट पर एक रिपॉजिटरी, या घर पर एक मशीन जहाँ `egc team host` एक ही स्टेप में वॉल्ट बनाता है। मशीन छोड़ने से पहले स्टेट को टीम की कुंजी के साथ सील कर दिया जाता है, इसमें हमारा कोई सर्वर शामिल नहीं होता है, और जो कुंजी रिमोट पर पहले से मौजूद किसी भी स्टेट फ़ाइल को नहीं खोलती है वह कुछ भी पुश नहीं करती है (एक खाली रिमोट पहली कुंजी स्वीकार करता है)। एक मशीन पर `egc mesh serve` के साथ, सेशन बस दूसरी मशीनों तक भी पहुँच जाती है।

```bash
egc team host                 # वॉल्ट रखने वाली मशीन पर
egc team invite               # वहां, जब आपकी कोई दूसरी मशीन जुड़ती है; उस पर: egc team join
egc team sync                 # मैन्युअल रूप से; सेशंस खुद भी सिंक होते हैं
```

[Team Brain गाइड](../../docs/TEAM-BRAIN.md)

### Session Mesh

दो Cursor टैब, एक Claude Code टर्मिनल और एक Codex सेशन एक ही लाइव बस साझा करते हैं। वे घोषणा करते हैं कि वे किस पर काम कर रहे हैं, अपने द्वारा एडिट की जाने वाली फ़ाइलों पर दावा करते हैं और एक-दूसरे को काम सौंपते हैं; `session_wait` में रोका गया सेशन कोई इवेंट आते ही सक्रिय हो जाता है। टर्न हुक वाले टूल्स (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi और OpenCode 2) को उनकी अगली टर्न पर नोटिस मिल जाता है; बाकी टूल्स जहाँ उनके MCP सपोर्ट की अनुमति होती है, वहाँ सेशन टूल्स के ज़रिए बस को पढ़ते हैं, और [इंटीग्रेशन टियर्स](../../docs/spec/integration-tiers.md) बताते हैं कि कौन से।

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Team Brain गाइड में Session Mesh](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Guardian

Guardian बैकग्राउंड में कमांड चलने से पहले उसकी जांच करता है, हानिकारक कमांड को रोकता है, जोखिम भरे राइट्स को नियंत्रित करता है और संदर्भ को ओवरफ़्लो होने से बचाता है। कवरेज प्रत्येक टूल के हुक सपोर्ट के अनुसार होती है: अधिकांश टूल्स Guardian को हर कमांड के सामने एक हुक देते हैं, कुछ में अभी तक कोई हुक नहीं है, और [इंटीग्रेशन टियर्स](../../docs/spec/integration-tiers.md) बताते हैं कि कौन से।

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[सुरक्षा मूल्यांकन](../../docs/security/SECURITY-ASSESSMENT.md)

### Token Crusher

शेल आउटपुट मॉडल तक पहुँचने से पहले, Token Crusher git लॉग्स, टेस्ट रन, इंस्टॉल नॉइज़ और बड़े JSON को 90 प्रतिशत तक कंप्रेस करता है और हर एरर तथा चेतावनी को बनाए रखता है। `egc gain` आपकी लोकल लेज़र से बचत की जानकारी पढ़ता है।

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[टोकन अनुकूलन](../../docs/token-optimization.md)

---

## प्रॉम्प्ट लाइब्रेरी (वैकल्पिक)

इंजन से अलग और डिफ़ॉल्ट रूप से बंद, EGC वास्तविक इंजीनियरिंग सेशंस से लिखी गई एक लाइब्रेरी भी प्रदान करता है: आपको 61 एजेंट, 232 स्किल्स, 77 कमांड्स और 109 रूल्स तक पहुँच मिलती है। रिव्यूअर्स जो अपने आप आपका कोड पढ़ते हैं, प्रति भाषा और स्थिति के अनुसार गाइड, शॉर्टकट जो कार्यों के क्रम को चलाते हैं, और स्टाइल रूल्स जो कोड को सुसंगत रखते हैं। `egc install --prompt-library` के साथ इसे हर पहचाने गए टूल में जोड़ें, या `egc install --target <tool> --profile full` के साथ किसी एक टूल में जोड़ें। इसके बिना भी इंजन बिल्कुल एक जैसा काम करता है।

[इंस्टॉलेशन गाइड में प्रॉम्प्ट लाइब्रेरी](../../docs/installation.md#3-full-profile)

---

## दस्तावेज़

- [इंस्टॉलेशन](../../docs/installation.md)
- [इंटीग्रेशन टियर्स: 29 टूल्स में से प्रत्येक को क्या मिलता है](../../docs/spec/integration-tiers.md)
- [Team Brain: आपकी मशीनों में मेमोरी और रियल टाइम](../../docs/TEAM-BRAIN.md)
- [सुरक्षा मूल्यांकन](../../docs/security/SECURITY-ASSESSMENT.md)
- [टोकन अनुकूलन](../../docs/token-optimization.md)
- [विज़न और रोडमैप](../../docs/VISION.md) · [चेंजलॉग](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · **हिन्दी** · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · [Türkçe](../tr/README.md) · [简体中文](../zh-CN/README.md)

---

## EGC का समर्थन करें

EGC एक डेवलपर द्वारा बनाया गया है, खुले में प्रबंधित किया जाता है, और मुफ़्त है। यह इंजन Apache-2.0 है और हमेशा मुफ़्त रहेगा: यदि EGC कभी कोई पेड सुविधा प्रदान करता है, तो वह इसके ऊपर एक टीम लेयर होगी, आपकी मशीन पर मौजूद मेमोरी कभी नहीं।

- **[Discord में शामिल हों](https://discord.gg/TxppsGb52)**: प्रश्न पूछें, फीडबैक साझा करें
- **[GitHub पर प्रायोजित करें](https://github.com/sponsors/Fmarzochi)**: कोई भी राशि
- **[Discord से जुड़ें](https://discord.gg/FmXbgUmdmM)**: सवाल पूछें, फ़ीडबैक साझा करें
- **रिपॉजिटरी को स्टार दें**: अन्य डेवलपर्स को इसे खोजने में मदद मिलती है
- **[योगदान दें](../../.github/CONTRIBUTING.md)**: एजेंट, कौशल, कमांड, बग फिक्स, दस्तावेज़
- **साझा करें**: यदि EGC ने आपके काम करने के तरीके को बदल दिया है, तो किसी को बताएं
- **साझा करें**: यदि EGC ने आपके काम करने के तरीके को बदल दिया है, तो किसी को बताएं
- **शेयर करें**: यदि EGC ने आपके काम करने के तरीके को बदल दिया है, तो दूसरों को भी बताएं

### प्रायोजक

समुदाय का समर्थन इस परियोजना को जीवित और स्वतंत्र रखता है।

#### टूल पार्टनर

AI कोडिंग टूल्स जो EGC के साथ नेटिव रूप से एकीकृत होते हैं। पार्टनर्स को सभी READMEs और EGCSite पर लोगो प्लेसमेंट मिलता है।

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### वार्षिक प्रायोजक · _पहले वार्षिक प्रायोजक बनें._

---

#### समर्थक (Backers)

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a> <a href="https://github.com/muhammadhasnain3031"><img src="https://avatars.githubusercontent.com/u/262106526?v=4" width="48" height="48" alt="@muhammadhasnain3031" title="@muhammadhasnain3031, Hindi translation" /></a>

#### मासिक प्रायोजक · _पहले बनें_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
