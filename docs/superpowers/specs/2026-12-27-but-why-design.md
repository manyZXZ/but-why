# But Why: tasarım belgesi

27 Aralık 2026. İkinci hâlini (Prisma eklendi) kullanıcı onayladı; sonradan değişen cümleler sonda, "Ön denetimde değişenler" ve "Yapım sırasında değişenler" altında. "But Why" çalışma adı; `but-why` npm'de boş.

## Ne yapıyoruz, neden

Kodunu AI'a yazdıran biri ekranda yanlış bir değer görünce AI'ına en fazla "bu yanlış, düzelt" diyebiliyor. AI o değerin hangi kayıttan geldiğini, kimin yazdığını ve son isteğin hata verip vermediğini görmüyor. Tahmin ediyor, aynı hata birkaç tur sürüyor.

But Why ile yanlış değere tıklarsın. Araç değerin kaynağını, onu yazan kod satırını ve görebildiği sebebi gösterir. Tek düğmeyle bu kanıtı AI'ına verirsin.

**Kimin için:** Node ile web uygulaması yapan ve kodunu büyük ölçüde AI'a yazdıran geliştiriciler. SQL bilmeleri gerekmez.

**Öncelik:** Araç gerçekten ilgi çekmeli. Bu yüzden ilk sürümde kurulumun kolaylığı ve ekranda görünen etki, desteklenen teknoloji sayısından önce gelir.

## Kullanıcı ne görür

1. Her zamanki komutun başına ekler: `npx but-why npm run dev`. Kod ve ayar değişmez. Ön yüz ve sunucu ayrı terminallerdeyse ikisinde de aynısını yapar; araç aynı projedekileri tek geçmişte birleştirir.
2. Sayfada Alt tuşunu basılı tutar. Kaynağı bulunan değerlerin altı çizilir, ekranda eskimiş olanlar sarı yanar. Köşede son işlemin sonucu yazar: `"Kaydet", POST /api/items, 500, yazma görülmedi`. Görünmesi gereken şey ekranda hiç yoksa kullanıcı buraya tıklar.
3. Alt basılıyken bir değere tıklar ve kart açılır:

```
Neden 20?

Kaynak    users tablosu, id = u1, coins sütunu (güçlü eşleşme)
Okundu    5 sn önce, GET /api/me
Yazan     14 sn önce, "Satın al", app/api/buy/route.ts:31
Önceki    150, "Günlük ödül", app/api/daily/route.ts:18

Olası sebep: kayıp yazma
"Satın al" 50 okudu, araya "Günlük ödül" girip 150 yazdı.
"Satın al" bunu görmeden 20 yazdı.

[ AI için kopyala ]
```

4. Düğmeye basar. Kart, kopyalanan metni olduğu gibi gösterir; kullanıcı onu Claude Code'a, Cursor'a ya da başka bir AI'a yapıştırır:

```
Ekrandaki değer: 20 (sayfa /profile, "Paran" yazısının yanında)
Kaynak: users.coins, id = u1 (güçlü eşleşme)
Geçmiş, yeniden eskiye:
  20   POST /api/buy    app/api/buy/route.ts:31    (50 okumuştu: route.ts:24)
  150  POST /api/daily  app/api/daily/route.ts:18
Olası sebep: kayıp yazma. /api/daily 150 yazdı, /api/buy bunu görmeden üstüne yazdı.
Görev: Önce bu sebebi koddan doğrula, sonra düzelt. İlgisiz koda dokunma.
```

## Kaynağı bulma kuralı

"Hücre", bir tablo satırının tek bir sütunu demek. Araç, sayfayı besleyen isteklerin okuduğu hücrelere bakar: sayfanın kendisi ve açıldığından beri aldığı cevaplar. Karşılaştırmadan önce para, binlik ayırıcı ve tarih biçimi sadeleştirilir.

| Sonuç | Şartı |
|---|---|
| **Güçlü eşleşme** | Değer, sütunun adı (ya da koddaki karşılığı, `created_at` için `createdAt` gibi) ve satırın kimliği ekrana aynı JSON nesnesinde ya da aynı React verisinde gelmiş. Aynı değerli hücreleri satırın kimliği ayırır. Metne daha yakın bir React verisi aynı değeri başka bir adla ya da başka bir satır için taşıyorsa güçlü denmez. |
| **Zayıf eşleşme** | Değer tek bir hücreyle aynı, öbür izler yok. Sunucuda çizilen sayfalarda sık olur. |
| **Önbellekten** | Sayfanın istekleri bu hücreyi okumamış, ama aynı oturumda daha eski bir istek aynı değeri okumuş. Zayıf eşleşme sayılır, "önbellekten gelmiş olabilir" yazılır. |
| **Adaylar** | Birden çok hücre uyuyor, ayıracak iz yok. Araç liste gösterir. Kullanıcı birini seçerse zayıf eşleşme sayılır. |
| **Hesaplanmış** | Okunan hücrelerde yok, bir JSON cevabında var. Araç isteğin adresini, biliniyorsa dosyasını ve o isteğin okuduğu tablo satırlarını gösterir. |
| **Bulunamadı** | Araç bunu açıkça söyler ve sayfayı besleyen isteklerin okuduğu tablo satırlarını listeler. |

Araç kaynak için hiçbir zaman "kesin" demez: React'e yalnız son değer ulaştığı için tesadüf tamamen elenemez.

Satırın kimliği sorgunun sonucunda ya da koşulunda olur (SQL'de `WHERE id = $1`, Prisma'da `where: { id }`). İkisinde de yoksa araç yalnız tablo ve sütunu gösterir; geçmiş ve teşhis vermez.

## Üç teşhis

| Teşhis | Nerede | Ne zaman söylenir |
|---|---|---|
| **Kayıt olmadı** | Son işlemde | Son tıklama ya da form gönderimi GET dışı bir istek başlattı ve araç bu istekte onaylanmış bir yazma görmedi. Üstelik istek hata döndü, bir yazma hata verdi (istek 200 dönse de; "zaten var" hatası hariç) ya da bir yazma sorgusu 0 satır değiştirdi (Prisma'nın "kayıt bulunamadı" hatası `P2025` de böyle sayılır). 0 satırın olağan olduğu yazmalar sayılmaz: "varsa dokunma" eklemesi, satırın kimliğini vermeyen silme ("okunanları sil"), zaten silinmiş satırı silme, zaten istenen durumda olanı güncelleme. Veritabanı sorguyu reddettiyse hata metni ve kod satırı da yazılır. |
| **Ekran eski** | Değer kartında | Değer okunduktan sonra aynı hücre değişti, ekranda hâlâ eskisi duruyor. Metin koda yazılıysa ya da hesapla çıkıyorsa, eski bir cevapta aynı değerin geçmiş olması yetmez. Sayfa sonradan yeni değeri okuduysa söylenmez. Değeri okuyan isteğin kendi değişikliği ve sayfanın tıklama olmadan gönderdiği isteklerin değişikliği (ziyaret sayacı gibi) sayılmaz. |
| **Kayıp yazma** | Değer kartında | Hücreyi son yazan istek onu önce okumuştu. Arada başka bir istek farklı bir değer yazdı. Son yazma, `coins = coins - 30` ya da Prisma'daki `decrement: 30` gibi bir işlem değil, hazır bir değerdi. Son yazanın okuduğu ve yazdığı değer sayıysa ya da okuduğunu aynen geri yazdıysa söylenir. Son yazan, araya giren değeri yazmadan önce görmüşse söylenmez. |

"Kayıt olmadı" yalnız aracın gördüğünü söyler: "istek 500 döndü, yazma görmedim". Öbür ikisi eşleşmeye dayandığı için hep "olası sebep" diye yazılır ve yanında eşleşmenin gücü görünür. Adaylar, Hesaplanmış ve Bulunamadı sonuçlarında teşhis verilmez. Hiçbir teşhis tutmazsa araç sebep söylemez, yalnız geçmişi gösterir.

Tıklama ile istek arasındaki bağ zamana dayanır. İstek, tıklamadan sonraki 1 saniye içinde başlamadıysa düğme adı yazılmaz, yalnız istek adresi görünür.

## İlk sürümün kapsamı

| | |
|---|---|
| **Var** | Node 22.15+ (22, 24 ve 26'da test edilir), Windows, macOS ve Linux. Next.js, ya da Vite ile Node sunucusu (Express, Fastify, Hono). React 18 ve 19. Postgres: `pg` ile düz SQL, Drizzle, Prisma 5, 6 ve 7 (her birinin son sürümü). |
| **Sonra** | Önce MongoDB. Ardından Redis, AI'ın geçmişi kendisinin sorması (MCP) ve kaynağı deneyle kanıtlama: değeri geçici değiştirip ekranın değişip değişmediğine bakma. |
| **Yok** | Canlı ortam, kodu kendiliğinden düzeltme, Node dışı sunucular, Next.js'in edge ortamı, Vite'ın HTTPS sunucusu, form alanlarındaki (henüz kaydedilmemiş olabilecek) değerler, tarayıcıdan doğrudan Supabase, hesap, bulut, telemetri. Prisma 5 ve 6'da elle yazılan SQL'in (`$queryRaw`) tablosu bilinemez; orada yalnız istek ve kod satırı görünür. |

## Uyulacak kurallar

- **Uygulama bozulmaz.** Uygulamanın aldığı sonuç, hata ve işlem (transaction) davranışı araçsız haliyle aynı kalır. Tek fark, aracın sardığı bir geri çağırmada oluşan hatanın yığınında aracın da birkaç satırının görünmesidir; uygulamanın kendi satırları ve sırası değişmez. Araç bunu sağlayamadığı sorguda araya girmez, "yazma gördüm, hangi tablo satırı olduğunu bilmiyorum" der. Kendi sorguları ayrı bağlantıda çalışır ve yalnız okur. Araç hata verirse kendini kapatır, uygulama çalışır.
- **Tahmin kesin diye sunulmaz.** Onaylanmamış ya da geri alınmış işlemlerin yazmaları sayılmaz. Kart açılınca hücrenin güncel değeri okunur; son bilinen yazmaya uymuyorsa araç "bu değişikliği ben görmedim" der, okuyamazsa bunu yazar. O sırada tabloya satırı bilinmeyen bir yazma geldiyse onu "olabilir" diye gösterir. Araç açılmadan önceki yazmalar için de "görmedim" der.
- **Göremediğini söyler.** Araç başlarken hangi veritabanı kütüphanelerini izlediğini terminale yazar. Projede izleyemediği bir kütüphane ya da kurulum varsa onu da yazar; kullanıcı boşuna tıklamaz.
- **Kod satırı ve istek çağrı anında yakalanır.** İkisi de sorgu veritabanına giderken değil, kodda çağrıldığı anda alınır. Sonradan bakınca kod satırı kaybolabiliyor, istekler karışabiliyor. Prisma aynı anda gelen benzer okumaları tek sorguda birleştirir; her çağrı yine kendi isteğine ve kendi kod satırına yazılır. Ayrılamayan okuma teşhiste kullanılmaz.
- **Veri bilgisayardan çıkmaz.** Geçmiş yalnız bellektedir, araç kapanınca silinir, üst sınırı dolunca en eskisi düşer. Karta ve geçmişe yalnız bu bilgisayardan erişilir.
- **Kopyalanan metin dardır.** İçinde tıklanan değer ve geçmişi, yanındaki etiket, tablo ve sütun adları, satırın kimliği, dosya yolları ve parametreleri atılmış istek adresleri olur. Başka tablo satırları da gerekiyorsa (hesaplanmış değer, adaylar) onların yalnız sayı, tarih ve doğru/yanlış değerleri girer, metinleri girmez; kimlikleri de yalnız kısa bir tam sayı, UUID ya da üretilmiş bir kimlikse girer. Adı parola, anahtar ya da token olan sütunlar her zaman maskelenir. Ayarları ad ve değer olarak tutan tablolarda ad bir sırra benziyorsa değer de maskelenir.
- **Yalnız geliştirme.** `NODE_ENV` production ise izleme kapalıdır; sonradan production olursa o anda kapanır. Araç bir uyarı yazar, komut olduğu gibi çalışır.

## Yaklaşımlar

**Araç uygulamaya nasıl bağlanır?**

1. **Komutu saran araç (seçilen).** Node süreçlerine başlangıçta yüklenir; sunucuyu, veritabanı kütüphanesini ve sayfayı birlikte görür. Kod değişmez ve zincirin tamamı görünür. Bedeli: yalnız Node'da çalışır, kütüphanelerin yeni sürümlerini izlemek gerekir.
2. **Projeye eklenen kütüphane.** Bağlantıyı elle sararsın, Test Autopsy'deki Redis izleyicisi gibi. En basit ve öngörülebilir yol. Bedeli: kod değişir, sarılmayan bağlantı görünmez.
3. **Uygulama ile veritabanının arasına giren vekil sunucu.** Her dilde çalışır. Bedeli: kod satırını ve isteği göremez, yani asıl vaat kaybolur.

Birinciyi seçtim, çünkü tek komutla kurulum bu aracın çekiciliğinin yarısı. İkincisi yedek yol.

**Prisma nereden izlenir?**

1. **Prisma'nın kendi sorgu fonksiyonundan (seçilen).** 5, 6 ve 7'de bütün model sorguları aynı iç fonksiyondan (`_request`) geçiyor; model, koşul, sonuç ve kodda çağrıldığı yer orada bir arada. Bedeli: resmi bir API değil, yeni sürümde değişebilir. Değişirse araç Prisma'yı izlemez ve bunu söyler.
2. **`pg` üzerinden, düz SQL gibi.** Daha az kod. Bedeli: Prisma 5 ve 6 varsayılan olarak `pg` kullanmıyor, yani haftalık Prisma indirmelerinin yarısı dışarıda kalır. Birleşen sorgularda istekler de karışır.
3. **Prisma'nın resmi eklenti yolundan (`$extends`).** Yeni sürümlere daha dayanıklı. Bedeli: `$on` kullanan uygulama bozulur, kod satırı gelmez.

Birinciyi seçtim, çünkü üç sürümü tek yoldan kapsıyor ve kod satırını Prisma'nın kendisi veriyor.

## Bilinenler ve riskler

Doğrulandı:
- `pg`, düz okunan sütunların tablosunu sonuçla birlikte veriyor. Hesaplanan sütunlarda ve Drizzle'ın ilişkili sorgularında vermiyor; orada Drizzle'ın kendi şema bilgisi gerekir.
- Next.js'in güncel kaynağı `NODE_OPTIONS` içindeki `--import` seçeneğini sunucu sürecine geçiriyor; `pg` ile `@prisma/client`'ı kendi paketinin dışında tutuyor.
- Prisma'nın sorgu fonksiyonu 5.22, 6.19 ve 7.10'un yayımlanan paketlerinde duruyor. Kodda çağrıldığı yeri Prisma kendi hata mesajları için zaten çağrı anında tutuyor.
- Çağrı anında yakalama iki küçük taklit denemede doğru sonuç verdi (Node 26). Sonradan bakınca birinde kod satırı kayboldu, öbüründe üç isteğin okuması da ilk isteğe yazıldı. Gerçek Drizzle ve Prisma ile denenmedi.

Yapmadan önce bilinmeyenler ve bulunan cevaplar:
- **Next.js'in içine aldığı kütüphaneler.** Drizzle ve proje klasörüne üretilen Prisma 6 istemcisi, dosyaları yüklenirken görülüyor. Hiçbir ayar dosyasına dokunulmadı.
- **Yazılan satır.** SQL'de koşuldan ya da `returning` sonucundan, Prisma'da sonuçtan ya da koşuldan öğreniliyor. İkisi de satırı vermiyorsa (`updateMany` gibi) araç yalnız tabloyu ve satır sayısını biliyor.
- **Prisma 5 ve 6'da güncel değer.** `pg` gerekmiyor; araç, uygulamanın istemcisiyle aynı sınıftan kendine ikinci bir istemci açıyor ve yalnız okuyor.
- **Sunucuda çizilen sayfalar.** Eşleşme çoğu kez zayıf çıkıyor ama doğru hücreyi buluyor.

**İlk iş:** Next.js ve Postgres'li küçük bir örnekte, biri tarayıcıdan veri çeken, biri sunucuda çizilen iki sayfada, tıklanan değerden onu yazan kod satırına ulaşmak. Örnek üç kez kurulur: Drizzle, Prisma 7 ve istemcisi eski üreticiyle proje klasörüne üretilmiş Prisma 6. Node 22, 24 ve 26'da denenir. Drizzle ya da Prisma 7'de olmazsa devam edilmez, seçeneklerle kullanıcıya dönülür. Yalnız sonuncusunda olmazsa o kurulum kapsamdan çıkar; araç ve README bunu açıkça yazar. **Sonuç:** üçünde de oldu, Node 22.15.0, 22.24.0, 24.24.0 ve 26.15.1 ile (`docs/gate.md`).

## Başarı ölçüsü

- Tek komut, sıfır kod değişikliği, ilk karta iki dakikadan kısa sürede ulaşma.
- 12 bilerek yerleştirilmiş hata (teşhis başına 4) ve 6 sağlam sayfa. Her teşhis düz SQL, Drizzle ve Prisma ile en az birer kez denenir; Prisma örnekleri 5, 6 ve 7'de ayrı ayrı çalışır ve aynı sonucu verir. İçlerinde iki tuzak var: aynı değerli hücreler ve aynı anda gelen istekler.
- Hedef: en az 10 doğru teşhis, sağlam sayfalarda sıfır teşhis, yanlış çıkan sıfır güçlü eşleşme.
- Örnek projelerin kendi testleri araç açıkken de aynı sonucu verir.
- Aynı 12 hata Claude Code'a bir kez yalnız "bu değer yanlış" diye, bir kez But Why metniyle verilir; kaç turda çözüldüğü ölçülür ve ne çıkarsa README'ye yazılır. Token harcadığı için başlamadan kullanıcıya sorulur.

## Kararlar

**Kullanıcıdan gelen:** Hedef kitle AI ile kod yazanlar. Araç gerçekten çekici olmalı. Demo atlanıp doğrudan ürüne geçilecek. Prisma ilk sürümde olacak.

**Belgeyi yazanın seçtiği, itiraza açık:**
- Prisma'nın yalnız 7. sürümü değil, 5 ve 6 da var. Haftalık 25 milyon indirmenin %49'u 7, %34'ü 6, %16'sı 5 (npm, Aralık 2026). Bedeli: denenecek kurulum sayısı artar.
- Önce Postgres, sonra MongoDB. `pg` haftada 117 milyon, `mongodb` 20 milyon kez indiriliyor. Bedeli: kullanıcının profilindeki yığında Postgres yok, ilk sürümü kendi projelerinde deneyemeyebilir.
- Node alt sınırı 22.12 değil 22.15 (plan yazılırken değişti). Araç, Node'un 22.15'te gelen dosya yükleme kancasını kullanıyor. O kanca 22.22.3, 24.11.1 ve 25.1.0'dan eski sürümlerde Next.js'i açılışta düşürdüğü için orada Node'un eski yolu (`module.register`) kullanılır. 22.15'ten eskisi denenmedi.
- AI'a aktarma ilk sürümde kopyala-yapıştır; her AI ile çalışır.
- Geçmiş diske yazılmaz. Bedeli: araç kapanınca gider.
- Kart dili İngilizce, tarayıcı Türkçeyse Türkçe.
- TypeScript, MIT lisansı, İngilizce README ve Türkçe `docs/README.tr.md`; kullanıcının diğer repolarındaki düzen.
- Testler gerçek Postgres ile, Docker gerektirmeden.

## Yapıcıya bırakılanlar

Geçmişin yapısı ve süreçler arası iletişim. Yazılan tablo satırını öğrenme yöntemi. Next.js'in içine aldığı kütüphaneyi görme yöntemi. Kartın görsel tasarımı. Biçim sadeleştirmenin ayrıntıları. Alt tuşunun çakıştığı yerde yedek kısayol.

## Ön denetimde değişenler

Kod yazılmadan önce plan gerçek Next.js, Vite, Prisma 5, 6 ve 7, Drizzle, Postgres ve Chrome üzerinde denendi. Bu belgede yalnız şu cümleler değişti; öbür düzeltmeler plandadır.

- **Kartta "düğmesi" kelimesi yok.** Ad bir formun adı da olabiliyor; tırnak içindeki ad yeterli.
- **Kopyalanan metindeki sebep cümlesi.** "150'yi", "/api/daily'nin" gibi ekler değere göre değişir ve çoğunda yanlış çıkar. Yeni cümlede ek gerekmiyor.
- **Kayıt olmadı, istek 200 dönse de söylenebilir.** AI'ın yazdığı kod veritabanı hatasını çoğu kez yakalayıp ekrana mesaj basıyor; ilk hâliyle araç bu hatayı kaçırırdı.
- **Ekran eski ve Kayıp yazma daraldı.** İlk hâlleri sağlam sayfalarda da teşhis veriyordu: çift tıklanan kaydet düğmesi, sayfayı açan isteğin artırdığı ziyaret sayacı. Bedeli: metin tutan bir sütunda kaybolan değişiklik, satır bütünüyle geri yazılmadıysa söylenmez.
- **Güçlü eşleşme de yanılabilir, ölçüldü.** Bilerek zor seçilmiş 348 metinde güçlü eşleşmelerin 141'i doğru, 7'si yanlış. Yanlışların hepsinde koda yazılmış bir sabit ya da hesapla çıkan bir sayı, bir kayıttaki değerle aynı; bu, sayfadan anlaşılamıyor. 18 sayfadaki hedef (sıfır yanlış güçlü eşleşme) değişmedi.
- **Araçsız çalışan ikinci sunucu.** Sayfanın isteği, araçsız açılmış başka bir yerel sunucuya geçiyorsa "Kayıt olmadı" denmez; oradaki yazmayı araç göremez.
- **Kapsam dışına iki şey yazıldı:** Vite'ın HTTPS sunucusu ve form alanlarındaki değerler. Araç ikisini de görünce söyler.

## Yapım sırasında değişenler

Her parçayı yazan ajandan başka bir ajan inceledi ve bulduğunu gerçek Postgres'te ya da tarayıcıda gösterdi. Aşağıdaki kurallar bu yüzden değişti; hepsi yanlış bir şey söylemektense susmayı seçiyor.

- **Güçlü eşleşme.** Bir paketin fiyatı 20, oyuncunun parası da 20 ise paketin fiyatı oyuncunun parası sanılabiliyordu. Artık metne en yakın veri de hücreyi doğrulamalı. Metinle o veri arasında sayfanın kendi durumu aynı değeri tutuyorsa (adet seçici, sayfa numarası) eşleşme zayıf sayılır. Bedeli: zor metinlerde 2 doğru güçlü eşleşme zayıfa düştü.
- **Ekran eski.** Koda yazılmış "pending" gibi bir metin, eski bir cevapta aynı değer geçti diye eski sayılabiliyordu. Sayfanın arkada artırdığı sayaçlar da öyle. İlk değerini sunucudan alıp sonra kendi güncelleyen sayfalarda da (`useState(initial)`) sayfanın şu an tuttuğu değere bakılır, güncelse "eski" denmez. Ama yeni değeri yalnız bir giriş kutusu ya da taslak tutuyorsa yanındaki eski metin yine eski sayılır. Bir listeyi süzen durum adı ("Durum: bekleyen"), son satır listeden çıktı diye eski sayılmaz. Bedeli: tıklamadan çok sonra başlayan bir kaydetme isteğinin eskittiği değer ve liste cevabından kopyalanmış bir sözcük söylenmez.
- **Tek haneli sayılar.** Sayfadaki veri hücreyi doğrulamıyorsa 7 gibi bir sayı için sebep söylenmez; 1, 2, 3 çoğu sayfada adet ya da sayfa numarasıdır. Geçmiş ve güncel değer yine görünür. Bedeli: 12 hatadan biri (sunucuda çizilen sayfada eskiyen bir 7) sebepsiz kalıyor.
- **Kayıp yazma.** Son yazan araya giren değeri zaten görmüşse söylenmez. İki süreç aynı hücreyi 100 ms içinde yazdıysa ve sıraları değerlerden anlaşılmıyorsa da söylenmez; doğru çalışan 40 satın almanın 11 ile 31'i arasında yanlış alarm veriyordu.
- **"Olabilir" diyen satır.** Satırı ya da sütunu kesin bilinmeyen yazmalar artık kesin yazan gibi gösterilmiyor. Prisma'nın kendiliğinden güncellediği tarih sütunları (`@updatedAt`) da buraya girer, çünkü çalışma anında hangi sütun olduğu anlaşılmıyor.
- **Şema değiştiren bağlantılar.** Uygulama bağlantıda `set search_path` çalıştırdıysa, şemasız yazılmış tablo adı hangi tabloyu gösterdiği bilinmeden kullanılmaz.
- **Bir istekte oluşturulup sonra zamanlayıcıyla çalışan Drizzle sorgusu.** İsteğin cevabı gittiyse sorgu artık o isteğe yazılmaz.
- **Çalışırken değişen dosya.** Eski kodu çalıştırmaya devam eden bir işlem için yeni dosyadan yanlış satır gösterilmez, satır boş kalır.
- **Aynı yola giden iki istek.** Yalnız kullanıcısı ya da filtresi farklı iki cevap aynı sayılıyor, güçlü eşleşme yanlış satırı gösterebiliyordu. Artık adresin tamamı ve gönderilen metin de karşılaştırılıyor. İkisi de sayfadan çıkmaz.
- **Tünel.** ngrok gibi bir tünelden gelen istekler reddedilir, çünkü sayfayı dışarıdan açan biri de geçmişe soru sorabiliyordu. Araç bu yüzden tarayıcıda açılan Codespaces ve VS Code tünellerinde çalışmaz.
- **Gizlenen değerler.** Liste genişledi: doğrulama kodu, kartın güvenlik kodu, IBAN, oturum kimliği, çerez. Adı ve değeri ayrı sütunlarda duran ayar tablolarında satırın adına da bakılır. Adı `key` olan bir sütunda yalnız en çok üç kısa sözcükten oluşan değerler açık yazılır; davet, lisans, kupon ve oturum tablolarında o da yazılmaz. Adresteki uzun rastgele parçalar gizlenir. AI'a giden metinde başka satırların kimliği yalnız sayı ya da üretilmiş kimlikse geçer.
- **Şimdiki değer.** Araç bunu kendi bağlantısından okur. Prisma'nın adresi bir kez çözülüp o bağlantıya açıkça verilir; yoksa başka bir müşterinin veritabanı okunabiliyordu. Bağlantısını `stream` ile kuran uygulamalarda (Cloud SQL gibi) araç da kendi bağlantısını aynı fonksiyonla açar. Böyle iki havuz, veritabanlarının aynı olduğu anlaşılana kadar ayrı geçmiş tutar. Bağlantı yarım saniye sonra kapanır; ilk hâlinde 5 saniye açık kalıp `DROP DATABASE`'i bekletiyordu.
- **Geçmiş dolunca** önce kendini tekrarlayan okumalar unutulur. Yoksa sürekli yenilenen bir pano birkaç dakikada kendi ilk değerlerini kaybediyordu.
- **Alt basılıyken klavye.** Fareyle yapılmayan tıklamalar, yani kısayollar ve erişim tuşları, uygulamaya ulaşır. Alt basılı tek bir tıklama, klavye o sırada başka bir penceredeyken de kartı açar.
- **Kartın yeri.** Kutu, React sayfayı devralana kadar `<body>`'nin sonunda bekler. Daha erken eklenince React 18 sayfaları baştan çiziyordu. Sayfa açılırken açık olan bir menünün ya da pencerenin içindeyse React onu görmez.
- **Hata izinde bir satır.** `pg`'nin geri çağırması içinde oluşan bir hatanın izinde araçtan da bir satır görünür.
- **Windows'ta satır sonu.** İçinde satır sonu olan bir argüman kabul edilmez ve araç bunu söyler; `cmd.exe` böyle bir komutu yarıda kesiyor.
- **İç içe işlemler.** Bir işlemin içindeki işlem geri alınınca yalnız onun yazmaları silinir. `RELEASE` da izlenir; yoksa yan yana iki iç işlemde veritabanında olmayan bir yazma geçmişte kalabiliyordu.
- **Veritabanının kendi değiştirdiği değerler.** Veritabanının hesapladığı bir sütuna ya da tetikleyicisi olan bir tabloya yazılan değer, dönen satır doğrulamadıkça kesin sayılmaz. Tetikleyici yalnız çalıştığı işlem için (ekleme, değiştirme, silme) hesaba katılır.
- **Toplayıcı kendini kanıtlar.** Uygulama, değerleri toplayıcıya yalnız o rastgele bir soruyu ortak anahtarla doğru cevaplayınca gönderir. Yoksa kapanmış bir toplayıcının portunu alan başka bir program geçmişi öğrenebilirdi.
- **Ortak geçmiş yalnız aynı sürümler arasında.** Aracın farklı iki sürümüyle açılmış terminaller ayrı geçmiş tutar; eski sürüm yeni bir olayı yanlış okuyabilir.
- **Sayfanın kendi güvenlik kuralı.** `Content-Security-Policy`, sayfanın kendi sunucusuna istek göndermesini yasaklıyorsa araç hiç soru göndermez ve kart sebebini yazar. Kural sayfanın başlığında da `<meta>` içinde de okunur.
- **Veritabanı görülmediyse.** Uygulamadan hiç sorgu gelmediyse kart "bulamadım" ya da "kayıt olmadı" demez, izleyebildiği bir kütüphane görmediğini söyler. Terminal de aynısını bir satırla yazar.
- **Sorguları gönderen yardımcı fonksiyon.** Uygulamaların çoğu bütün sorgularını tek bir fonksiyondan gönderir (`lib/db.ts`; `pg`'nin kendi belgesi de bunu önerir). İlk hâliyle kart her değer için o fonksiyonun satırını yazıyordu ve asıl vaat kayboluyordu. Artık sorgunun metnini yazan satır gösterilir; metin hiçbir satırda yoksa farklı türde sorgular gönderen fonksiyon yerine onu çağıran satır. Bedeli: üçten çok iç içe yardımcıda ya da SQL'i hiç görünmeyen bir yardımcının ilk sorgusunda yardımcının satırı kalabilir.
- **Bellek sınırı.** Toplayıcının alabildiğinden hızlı okuyan bir uygulama (dışa aktarma, yük testi) bekleyen kayıtlar yüzünden belleksiz kalıp kapanabiliyordu. Artık en çok yaklaşık 32 MB bekler. Aşılınca önce en eski okumalar bırakılır, yazmalar en sona kalır ve kart eksik bir şey olduğunu söyler.
- **Uygulamanın bağlantı hakkı.** Araç, uygulamanın her sürecinde aynı anda en çok üç veritabanı bağlantısı açar. İlk hâlinde her `new PrismaClient()` için bir bağlantı açıyor, sınırı düşük bir veritabanında uygulamaya yer bırakmıyordu.
- **`prisma dev`.** Bu komutun açtığı veritabanı (PGlite) ikinci bir bağlantıyı kaldırmıyor, uygulama açılmıyordu. Araç orada hiç bağlanmaz, hücreleri gösteremediğini terminale yazar.
- **Eski değeri bilerek gösteren sayfa.** Bir metnin güncel değeri göstermesi gerekip gerekmediği sayfadan anlaşılmıyorsa (bildirim, geçmiş, "sipariş silindi" sayfası) sebep söylenmez ve sarı çizgi çekilmez. Kart hücrenin değiştiğini yine yazar. Bedeli: liste cevabından kopyalanmış bir sayı eskise de sebepsiz kalır.
- **Metnin yanındaki sözcükler.** AI'a giden metne etiket, başlık, sayfa adresi ve düğme adı da girer. Bunların içinde bir anahtar ya da parola geçiyorsa orada da gizlenir.
- **Araç sayfadan sonra başladıysa** ya da sayfanın okuduklarının bir kısmını unuttuysa kart "bulamadım" demekle kalmaz: ilkinde sayfayı yenilemeni ister, ikincisinde her şeyi görmediğini yazar.
- **Alt basılıyken tıklama.** Sayfadaki her tıklama araca aittir; değerin biraz yanına basınca uygulamada bir şey satın alınmaz ya da silinmez. Yalnız çizim alanları (`<canvas>`) uygulamada kalır.
- **Bir tıklama, birkaç istek.** Bir düğme iki istek gönderdiyse kart ve köşedeki yazı ikisine birlikte bakar. Önce hata veren istek anlatılır, öbürü başarılı diye hata gizlenmez.
- **Geri alınan işlem.** Bütün yazmaları geri alınmış bir istek 200 dönse de "kayıt olmadı" sayılır. Bedeli: yazmayı bilerek geri alan bir deneme çalıştırması da öyle görünür.
- **Emin olunmayan kaynakta sebep yok.** Eşleşme güçlü değilse ve onu yalnız sayının aynı olması destekliyorsa kart geçmişi gösterir ama sebep söylemez. Bir kaydın bir kısmı kaçırıldıysa (yoğun yük, geç konuşan ikinci sunucu) da böyle. Yanlış bir sebep AI'ı sağlam koda gönderir.
- **Araca görünmeden değişen değer.** Bir yazmadan sonra başka bir değer okunduysa o yazma artık "Yazan" diye gösterilmez.
- **Sayımlar.** "12 sipariş" yazısı, numarası 12 olan siparişe bağlanabiliyordu. Artık bir tablo numarasına yalnız sayı eşit diye kaynak denmez; "sayım ya da o kaydın numarası olabilir" yazılır.
- **Kısaltılmış sayılar.** 57,3 B gibi bir yazı yüzlerce sayıya uyar. Sayının tamamı sayfanın verisinde yoksa eşleşme zayıf sayılır.
