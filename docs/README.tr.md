# But Why

Çalışan uygulamanda yanlış duran değere Alt ile tıkla. Veritabanında hangi hücreden geldiğini, onu hangi kod satırının yazdığını ve olası sebebi gör.

```sh
npx but-why npm run dev
```

Koduna da ayarlarına da dokunmazsın.

<!-- TODO(round 2): assets/xray.png, Alt basılıyken sayfa -->
<!-- TODO(round 2): assets/card.png, aynı değerin kartı -->

[English](../README.md)

## Neden var

Kodu AI yazıyorsa ve ekrandaki sayı yanlışsa, ona diyebileceğin tek şey "bu yanlış, düzelt" olur. AI o sayının hangi kayıttan geldiğini, kimin yazdığını, son isteğin hata verip vermediğini görmez. Tahmin yürütür.

But Why bunları çalışan uygulamandan öğrenir ve kanıtı sana metin olarak verir.

## Kullanımı

1. Her zamanki komutunun başına `npx but-why` ekle. Ön yüzle sunucu ayrı terminallerde çalışıyorsa ikisine de ekle, tek bir geçmişte birleşirler.
2. Uygulamayı tarayıcıda aç, **Alt** tuşunu basılı tut. Kaynağı bilinen değerlerin altı çizilir. Ekranda eskimiş kalan değer sarı yanar. Köşede son işlemin nasıl bittiği yazar.
3. Bir değere **Alt+tıkla**. Kartta kaynağı, ne zaman okunduğu, hangi satırın yazdığı ve önceki hâli durur.
4. **AI için kopyala** düğmesine bas, metni Claude Code'a, Cursor'a ya da kullandığın başka bir asistana yapıştır. Kart, metni önce olduğu gibi gösterir.

Alt'a iki kez basarsan mod kilitlenir, Esc kapatır. Görmeyi beklediğin şey ekranda hiç yoksa köşedeki son işleme tıkla.

<!-- TODO(round 2): örnek uygulamadan alınmış gerçek bir kopyalanan metin -->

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

Araç SQL'ini değiştirmez, sorgunu ikinci kez çalıştırmaz. Hücrenin güncel değerini göstermek için kendine ayrı, yalnız okuyabilen bir bağlantı açar. Araçta bir hata çıkarsa kendini kapatır, uygulaman çalışmayı sürdürür.

## Neyle çalışır

<!-- TODO(round 2): tabloyu son test koşularıyla karşılaştır -->

| | |
|---|---|
| Node | 22.15 ve sonrası |
| Veritabanı | Postgres |
| Kütüphaneler | `pg`, Drizzle, Prisma 5, 6 ve 7 (Prisma 7'de `@prisma/adapter-pg` ile) |
| Web | Turbopack ile Next.js 16, ya da Express, Fastify veya Hono ile birlikte Vite |
| React | 18 ve 19 |
| İşletim sistemi | Windows'ta denendi. macOS ve Linux'ta henüz denenmedi. |

<!-- TODO(round 2): ölçülen sayılar: komuttan ilk karta süre, paket boyutu, bulunan yerleştirilmiş hatalar, teşhis alan sağlam sayfalar ve hangi sürümlerde -->

## Neyi göremez

- **Başka veritabanları.** MongoDB, Redis, MySQL ve SQLite izlenmez. `postgres`, Neon, libSQL ve Supabase istemcileri de öyle. Projende bunlardan birini görürse terminale yazar.
- **Tarayıcıdan doğrudan Supabase.** Araç yalnız Node sunucunu görür.
- **Node olmayan sunucular**, Next.js'in edge ortamı ve canlı ortam.
- **`next dev --webpack`** denenmedi.
- **HTTPS açık Vite sunucusu** izlenmez.
- **Form alanları.** Kutudaki değer henüz kaydedilmemiş olabilir, kart da oraya bakmadığını söyler.
- **Prisma 5 ve 6'da ham SQL** (`$queryRaw`): hangi tablo olduğu bilinemez. İsteği ve kod satırını görürsün.
- **Araç açılmadan önceki** ya da uygulamanın dışından gelen yazmalar. Kart bu değişikliği görmediğini söyler.
- **Kimliği sorguda geçmeyen satırlar.** Birincil anahtar ne sonuçta ne koşulda varsa yalnız tablo ve sütunu görürsün, geçmiş ve teşhis çıkmaz.

<!-- TODO(round 2): son testlerde düşen bir kurulum varsa buraya -->

## Gizlilik

- Her şey bilgisayarında kalır. Hesap yok, bulut yok, telemetri yok.
- Geçmiş yalnız bellekte durur. Komut kapanınca silinir, dolunca en eski kayıtlar düşer.
- Toplayıcı yalnız `127.0.0.1` adresini dinler. Sayfayı başka bir cihazdan, örneğin aynı ağdaki telefondan açarsan betik eklenmez.
- Kopyalanan metinde tıkladığın değer ve geçmişi, yanındaki etiket, tablo ve sütun adları, satırın kimliği, dosya yolları ve parametreleri atılmış istek adresleri bulunur. Başka satırlar da gerekiyorsa yalnız sayı, tarih ve doğru/yanlış değerleri girer.
- Adı parola, anahtar ya da token olan sütunlar maskelenir. Sırrı başka adlı bir sütunda tutuyorsan maskelenmez, yapıştırmadan önce metne bak.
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
