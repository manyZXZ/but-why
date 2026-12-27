# But Why

Çalışan uygulamanda yanlış duran değere Alt ile tıkla. Veritabanında hangi hücreden geldiğini, onu hangi kod satırının yazdığını ve olası sebebi gör.

```sh
npx but-why npm run dev
```

Koduna da ayarlarına da dokunmazsın.

![Sayfada Coins 20 yazıyor. Yanındaki But Why kartı yazanı "Buy", app/api/buy/route.ts:17 olarak, ondan önceki değeri 150 olarak, olası sebebi kayıp yazma olarak gösteriyor.](assets/card.tr.png)

Oyuncunun 50 coini vardı. 30'luk bir alışveriş yaparken günlük ödül 100 ekledi, yani 120 kalmalıydı. Ekranda 20 yazıyor. Kart, bunu yazan satırı ve olası sebebi gösteriyor.

[English](../README.md)

## Neden var

Kodu AI yazıyorsa ve ekrandaki sayı yanlışsa, ona diyebileceğin tek şey "bu yanlış, düzelt" olur. AI o sayının hangi kayıttan geldiğini, kimin yazdığını, son isteğin hata verip vermediğini görmez. Tahmin yürütür.

But Why bunları çalışan uygulamandan öğrenir ve kanıtı sana metin olarak verir.

## Kullanımı

1. Her zamanki komutunun başına `npx but-why` ekle. Ön yüzle sunucu ayrı terminallerde çalışıyorsa ikisine de ekle, tek bir geçmişte birleşirler.
2. Uygulamayı tarayıcıda aç, **Alt** tuşunu basılı tut. Kaynağı bilinen değerlerin altı çizilir. Ekranda eskimiş kalan değer sarı yanar. Köşede son işlemin nasıl bittiği yazar.

   ![Alt basılıyken aynı sayfa: adın ve coin sayısının altı çizili, köşede son işlem.](assets/xray.tr.png)

3. Bir değere **Alt+tıkla**. Kartta kaynağı, ne zaman okunduğu, hangi satırın yazdığı ve önceki hâli durur.
4. **AI için kopyala** düğmesine bas, metni Claude Code'a, Cursor'a ya da kullandığın başka bir asistana yapıştır. Karttaki **AI'a gidecek metin**, neyin kopyalanacağını önce olduğu gibi gösterir.

Alt'a iki kez basarsan mod kilitlenir, Esc kapatır. Görmeyi beklediğin şey ekranda hiç yoksa köşedeki son işleme tıkla.

Resimdeki karttan kopyalanan metin:

```text
Ekrandaki değer: 20 (sayfa /client, "Coins" yazısının yanında)
Kaynak: users.coins, id = u1 (güçlü eşleşme)
Geçmiş, yeniden eskiye:
  20   POST /api/buy    app/api/buy/route.ts:17   (50 okumuştu: route.ts:10)
  150  POST /api/daily  app/api/daily/route.ts:9
Olası sebep: kayıp yazma. /api/daily 150 yazdı, /api/buy bunu görmeden üstüne yazdı.
Görev: Önce bu sebebi koddan doğrula, sonra düzelt. İlgisiz koda dokunma.
```

Kart tarayıcının, terminal de kabuğunun dilinde konuşur. İkisinde de Türkçe ve İngilizce var.

## Ne söyler

| Teşhis | Ne zaman |
|---|---|
| **Kayıt olmadı** | Son tıklaman bir istek gönderdi ama araç onaylanmış bir yazma görmedi: istek hata döndü, yazma hata verdi ya da geri alındı, veya 0 satır değiştirdi. |
| **Ekran eski** | Sayfa hücreyi okuduktan sonra hücre değişti, ekranda hâlâ eski değer duruyor. |
| **Kayıp yazma** | Son yazan istek değeri önceden okumuştu, araya başka bir istek girip yazdı, son yazma bunu görmeden üstüne yazdı. |

"Kayıt olmadı" yalnız aracın gördüğünü anlatır. Öbür ikisi doğru hücrenin bulunmasına bağlıdır. Bu yüzden kart onlara "olası sebep" der ve eşleşmenin gücünü de gösterir. Üçü de uymuyorsa geçmişi görürsün, sebep yazmaz.

### Ne kadar emin

| Kartta yazan | Anlamı |
|---|---|
| güçlü eşleşme | Değer, sütun adı ve satırın kimliği sayfaya birlikte gelmiş. |
| zayıf eşleşme | Değer tek bir hücreyle aynı, başka iz yok. Sunucuda çizilen sayfalarda sık görülür. |
| önbellekten gelmiş olabilir | Sayfa bu hücreyi okumadı, ama aynı oturumdaki eski bir istek okumuştu. |
| hücre listesi | Birden çok hücre uyuyor. Doğrusunu sen seçersin. |
| hesaplanmış ya da bulunamadı | Değer hiçbir hücrede olduğu gibi durmuyor. Kart bunun yerine okunan satırları sıralar. |

Araç hiçbir zaman "kesin" demez. Güçlü eşleşme de yanılabilir: koda yazdığın bir sabit ya da kodun hesapladığı bir sayı, kayıttaki bir değerle aynı çıkabilir. Sayfaya bakarak bunlar ayırt edilemez.

## Nasıl çalışır

Komut, uygulamanın Node süreçlerine küçük bir modül yükler. Modül `pg`, Drizzle ve Prisma yüklenirken araya girer, gördüklerini `127.0.0.1` üzerindeki toplayıcıya gönderir. Toplayıcı `but-why` komutunun içinde çalışır: SQL'i Postgres'in kendi ayrıştırıcısıyla okur, geçmişi bellekte tutar, tıkladığın değerin kaynağını bulur. Sayfaya eklenen bir betik de tıklamayı yakalayıp kartı çizer.

Araç SQL'ini değiştirmez, sorgunu ikinci kez çalıştırmaz. Hücrenin güncel değerini göstermek için veritabanına kendine ayrı bir bağlantı açar ve yalnız okur. Araçta bir hata çıkarsa kendini kapatır, uygulaman çalışmayı sürdürür.

## Neyle çalışır

| | |
|---|---|
| Node | 22.15 ve sonrası |
| Veritabanı | Postgres |
| Kütüphaneler | `pg`, Drizzle (`pg` üzerinde), Prisma 5, 6 ve 7 (Prisma 7'de `@prisma/adapter-pg` ile) |
| Web | Turbopack ile Next.js 16, ya da Express, Fastify veya Hono ile birlikte Vite |
| React | 18 ve 19 |
| İşletim sistemi | Windows 11'de denendi. macOS ve Linux'ta henüz denenmedi. |

## Neler denendi, neler ölçüldü

Hepsi Windows 11'de, Ryzen 7 9700X işlemcili bir bilgisayarda.

- **Next.js 16.5.3.** Ekrandaki değerden onu okuyan ve yazan kod satırlarına Drizzle 0.45.4, Prisma 7.10.1 ve Prisma 6.19.3 ile ulaşıldı. Node 22.15.0, 22.24.0, 24.24.0 ve 26.15.1 ile denendi. Ayrıntılar [gate.md](gate.md) dosyasında.
- **18 örnek sayfa.** Next.js ile; 12'sinde bilerek konmuş bir hata var, 6'sı sağlam. 11 hatada sebep de kod satırı da doğru çıktı. Kaçan hata, sunucuda çizilen bir sayfadaki tek haneli bir sayıydı. Sağlam sayfaların hiçbirinde sebep yazılmadı. 88 güçlü eşleşmenin 88'i doğruydu. Prisma ile yazılan sayfalar Prisma 5, 6 ve 7'de aynı sonucu verdi.
- **Vite 8.4.6.** Kart ve kopyalanan metin Express, Fastify ve Hono ile kontrol edildi.
- **İlk kart.** Next.js ve Drizzle örneğinde komuttan karta iki ölçümde 5,5 ve 5,8 saniye. Uygulamanın paketleri kuruluydu, araç kurulu değildi.
- **Paket.** Sıkıştırılmış hâli 360 KB.
- **Eşleştirme.** Bilerek zor seçilmiş 348 metinde güçlü eşleşmelerin 141'i doğru, 7'si yanlıştı. Yanlışların her biri, sayfanın uydurduğu ya da sunucunun hesapladığı ve satırda da bulunan bir sayıydı.
- **Yük.** 1.000 `pg` sorgusu Node 26.15.1'de 225 ms, Node 22.15.0'da 341 ms daha uzun sürdü.

## Bilinen sınırlar

macOS ve Linux'ta henüz denenmedi.

- Form alanlarına bakılmaz. Toplam gibi hesaplanan bir değerin geçmişi ve sebebi çıkmaz.
- Sunucuda çizilen sayfalarda eşleşme çoğu kez zayıftır, tek haneli bir sayıya da sebep yazılmaz.
- Araç açılmadan önceki ya da uygulamanın dışından gelen yazmalar geçmişte yoktur.
- Yalnız Postgres izlenir: `pg`, Prisma ve `pg` üzerindeki Drizzle. `pg.native`, başka veritabanları ve tarayıcıdan doğrudan Supabase izlenmez.
- Yalnız kendi bilgisayarında, `localhost` ya da `127.0.0.1` ile açılan sayfada çalışır. Tünel arkasında, Codespaces'te ve tarayıcıda açılan VS Code tünelinde çalışmaz.
- Content-Security-Policy'si betiği engelleyen sayfaya betik eklenmez. Terminale bunu yazar.
- Next.js 15'te `next dev` webpack ile çalışır, bu desteklenmez: `next dev --turbopack` kullan.
- Edge ortamı, HTTPS'li Vite ve Node dışı sunucular çalışmaz.
- Artı eksi düğmelerine art arda hızlı basmak kayıp yazma olarak görünebilir.
- Fare gerekir. Kart klavye odağını almaz.
- Turborepo yalnız listelenen değişkenleri geçirir: `globalPassThroughEnv` içine `NODE_OPTIONS` ve `BUT_WHY_*` ekle (belgesinden alındı, denenmedi).

Listenin tamamı [limits.md](limits.md) dosyasında (İngilizce).

## Gizlilik

- Her şey bilgisayarında kalır. Hesap yok, bulut yok, telemetri yok.
- Geçmiş yalnız bellekte durur. Komut kapanınca silinir, dolunca en eski kayıtlar düşer.
- Toplayıcı yalnız `127.0.0.1` adresini dinler. Betik yalnız aynı bilgisayardan açılan sayfaya eklenir.
- Kopyalanan metinde tıkladığın değer ve geçmişi, yanındaki etiket, tablo ve sütun adları, satırın kimliği, dosya yolları ve parametreleri atılmış istek adresleri bulunur. Yazma hata verdiyse veritabanının hata metni de girer.
- Metne başka satırlar gerekiyorsa yalnız sayıları, tarihleri, doğru/yanlış değerleri ve üretilmiş kimlikleri girer. On ve daha çok haneli sayılar girmez.
- Maskeleme ada bakar. Parola, token, API anahtarı, secret, hash, tek kullanımlık ve kurtarma kodu, oturum kimliği, çerez, kart numarası ve IBAN gibi adlanmış sütunlar maskelenir. Anahtar ve değer sütunlu bir ayar tablosunda böyle bir adın yanındaki değer de maskelenir.
- Başka adla tutulan bir sır maskelenmez, yapıştırmadan önce metne bak.
- `NODE_ENV=production` iken hiçbir şey izlenmez.

## Geliştirme

```sh
npm ci
npm run build
npm test
```

Ayrıntılar [CONTRIBUTING.md](../CONTRIBUTING.md) dosyasında. Güvenlik bildirimi için [SECURITY.md](../SECURITY.md).

## Lisans

[MIT](../LICENSE)
