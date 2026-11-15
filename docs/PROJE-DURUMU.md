# ARVEX — Proje Durumu

Son güncelleme: 19 Eylül 2026

## ARVEX nedir?

ARVEX, Windows masaüstünde çalışan, sesli konuşabilen, 3D karaktere sahip ve uzun süreli hafıza tutabilen bir yapay zeka yardımcısıdır.

## Yerel proje yolu

`C:\Users\<kullanici>\Desktop\arvexai`

## Ana hafıza yolu

`C:\Users\<kullanici>\Documents\ARVEX Brain`

## Tamamlanan bölümler

### v0.1 — Voice / Core

Tamamlandı.

- Gemini Live bağlantısı
- Mikrofon girişi
- Model ses çıkışı
- Kesme / interruption desteği
- Ses oynatma kararlılığı

### v0.2 — Second Brain

Temel sistem tamamlandı.

### v0.3 — Real 3D ARVEX

Tamamlandı.

Runtime 3D karakter ve animasyon sistemi çalışıyor.

### Memory M1

Tamamlandı.

Otomatik kalıcı hafıza.

### Memory M2

Tamamlandı.

Session ve Daily hafızası.

### Memory M3

Tamamlandı.

Knowledge Compiler ve proje/topic sentezi.

### Memory M4

Tamamlandı.

- Kalıcı kullanıcı kuralları
- RuleStore
- Memory Doctor
- Explicit rule router

## Şu anki aşama

ARVEX MEMORY M5.2.1 ✅ CLOSED
ARVEX MEMORY M5.2   ✅ CLOSED
ARVEX MEMORY M5     ✅ CLOSED
ARVEX MEMORY 2.0    ✅ COMPLETE
ARVEX v0.4          ✅ HUMAN ACCEPTED
ARVEX v0.4.1        ✅ HUMAN ACCEPTED
ARVEX v0.4.2        ✅ HUMAN ACCEPTED
ARVEX v0.4 FINAL    ✅ COMPLETE & VERIFIED (50/50 Brain Router tests PASS, 346/346 full tests PASS)

Human acceptance evidence:
- correction PASS
- fact-family forget PASS
- Daily resurrection barrier PASS
- restart PASS
- tombstone reactivation PASS
- Memory Doctor healthy (vertex_calls=0)
- Strong Brain acknowledgement PASS
- Strong Brain routing (research/agent/deep) PASS
- Live interactivity, status query & cancellation PASS
- M1 quota-hygiene for multi-clause imperative requests PASS
- Canonical project current stage updated & M5.1 superseded PASS

NEXT → v0.5

## v0.4.2 — Live Interactivity + Brain Job Control

Durum: **İnsan testinden başarıyla geçti; v0.4 tamamlandı.**

Yapılanlar:
- **Watchdog Ses Çıkışı Bastırması:** Renderer ses oynatma durumu (`arvex:playback-state`) ana sürece bağlandı; ARVEX konuşurken (`SPEAKING`), ses oynatılırken veya beyin sonucu aktarılırken 15 saniyelik watchdog'un oturumu koparması engellendi (`watchdog suppressed reason=active-audio / reason=brain-result-delivery / reason=active-brain-job`).
- **Eşzamanlı Ses Girişi ve Durum Sorgusu:** Beyin görevi çalışırken (`THINKING`) mikrofon girişi ve turn kabulü açık tutuldu; "Analiz ediyor musun?" gibi durum sorularına ikinci Vertex çağrısı yapmadan doğrudan Live üzerinden anında yanıt verildi, M1 hafıza sızıntısı engellendi.
- **Doğal Türkçe İptal:** "Boş ver, iptal et." ve varyasyonları esnek regex ile yakalanarak `AbortController` üzerinden sağlayıcı çağrısı hemen kesildi, aktif görev temizlendi, M1/M4'e sızıntı engellendi ve bayat sonuçlar bastırıldı (`[BRAIN] stale result suppressed`).
- **Sağlayıcı Abort Signal Entegrasyonu:** `BrainClient` ve `BrainProvider` (research, agent, deep, deep fallback) seviyesine kadar abortSignal iletildi.
- 48 maddelik entegrasyon testi (`tests/brainRouter.test.cjs`) 48/48 PASS, tüm testler 344/344 PASS, Memory Doctor sağlıklı ve 0 Vertex çağrısı.

## v0.4.1 — Responsive Strong Brain Delegation

Durum: **İnsan testinden geçti; bulunan 3 etkileşim açığı v0.4.2'de giderildi.**

Yapılanlar:
- `gemini-3.8-live` birincil ses modeli olarak korundu; hızlı ses yolu bozulmadı.
- `brain_delegate` aracı `Behavior.BLOCKING` yerine `Behavior.NON_BLOCKING` olarak yapılandırıldı.
- `FunctionResponseScheduling.WHEN_IDLE` ile araç cevabının asenkron Live konuşmasını kesmeden dönmesi sağlandı.
- Live için hızlı sesli teyit prompt talimatı eklendi (max 1 kısa cümle, kesinlikle uydurma yasak).
- "Analiz ediyor musun?" gibi durum sorularında ve mükerrer çağrılarda ikinci Vertex çağrısını engelleyen koruma sağlandı (`status: 'IN_PROGRESS'`).
- "dur", "iptal et", "boşver" komutlarında `AbortController` ile sağlayıcı çağrısını sonlandırma ve bayat sonuçları bastırma uygulandı.
- M1 gürültü filtresi ile emir kiplerinin ("araştır", "analiz et") hafıza sınıflandırıcısına sızması önlendi.
- `70 Daily` içerisindeki kanonik episodik notlar (`mem_...`) tanınarak `MemoryDoctor` sağlıklı ve sıfır Vertex çağrısı ile doğrulandı.
- 3 farklı yönlendirme hattı korundu:
  - **RESEARCH:** `gemini-3.8-flash` + `MEDIUM` thinking + Google Search web grounding.
  - **AGENT / CODING:** `gemini-3.8-flash` + `HIGH` thinking.
  - **DEEP:** `gemini-3.1-pro-preview` + `HIGH` thinking (başarısızlıkta Flash HIGH'a tek seferlik güvenli fallback).
- Memory 2.0 salt-okunur ve sınırlı (`brainMaxContextChars`) bağlam olarak bağlandı; hafıza üzerinde yazma/mutasyon yetkisi verilmedi.
- 37 maddelik regresyon testi (`tests/brainRouter.test.cjs`) 37/37 PASS, full testler 333/333 PASS ile tamamlandı.

## Dokunulmaması gereken çalışan sistemler

Bir bug doğrudan bu sistemlerden kaynaklanmadıkça yeniden tasarlanmayacak:

- Voice fast-path
- 3D runtime
- M3 Knowledge mimarisi
- M4 RuleStore
- Mevcut güvenlik sınırları
- Canonical Markdown hafıza yapısı

## Bugünkü hedef

19 Eylül 2026:

1. Memory M5.2'yi kapat
2. Memory 2.0'ı tamamla
3. Strong Brain / Brain Router'ı geliştir
4. v0.4 insan testini geçir
5. Gün sonu dokümanlarını güncelle
6. Sonra dur
