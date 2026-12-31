<!-- LANGUAGE-SELECTOR-START -->

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · **Türkçe** · [简体中文](../zh-CN/README.md)

<!-- LANGUAGE-SELECTOR-END -->

<div align="center">
<img src="../../assets/images/hero.png" alt="EGC: give every AI agent the same brain" width="100%" />
</div>

<div align="center">

# EGC - Her AI Agent'a Aynı Beyni Verin

**Makinenizdeki 29 yapay zeka kodlama aracına her oturumda aynı belleği, aynı koruma hatlarını ve aynı bağlamı sağlayan tek yerel motor.**

[Kurulum](#install) · [Nasıl çalışır](#how-it-works) · [Prompt Kütüphanesi](#prompt-library-optional) · [Belgeler](#documentation)

</div>

---

Her yapay zeka kodlama aracı sıfırdan başlar. Cursor, bir saat önce Claude Code'da neye karar verdiğinizi bilmez. İkinci bir terminal, birincisinin neyi düzenlediğini bilmez. Her araç yazdığı komutu çalıştırır ve bir derlemenin yazdırdığı tüm gürültü satırlarını okur.

EGC, tek bir kurulumla bu dördünü de çözer. Desteklenen her aracın okuyup yazdığı, projelerinizin şifrelenmiş tek bir belleğini, araçlarınızın çalıştırdığı komutların önünde bir güvenlik denetimini, modele ulaşmadan önce gürültülü çıktıyı sıkıştıran bir filtreyi ve açık oturumlarınızın birbirini görmesini sağlayan canlı bir veri yolunu tutar.

Her şey makinenizde kalır: AES-256-GCM ile şifrelenmiş, proje ve dal başına tutulan `~/.egc`, deponuza asla commit edilmez. Yalnızca siz bunu açarsanız makineden ayrılır: Team Brain, durum size ait bir git uzaktan deposuna ulaşmadan önce takım anahtarınızla mühürler ve makineler arası Session Mesh, taşıdığı şeyleri size ait bir merkeze giderken uçtan uca mühürler; bu sırada yolu izleyen herhangi biri hangi makinenin hangisiyle, ne zaman ve ne kadar konuştuğunu görmeye devam eder, bu nedenle güvenmediğiniz bir ağ üzerinden bir `wss://` adresi kullanın ([nelerin gittiği ve nelerin kaldığı](../../docs/TEAM-BRAIN.md#what-travels-and-what-stays)). Claude, GPT-4o, Gemini, DeepSeek, Mistral, Groq, Cohere ve Vertex AI ile doğrudan çalışır; ayrıca Qwen3, Llama 4 ve daha fazlası için OpenRouter'ı destekler.

<div align="center">
  <img src="../../assets/gifs/sharedbrain.gif" alt="A decision saved in Cursor is restored in Claude Code" width="900" />
</div>

---

## Kurulum

```bash
npm install -g @egchq/egc && egc install
```

`egc install` sahip olduğunuz araçları tespit eder, iki yerel MCP sunucusunu hazırlar, her ajanın okuduğu bellek protokolünü yazar, iki yerel MCP sunucusunu bunların her birine kaydeder ve Token Crusher'ı kurar. Etkileşimli bir terminalde, isteğe bağlı [Prompt Kütüphanesi](#prompt-library-optional)'ni de isteyip istemediğinize dair tek bir soru sorar; varsayılan "hayır"dır.

<div align="center">
  <img src="../../assets/gifs/install.gif" alt="egc install on a Windows machine" width="800" />
</div>

Ardından araçlarınızdan herhangi birini açın ve her zamanki gibi çalışın: Herhangi bir dilde "bu kararı hatırla", "auth hakkında neye karar verdik?". Öğrenilecek bir komut yoktur. Aktiviteleri, token'ları ve maliyetleri gösteren yerel bir pano kurulumla birlikte başlar.

[Tam kurulum kılavuzu](../../docs/installation.md) · [Hangi araç neyi alır](../../docs/spec/integration-tiers.md)

---

## Nasıl çalışır

### Paylaşımlı Bellek

Kararlar, proje bağlamı, çalışma belleği ve öğrenilen dersler siz çalıştıkça yakalanır ve aynı projede açtığınız diğer tüm araçlarda, terminallerde veya IDE'lerde geri yüklenir. Bellek proje ve dal başına kapsamlandırılır; aynı uzak depoyu adlandıran bir deponun iki checkout'u tek bir projedir.

[Bellek değişim özellikleri](../../docs/spec/agent-memory-interchange.md)

#### Team Brain (isteğe bağlı)

Belleği kendi makineleriniz arasında eşzamanlı tutmak için EGC'yi kontrol ettiğiniz bir git uzak deposuna yönlendirin: Bir git sunucusundaki depo veya evde `egc team host` komutunun tek adımda kasayı oluşturduğu bir makine. Durum, makineden ayrılmadan önce bir takım anahtarıyla mühürlenir, bize ait hiçbir sunucu dahil olmaz ve uzak depodaki mevcut durum dosyalarının hiçbirini açamayan bir anahtar hiçbir şey göndermez (boş bir uzak depo ilk anahtarı kabul eder). Bir makinede `egc mesh serve` çalıştırıldığında, oturum veri yolu diğer makinelere de geçer.

```bash
egc team host                 # kasayı tutan makinede
egc team invite               # orada, başka bir makineniz katıldığında; o makinede: egc team join
egc team sync                 # el ile; oturumlar da kendi kendilerine senkronize olur
```

[Team Brain kılavuzu](../../docs/TEAM-BRAIN.md)

### Session Mesh

İki Cursor sekmesi, bir Claude Code terminali ve bir Codex oturumu tek bir canlı veri yolunu paylaşır. Neyin üzerinde çalıştıklarını duyururlar, düzenledikleri dosyaları sahiplenirler ve işi birbirlerine devrederler; `session_wait` durumunda bekletilen bir oturum, bir olay ulaştığı anda uyanır. Sıra kancasına sahip araçlar (Claude Code, Antigravity, Codex, Trae, Amp, Kiro, Droid, Pi ve OpenCode 2) bildirimi bir sonraki sıralarında alır; diğerleri ise MCP desteklerinin izin verdiği ölçüde veri yolunu oturum araçları üzerinden okur ve [entegrasyon katmanları](../../docs/spec/integration-tiers.md) hangileri olduğunu belirtir.

<div align="center">
  <img src="../../assets/gifs/mesh.gif" alt="Three sessions announce, claim a file and see each other on the session bus" width="900" />
</div>

[Team Brain kılavuzunda Session Mesh](../../docs/TEAM-BRAIN.md#your-machines-in-real-time-the-mesh-first-steps)

### Guardian

Guardian bir komutu çalışmadan önce kontrol eder, yıkıcı olanları reddeder, riskli yazmaları sınırlar ve arka planda bağlamın taşmasını önler. Kapsam her aracın kanca desteğini takip eder: Çoğu araç Guardian'a her komutun önünde bir kanca sağlar, birkaçı henüz hiçbirini sunmaz ve [entegrasyon katmanları](../../docs/spec/integration-tiers.md) hangileri olduğunu belirtir.

<div align="center">
  <img src="../../assets/gifs/guardian.gif" alt="Guardian refuses a destructive command and the agent finds a safe one" width="900" />
</div>

[Güvenlik değerlendirmesi](../../docs/security/SECURITY-ASSESSMENT.md)

### Token Crusher

Kabuk çıktısı modele ulaşmadan önce, Token Crusher git günlüklerini, test çalıştırmalarını, kurulum gürültüsünü ve büyük JSON'ları %90'a kadar sıkıştırır ve tüm hata ve uyarıları korur. `egc gain` tasarrufu yerel defterinizden okur.

<div align="center">
  <img src="../../assets/gifs/crusher.gif" alt="The same test run with and without the Token Crusher" width="900" />
</div>

[Token optimizasyonu](../../docs/token-optimization.md)

---

## Prompt Kütüphanesi (isteğe bağlı)

Motordan ayrı olan ve varsayılan olarak kapalı gelen EGC, aynı zamanda gerçek mühendislik oturumlarından yazılmış bir kütüphaneyle birlikte gelir: 61 ajana, 232 beceriye ve 77 komuta, ayrıca 109 kurala erişim sağlarsınız. Kodunuzu kendi kendine okuyan inceleyiciler, dil ve duruma göre kılavuzlar, bir dizi görevi çalıştıran kısayollar ve kodu tutarlı tutan stil kuralları. Tespit edilen tüm araçlara `egc install --prompt-library` ile veya tek bir araca `egc install --target <tool> --profile full` ile ekleyin. Bu kütüphane olmadan da motor tam olarak aynı şekilde çalışır.

[Kurulum kılavuzunda Prompt Kütüphanesi](../../docs/installation.md#3-full-profile)

---

## Belgeler

- [Kurulum](../../docs/installation.md)
- [Entegrasyon katmanları: 29 aracın her birinin ne aldığı](../../docs/spec/integration-tiers.md)
- [Team Brain: Makineleriniz arasında bellek ve gerçek zaman](../../docs/TEAM-BRAIN.md)
- [Güvenlik değerlendirmesi](../../docs/security/SECURITY-ASSESSMENT.md)
- [Token optimizasyonu](../../docs/token-optimization.md)
- [Vizyon ve yol haritası](../../docs/VISION.md) · [Değişiklik Günlüğü](CHANGELOG.md)

---

🌐 [English](../../README.md) · [العربية](../ar/README.md) · [Deutsch](../de/README.md) · [Español](../es/README.md) · [Français](../fr/README.md) · [हिन्दी](../hi/README.md) · [Italiano](../it/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Português (Brasil)](../pt/README.md) · [Русский](../ru/README.md) · **Türkçe** · [简体中文](../zh-CN/README.md)

---

## EGC'yi Destekleyin

EGC tek bir geliştirici tarafından geliştiriliyor, açık şekilde sürdürülüyor ve ücretsiz. Motor Apache-2.0 lisanslıdır ve ücretsiz kalır: EGC ileride ücretli bir şey sunarsa, bu motorun üzerinde bir takım katmanı olacaktır, makinenizdeki bellek asla ücretli olmayacaktır.

- **[Web sitesi](https://fmarzochi.github.io/EGCSite)**: tam dokümantasyon, özellik özeti ve canlı demo
- **[Vizyon](../../docs/VISION.md)**: EGC'nin nereye gittiği ve nelerin ücretsiz kaldığı
- **[Discord'a katılın](https://discord.gg/FmXbgUmdmM)**: sorular sorun, geri bildirimde bulunun
- **[GitHub'da sponsor olun](https://github.com/sponsors/Fmarzochi)**: dilediğiniz tutarda
- **[PayPal ile bağış yapın](https://www.paypal.com/donate/?business=fmarzochi%40gmail.com&currency_code=USD)**: GitHub hesabı gerekmez
- **Repository'ye star verin**: diğer geliştiricilerin bulmasına yardımcı olur
- **[Katkıda bulunun](../../.github/CONTRIBUTING.md)**: agent'lar, skill'ler, command'lar, hata düzeltmeleri, dokümantasyon
- **Paylaşın**: EGC çalışma şeklinizi değiştirdiyse birine anlatın

### Sponsorlar

Topluluğun desteği bu projeyi canlı ve bağımsız tutar.

#### Tool Partnerleri

EGC ile doğrudan entegre olan AI kodlama araçları. Partnerlerin logoları tüm README'lerde ve EGCSite'ta yer alır.

<a href="https://www.pincushion.io/"><img src="https://www.pincushion.io/logo-icon.png" width="52" height="52" alt="Pincushion" title="Pincushion" /></a>

#### Yıllık Sponsorlar · _İlk yıllık sponsor olun._

---

#### Destekçiler

<a href="https://github.com/chizormaangel-commits"><img src="https://avatars.githubusercontent.com/u/291871326?v=4" width="52" height="52" alt="@chizormaangel-commits" title="@chizormaangel-commits" /></a> <a href="https://github.com/Iahmacun"><img src="https://avatars.githubusercontent.com/u/57403555?v=4" width="48" height="48" alt="@Iahmacun" title="@Iahmacun, Turkish translation" /></a>

#### Aylık sponsorlar · _ilk siz olun_

---

<div align="center">

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13099/badge)](https://www.bestpractices.dev/projects/13099) [![OpenSSF Baseline Level 1](https://www.bestpractices.dev/projects/13099/badge?level=baseline-1)](https://www.bestpractices.dev/projects/13099?level=baseline-1) [![OpenSSF Baseline Level 2](https://www.bestpractices.dev/projects/13099/badge?level=baseline-2)](https://www.bestpractices.dev/projects/13099?level=baseline-2) [![OpenSSF Baseline Level 3](https://www.bestpractices.dev/projects/13099/badge?level=baseline-3)](https://www.bestpractices.dev/projects/13099?level=baseline-3)

<br>

<a href="https://bestpractices.dev/projects/13099"><img src="../../assets/images/openssf-best-practices-badge.svg" alt="OpenSSF Best Practices" width="110" /></a>
&emsp;&emsp;&emsp;&emsp;&emsp;&emsp;&emsp; <a href="https://www.linkedin.com/in/felipemarzochi"><img src="../../assets/images/egc-logo.png" alt="EGC" width="110" /></a>

</div>
