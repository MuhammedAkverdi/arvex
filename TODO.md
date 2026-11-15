# ARVEX — Yapılacaklar

Son güncelleme: 19 Eylül 2026

## Bugünün hedefi

Bugün iki ana işi tamamlamayı hedefliyoruz:

1. Hafıza sistemindeki son hataları kapatmak.
2. Hafıza oturduktan sonra Strong Brain / Brain Router sistemini eklemek.

Bu iki bölüm kararlı hale gelince bugünlük duracağız.

## 1. Hafıza — M5.2

- [x] "Şunu hatırla. X" komutunu noktalama işaretinden bağımsız hale getir
- [x] Explicit remember komutunun M1'e sızmasını engelle
- [x] Kişisel bilgilerin yanlışlıkla PROJECT olarak yazılmasını engelle
- [x] Aynı bilgi için eski ve yeni değerin birlikte aktif kalmasını engelle
- [x] Güncellemede eski değeri superseded/historical yap
- [x] Forget işlemini bilgi ailesi üzerinden güvenli hale getir
- [x] Forget sonrası eski değerin geri dönmesini engelle
- [x] Ses tanıma bozuk olsa bile tek ve güvenli hedef varsa forget çözümlemesini iyileştir
- [x] KULLANICININ / KULLANICI / BENİM / USER / MY gibi sahte proje varlıklarını engelle
- [x] NOVA test kalıntılarını güvenli şekilde temizle
- [x] M2 kapanış işlemini deterministik hale getir
- [x] M5.2.1: Unutulan bilgilerin Daily notlarından dirilmesini engelleyen TombstoneStore gizlilik bariyeri
- [x] M5.2.1: BUGÜN, DÜN, YARIN, ŞİMDİ, MEMORY sahte proje varlıklarının önlenmesi
- [x] M5.2.1: M3 derleyici abort/shutdown tutarlılığı ve yerel recoverConsistency onarımı
- [x] M5.2.1: Gerçek vault temizliği (stale lock, orphan BUGÜN dosyaları temizlendi, Orion tombstone eklendi)
- [x] Targeted testleri geçir (tests/memoryM52Regression.test.cjs - 26/26 PASS)
- [x] Full testleri geçir (npm test - 296/296 PASS)
- [x] İnsan kabul testini geçir (Tamamlandı)
- [x] Memory Doctor: healthy / vertex_calls=0
- [x] Memory 2.0'ı kapat (Tamamlandı)

ARVEX MEMORY M5.2.1 ✅ CLOSED
ARVEX MEMORY M5.2   ✅ CLOSED
ARVEX MEMORY M5     ✅ CLOSED
ARVEX MEMORY 2.0    ✅ COMPLETE

Human acceptance evidence:
- correction PASS
- fact-family forget PASS
- Daily resurrection barrier PASS
- restart PASS
- tombstone reactivation PASS
- Memory Doctor healthy
- vertex_calls=0

NEXT → v0.4 STRONG BRAIN / BRAIN ROUTER

## 2. Strong Brain — v0.4

- [x] Mevcut Live/Voice yolunu koru (`gemini-3.8-live` birincil model)
- [x] Brain Router tasarımını uygula (`electron/brain/`)
- [x] Normal konuşmayı hızlı Live yolunda tut
- [x] Zor görevleri güçlü reasoning yoluna yönlendir (`brain_delegate` BLOCKING aracı)
- [x] Memory ile Brain Router entegrasyonunu doğrula (salt-okunur ve sınırlı bağlam)
- [x] Fail-safe / fallback davranışını ekle (Pro için tek Flash HIGH fallback)
- [x] Ses gecikmesinde regresyon olmadığını kontrol et
- [x] Otomatik testleri geçir (`tests/brainRouter.test.cjs` 24/24 PASS)
- [x] İnsan kabul testinde UX darboğazlarını tespit et (12.3s Research sessizliği, 38.1s Agent blokajı, "Analiz ediyor musun?" çift çağrısı)

## 3. Strong Brain İyileştirmesi — v0.4.1 (Responsive Async Delegation)

- [x] `brain_delegate` aracını `Behavior.BLOCKING` yerine `Behavior.NON_BLOCKING` olarak yapılandır
- [x] Araç cevabını `@google/genai` `FunctionResponseScheduling.WHEN_IDLE` ile kuyruğa al
- [x] Arka planda `BrainJob` yaşam döngüsü kur; Live ses ve konuşma döngüsünün kilitlenmesini engelle
- [x] Live için hızlı sesli teyit prompt talimatı ekle (en fazla 1 kısa cümle, uydurma yasak)
- [x] "Analiz ediyor musun?" gibi durum sorularında ve mükerrer çağrılarda ikinci Vertex çağrısını engelle (`status: 'IN_PROGRESS'`)
- [x] Kullanıcı iptal komutlarında ("dur", "iptal et", "boşver") `AbortController` ile çağrıyı iptal et ve bayat sonuçları bastır
- [x] M1 yerel önek filtresi ile emir kiplerini ("araştır", "analiz et") filtrele; profil bilgilerini koru
- [x] `70 Daily` içerisindeki kanonik episodik notları (`mem_...`) tanı; Memory Doctor'ı `healthy` ve `vertex_calls=0` yap
- [x] Brain Router testlerini güncelle ve genişlet (`tests/brainRouter.test.cjs` 37/37 PASS)
- [x] Full testleri geçir (`npm test` 333/333 PASS)
- [x] v0.4.1 İnsan kabul testini çalıştır (3 etkileşim açığı tespit edildi: mikrofon blokajı, iptal sinyali, watchdog false positive)

## 4. Canlı Etkileşim ve Görev Kontrolü — v0.4.2 (Live Interactivity)

- [x] Renderer ses oynatma durumunu (`arvex:playback-state`) ana sürece bağla (`setAudioPlaying`)
- [x] ARVEX konuşurken (`SPEAKING`) ve ses oynatılırken 15s watchdog kopmasını engelle (`watchdog suppressed reason=active-audio / brain-result-delivery`)
- [x] Beyin görevi çalışırken (`THINKING`) mikrofon ve kullanıcı turn kabulünü açık tut
- [x] Çalışma esnasında "Analiz ediyor musun?" durum sorusuna sıfır Vertex çağrısıyla hızlı durum dön (`[BRAIN] status query provider_call=false`)
- [x] "Boş ver, iptal et." komutunda `AbortController` ile çağrıyı anında kes, görevi temizle, M1'i atla ve bayat sonuçları bastır
- [x] Sağlayıcı seviyesinde abortSignal bağlantısını kur (`BrainClient` / `BrainProvider`)
- [x] Entegrasyon testlerini genişlet (`tests/brainRouter.test.cjs` 50/50 PASS)
- [x] Full testleri geçir (`npm test` 346/346 PASS)
- [x] v0.4.2 İnsan kabul testini geçir (Tamamlandı)
- [x] v0.4.2'yi kapat (Tamamlandı)

## 5. Final Temizlik ve Aşama Güncellemesi (v0.4 Tamamlandı)

- [x] M1 yerel önek filtresi: Uzun ve virgüllü analiz cümlelerinin ("Rbx'in tüm mimarisini reset condition'lar, shutdown ve eş zamanlılık açısından detaylı analiz et.") M1'e sızması önlendi; gerçek profil/olgu iddiaları korundu
- [x] Eş zamanlı kullanıcı turn logundaki mükerrer satır kaldırıldı (yalnızca tek `this.logLive` çalışır)
- [x] Kanonik ARVEX mevcut aşama bilgisi Memory 2.0 üzerinden güncellendi; eski M5.1 aşaması arşive alındı
- [x] Test kapısı: 50/50 brain router, Memory Doctor healthy (vertex_calls=0)
- [x] Dokümanlar güncellendi; temiz commit için hazırlandı

ARVEX v0.4 STRONG BRAIN ✅ COMPLETE & HUMAN ACCEPTED
NEXT → v0.5

## Bugün yapmayacağız

- WhatsApp entegrasyonu
- Gmail
- Takvim
- Yeni 3D model
- Yeni avatar
- Büyük UI değişikliği
- Mobil uygulama
- Strong Brain dışındaki yeni özellikler

## Çalışma kuralı

- Ana geliştirme: Antigravity
- Claude: yalnızca kritik diff/review veya zor buglarda
- ChatGPT: plan, prompt, log analizi ve PASS/FAIL
- Geliştirme sırasında targeted test
- Full test yalnızca final doğrulama kapısında
- Gereksiz Vertex çağrısı yok
