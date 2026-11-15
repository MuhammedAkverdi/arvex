# ARVEX — Kararlar

Bu dosya önemli teknik ve ürün kararlarını sade şekilde tutar.

---

## 19 Eylül 2026 — Hafıza tamamlanmadan Strong Brain başlamayacak

Hafıza içinde çelişki veya unutma hatası varken daha güçlü bir beyin eklemek sorunu büyütür.

Bu yüzden sıra:

1. Memory M5.2
2. Memory 2.0 COMPLETE
3. Strong Brain / Brain Router

---

## 19 Eylül 2026 — Forget rollback değildir

Örnek:

```text
NOVA41 → eski değer
NOVA42 → yeni değer
UNUT
```

Doğru sonuç:

```text
NOVA41 aktif değil
NOVA42 aktif değil
```

Eski değer kendiliğinden geri gelmez.

Yalnızca kullanıcı açıkça eski değere dönmek isterse geri dönüş yapılabilir.

---

## 19 Eylül 2026 — Retrieval silme yetkisi değildir

Memory recall veya arama sonuçları yalnızca bilgi bulmak içindir.

Bir forget komutunda bütün arama sonuçları silinemez.

Silme hedefi ayrı ve güvenli şekilde belirlenmelidir.

---

## 19 Eylül 2026 — Kişisel bilgiler proje değildir

Kullanıcının kodu, numarası, tercihi veya başka kişisel özelliği yanlış classifier sonucu yüzünden PROJECT olarak kabul edilmemelidir.

`KULLANICININ`, `KULLANICI`, `BENİM`, `USER`, `MY`, `PROJECT`, `PROJE` gibi genel kelimeler proje varlığı olmamalıdır.

---

## 19 Eylül 2026 — Voice fast-path korunacak

Normal konuşma yolu hızlı kalmalıdır.

Strong Brain geldiğinde her mesaj ağır reasoning yoluna gitmeyecek.

Basit konuşma:

`Gemini Live → cevap`

Zor görev:

`Gemini Live / Router → Strong Brain → sonuç`

---

## 19 Eylül 2026 — Kullanıcı dokümanları Türkçe olacak

Kullanıcının okuyacağı:

- README
- TODO
- günlük
- proje durumu
- karar dosyaları

Türkçe, kısa ve sade yazılacak.

Kod, fonksiyon isimleri, sınıflar, testler ve teknik iç yapı İngilizce kalabilir.

---

## 19 Eylül 2026 — Ajan limitleri tasarruflu kullanılacak

Ana implementer: Antigravity.

Claude yalnızca:

- kritik diff review
- zor bug
- ikinci görüş

için kullanılacak.

Aynı işi iki ajana paralel yaptırıp limit harcanmayacak.
