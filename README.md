# ARVEX

ARVEX, masaüstünde çalışan sesli ve hafızalı bir yapay zeka yardımcısıdır. Windows bilgisayarında Türkçe sesle konuşabileceği ve söylediklerini sonraki oturumlarda da hatırlayan bir yardımcı isteyen kullanıcılar içindir. Electron, React ve TypeScript ile yazılmıştır; ses için Gemini Live, karakter için Three.js kullanır.

> Bu depo bir inceleme kopyasıdır.

## Şu anki durum

v0.4 (Memory 2.0 ve Strong Brain / Brain Router) tamamlandı. Şu anki aşama v0.5: Windows denetimi ve WhatsApp. Ayrıntı için [v0.5 yol haritasına](docs/ARVEX-V0.5-ROADMAP.md) bakın.

### Uygulamada çalışanlar

- Gemini Live ile sesli konuşma, gerçek zamanlı ses oynatma ve sözünü kesebilme
- Sesle onay alarak Türkçe / İngilizce yanıt dili değiştirme (varsayılan Türkçe)
- Animasyonlu 3D ARVEX karakteri
- Yerel Markdown hafızası: "şunu hatırla" / unut komutları, kalıcı kullanıcı kuralları
- Otomatik hafıza, günlük (oturum) özetleri ve Knowledge Compiler (Vertex AI ayarı gerekir)
- Zor soruları arka planda güçlü modele devreden Brain Router: araştırma, kod/analiz ve derin düşünme; iptal edilebilir (Vertex AI ayarı gerekir)

### Henüz sınırlı olanlar

- **Eylemler:** Uygulamaya yalnızca deneme (demo) eylemleri bağlıdır. "Demo mesaj gönder" gerçek bir mesaj göndermez; onay akışını sınar.
- **Windows denetimi ve WhatsApp okuma/yazma:** Kodu ve testleri vardır ama sesli uygulamaya bağlı değildir; yalnızca aşağıdaki deneme betikleriyle çalışır. WhatsApp yazma yol haritasında "devam ediyor" durumundadır.

## Gereksinimler

- Windows (hedef platform)
- Node.js 22.12 veya üstü ve npm
- Mikrofon ve hoparlör
- [Google AI Studio](https://aistudio.google.com/apikey) üzerinden alınan Gemini API anahtarı (sesli konuşma için)
- İsteğe bağlı: Vertex AI açık bir Google Cloud projesi ve bilgisayarda Application Default Credentials (`gcloud auth application-default login`)

## Kurulum

```bash
npm install
```

`.env.example` dosyasını `.env` adıyla kopyalayın ve `GEMINI_API_KEY` değerini kendi anahtarınızla doldurun. `.env` dosyası Git'e eklenmez.

## Ortam değişkenleri

| Ad | Ne işe yarar |
| --- | --- |
| `GEMINI_API_KEY` | Sesli konuşma (Gemini Live). Zorunlu. |
| `GOOGLE_CLOUD_PROJECT` | Otomatik hafıza, günlük özetleri, Knowledge Compiler ve Brain Router (Vertex AI) |
| `GOOGLE_CLOUD_LOCATION` | Vertex AI bölgesi. Boşsa `global`. |
| `ARVEX_VAULT_PATH` | Hafıza klasörünü değiştirir |
| `ARVEX_MUTE_OUTPUT` | `1` ise ses çıkışını kapatır |
| `ARVEX_DISABLE_LIVENESS` | `1` ise ses çıkışı kurtarma denetimini kapatır |
| `VITE_USE_3D_MASCOT` | `false` ise 3D karakter kapalı başlar |
| `ARVEX_WINDOWS_BACKEND_PATH` | Windows deneme betikleri için `Sbroenne.WindowsMcp.exe` dosyasının tam yolu |

Vertex AI kullanımı Google Cloud hesabınızda ücret oluşturabilir.

## Çalıştırma

Geliştirme modu (Vite ve Electron birlikte açılır):

```bash
npm run dev
```

Anahtar tanımlıysa uygulama açılınca mikrofonu kendiliğinden başlatır. Sağ üstteki `DEV` düğmesi tanılama panelini açar.

Derlenmiş halini çalıştırmak:

```bash
npm run build
npx electron .
```

Windows kurulum paketi üretmek (`release/` klasörüne):

```bash
npm run package:win
```

## Hafıza nerede tutulur?

Varsayılan konum Belgeler klasöründeki `ARVEX Brain` klasörüdür. Hafıza, Obsidian ile de açılabilen Markdown dosyalarıdır (profil, kişiler, projeler, kararlar, görevler, tercihler, günlükler, bilgi özetleri, arşiv).

Dosyalar bilgisayarınızda durur, ancak içerik tamamen çevrimdışı kalmaz: konuşma sesi Gemini Live'a gider; ilgili hafıza parçaları modele bağlam olarak, otomatik hafıza ve özetleme için de konuşma ve not metinleri Vertex AI'ya gönderilir.

## Test ve denetim

Testler derlenmiş dosyaları kullanır; önce derleyin:

```bash
npm run build
npm test
```

```bash
npm run typecheck
npm run lint
```

Hafıza araçları (derlemeden sonra):

- `npm run memory:doctor`: hafıza klasörünü salt okunur denetler, model çağrısı yapmaz.
- `npm run memory:compile`: bilgi özetlerini elle derler; Vertex AI çağırır ve hafıza klasörüne yazar.

Adı `test:memory-` ile başlayan betikler gerçek Vertex AI çağrısı yapar.

## Windows ve WhatsApp deneme betikleri

Bu betikler depoda bulunmayan bir Windows otomasyon programı (`Sbroenne.WindowsMcp.exe`) ister. Yolunu `ARVEX_WINDOWS_BACKEND_PATH` ile terminalde verin.

- Yalnızca okuyan başlangıç denemesi: `npm run windows:probe`
- Diğer betikler `package.json` içinde `windows:` ve `whatsapp:` önekleriyle listelenir. Bir kısmı pencereler üzerinde işlem yapar; `npm run whatsapp:send-probe` onayınızdan sonra gerçek bir WhatsApp mesajı gönderir. Çalıştırmadan önce betiğin başındaki açıklamayı okuyun.

## Klasör yapısı

| Klasör | İçerik |
| --- | --- |
| `electron/` | Ana süreç: Gemini Live, hafıza (`memory/`), Brain Router (`brain/`), eylem motoru (`actions/`), `windowsBridge/`, `whatsapp/` |
| `src/` | Arayüz: ses yakalama/oynatma ve 3D karakter |
| `shared/` | Ortak ayarlar ve tipler |
| `scripts/` | Geliştirme, deneme, hafıza ve 3D model betikleri |
| `tests/` | Otomatik testler ve elle çalıştırılan denemeler |
| `assets/`, `reference/` | 3D model, dokular, önizlemeler ve referans görseller |
| `docs/` | Proje durumu, kararlar, yol haritası |

## Dokümanlar

- [Yapılacaklar](TODO.md)
- [Proje Durumu](docs/PROJE-DURUMU.md)
- [Kararlar](docs/KARARLAR.md)
- [v0.5 Yol Haritası](docs/ARVEX-V0.5-ROADMAP.md)

## Dil kuralı

Kullanıcının okuyacağı proje dokümanları Türkçe ve sade yazılır.

Kod, fonksiyon isimleri, sınıf isimleri, test isimleri ve teknik iç yapı İngilizce kalabilir.
