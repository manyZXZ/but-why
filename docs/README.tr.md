# <img src="https://raw.githubusercontent.com/manyZXZ/but-why/HEAD/docs/assets/logo.png" width="36" align="top" alt=""> But Why

![But Why. Yanlış değere Alt ile tıkla, onu hangi kod satırının yazdığını gör. Yanında aracın "Why 20?" kartı: kaynak, değeri yazan satır ve olası sebep.](assets/banner.png)

Çalışan uygulamanda yanlış duran değere Alt ile tıkla. Veritabanında hangi hücreden geldiğini, onu hangi kod satırının yazdığını ve olası sebebi gör.

Node ya da Python ile çalışan, Postgres, MySQL ya da SQLite kullanan web uygulamaları için bir geliştirme aracı. Node'da MongoDB ile de çalışır. Kendi bilgisayarında çalışır, kanıtı AI'ına vereceğin metin olarak çıkarır.

```sh
npx @dotgist/but-why npm run dev
```

Önceden bir şey kurman ya da ayarlaman gerekmez, koduna da ayarlarına da dokunmazsın. Projende kalsın istersen `npm i -D @dotgist/but-why` yaz. Komut aynı kalır.

Python uygulaması da aynı şekilde açılır, örneğin `npx @dotgist/but-why flask run` ile. Ayrıntısı [Python ile](#python-ile) başlığında.

AI modeli, hesap ya da API anahtarı gerekmez. Kart AI olmadan da çalışır, metni bir AI'a verip vermemek sana kalmış.

![Sayfada Coins 20 yazıyor. Yanındaki But Why kartı yazanı "Buy", app/api/buy/route.ts:17 olarak, ondan önceki değeri 150 olarak, olası sebebi kayıp yazma olarak gösteriyor.](assets/card.tr.png)

Oyuncunun 50 coini vardı. 30'luk bir alışveriş yaparken günlük ödül 100 ekledi, yani 120 kalmalıydı. Ekranda 20 yazıyor. Kart, bunu yazan satırı ve olası sebebi gösteriyor.

[English](../README.md)

## Neden var

Kodu AI yazıyorsa ve ekrandaki sayı yanlışsa, ona diyebileceğin tek şey "bu yanlış, düzelt" olur. AI o sayının hangi kayıttan geldiğini, kimin yazdığını, son isteğin hata verip vermediğini görmez. Bunları koddan çıkarması gerekir.

But Why bunları çalışan uygulamandan öğrenir ve kanıtı sana metin olarak verir.

## Kullanımı

1. Her zamanki komutunun başına `npx @dotgist/but-why` ekle. Ön yüzle sunucu ayrı terminallerde çalışıyorsa ikisine de ekle, tek bir geçmişte birleşirler.
2. Uygulamayı tarayıcıda aç, **Alt** tuşunu basılı tut. Kaynağı bilinen değerlerin altı çizilir. Ekranda eskimiş kalan değer sarı yanar. Köşede son işlemin nasıl bittiği yazar.

   ![Alt basılıyken aynı sayfa: adın ve coin sayısının altı çizili, köşede son işlem.](assets/xray.tr.png)

3. Bir değere **Alt+tıkla**. Kartta kaynağı, ne zaman okunduğu, hangi satırın yazdığı ve önceki hâli durur.
4. **AI için kopyala** düğmesine bas, metni Claude Code'a, Cursor'a ya da kullandığın başka bir asistana yapıştır. Karttaki **AI'a gidecek metin**, neyin kopyalanacağını önce olduğu gibi gösterir.

AI'ın kopyala yapıştır olmadan [But Why'a kendisi de sorabilir](#aiın-kendisi-sorsun).

Alt'a iki kez basarsan mod kilitlenir, Esc kapatır. Görmeyi beklediğin şey ekranda hiç yoksa köşedeki son işleme tıkla.

Resimdeki karttan kopyalanan metin:

```text
Ekrandaki değer: 20 (sayfa /client, "Coins" yazısının yanında)
Kaynak: users.coins, id = u1 (güçlü eşleşme)
Okundu: GET /api/me, app/api/me/route.ts:7
Geçmiş, yeniden eskiye:
  20   POST /api/buy    app/api/buy/route.ts:17   (50 okumuştu: route.ts:10)
  150  POST /api/daily  app/api/daily/route.ts:9
Olası sebep: kayıp yazma. /api/daily 150 yazdı, /api/buy bunu görmeden üstüne yazdı.
Görev: Önce bu sebebi koddan doğrula, sonra düzelt. İlgisiz koda dokunma.
```

### Python ile

Python 3.11 ya da sonrası gerekir. Komutun kendisi Node ile çalıştığı için [Node.js](https://nodejs.org) 22.15 ya da sonrası da gerekir, `npx` onunla birlikte gelir. Uygulamanı açan komutun başına ekle, sanal ortamın her zamanki gibi etkin olsun:

```sh
npx @dotgist/but-why python manage.py runserver
npx @dotgist/but-why flask run
npx @dotgist/but-why uvicorn main:app --reload
```

Python projene ya da sanal ortamına bir şey kurmazsın. Uygulamayı tarayıcıda aç. Terminalde `but-why: hazır: sayfada Alt'ı basılı tutup bir değere tıkla` yazınca araç çalışıyor demektir.

Django, Flask ve FastAPI'yi `sqlite3`, `psycopg` 3, `psycopg2`, PyMySQL ya da mysqlclient ile izler, Django ORM ve SQLAlchemy üzerinden de [[CHECK: Django over PyMySQL, fix round 1 of is/mysql]]. Django ya da Jinja şablonuyla çizilen sayfalarda eşleşme çoğu kez zayıftır. Django'nun hazır görünümlerinde (`ListView` gibi) kart isteği gösterir, kod satırını göstermez.

Ön yüzün Vite ise ve Windows'ta çalışıyorsan, onu ve `uvicorn --reload` komutunu iki ayrı terminalde, ikisini de araçla aç. Python'da nelerin çalışmadığı [limits.md](limits.md#python) dosyasında yazıyor (İngilizce).

### AI'ın kendisi sorsun

But Why aynı zamanda bir MCP sunucusudur, yani MCP bilen bir asistan metni kendisi alabilir. Claude Code için projenin klasöründe bir kez şunu çalıştır:

```sh
claude mcp add but-why -- npx @dotgist/but-why mcp
```

Sunucularını bir JSON dosyasından okuyan asistanlar için:

```json
{ "mcpServers": { "but-why": { "command": "npx", "args": ["@dotgist/but-why", "mcp"] } } }
```

Sonra uygulamanı her zamanki gibi But Why ile başlat, yanlış değere Alt+tıkla ve "tıkladığım değer yanlış, neden?" yaz. AI'ın iki şey sorabilir:

| Araç | Cevap |
|---|---|
| `clicked_value` | En son açtığın kartın metni, istenirse son beş kartınki. |
| `last_action` | Sunucuya değişiklik gönderen son tıklamanın sonucu. Bunun için Alt'a basman gerekmez. |

Yalnız okuyabilir. Aynı anda birkaç proje çalışıyorsa yalnız içinde çalıştığı projeyi duyar.

Kart tarayıcının, terminal de kabuğunun dilinde konuşur. İkisinde de Türkçe ve İngilizce var.

## Ne söyler

| Teşhis | Ne zaman |
|---|---|
| **Kayıt olmadı** | Son tıklaman bir istek gönderdi ama araç onaylanmış bir yazma görmedi: istek hata döndü, yazma hata verdi ya da geri alındı, veya 0 satır değiştirdi. Aynı tıklamanın başka bir isteği bir şey kaydettiyse kart, tıklamanın yalnız bir kısmının kaydedildiğini söyler. |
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
| hesaplanmış ya da bulunamadı | Değer hiçbir hücrede olduğu gibi durmuyor ya da pekâlâ hesaplanmış olabilir, örneğin bir sayım. Kart ne bulduğunu söyler. |

Araç hiçbir zaman "kesin" demez. Güçlü eşleşme de yanılabilir: koda yazdığın bir sabit ya da kodun hesapladığı bir sayı, kayıttaki bir değerle aynı çıkabilir. Sayfaya bakarak bunlar ayırt edilemez.

### Değer veritabanından gelmediyse

Fiyat bir dosyada da yazıyor olabilir. O zaman kart onu projende arar ve üç şeyden birini gösterir:

| Kartta yazan | Ne görürsün |
|---|---|
| elle yazılmış | Dosya ve satır, bir de aynı sayının durduğu başka yerler. Tıkladığın onlar değildir. |
| kodda sabit sayı | Sayının durduğu satır ve onu ekrana yazan satır. Kodda `1499` yazar, ekranda `1.499 TL` görünür. |
| hesaplanmış olabilir | Değeri ekrana yazan satır ve bakılacak değerin adı. Araç hesabın kendisini görmedi. |

AI'a giden metinde de aynı satırlar yazar, böylece aynı sayının başka bir yerdeki eşini yanlışlıkla değiştirmez. Bu, veritabanı olmayan bir uygulamada da çalışır. Birkaç yerden hangisi olduğu anlaşılmıyorsa kart "olası eşleşme" der ve hepsini sayar.

## Nasıl çalışır

Komut, uygulamanın Node ve Python süreçlerine küçük bir modül yükler. Modül, veritabanı kütüphanenin sorgularını izler, geçmişlerini bellekte tutar, sayfana da tıklamayı yakalayıp kartı çizen bir betik ekler.

Sorgunu değiştirmez, ikinci kez çalıştırmaz. Hücrenin güncel değerini göstermek için veritabanına kendine ayrı bir bağlantı açar ve yalnız okur. Sayfadan kullanılan Supabase'de böyle bir bağlantı yoktur: sayfa, kullanıcısının yetkisiyle kendisi bakar. Bir `delete()` sonrasında da bir kez bakar, çünkü Supabase satırın silinip silinmediğini söylemez. İzlerken sorgular biraz daha uzun sürer. Araçta bir hata çıkarsa kendini kapatır, uygulaman çalışmayı sürdürür.

## Neyle çalışır

| | |
|---|---|
| Node | 22.15 ve sonrası, Python uygulaması için de |
| Python | 3.11 ve sonrası; Django, Flask ya da FastAPI ile. Postgres için `psycopg` 3 ve `psycopg2`, MySQL için PyMySQL ve mysqlclient, SQLite için `sqlite3`. |
| Postgres | 8.0.3 ve sonrası `pg`, 3.3 ve sonrası `postgres` (postgres.js), ikisinin üzerinde Drizzle, Prisma 5, 6 ve 7 (Prisma 7'de `@prisma/adapter-pg` ile) |
| MySQL | 3.9 ve sonrası `mysql2`, üzerinde Drizzle |
| SQLite | `better-sqlite3` 12 ve 13, üzerinde Drizzle |
| MongoDB | 6.12 ve sonrası `mongodb`, 8.10 ve sonrası Mongoose |
| Supabase | Sayfada `@supabase/supabase-js` 2, örneğin `from('players').select()`. Sunucunun onunla sordukları izlenmez. |
| Web | Turbopack ile Next.js 16, SvelteKit, Nuxt, Astro ya da Express, Fastify, Hono gibi bir Node sunucusu; Vite ile ya da Vite olmadan |
| Sayfalar | En güçlü eşleşme React 18 ve 19'da çıkar. Svelte, Vue, Astro ve düz HTML de çalışır, orada zayıf eşleşme daha çoktur. |
| İşletim sistemi | Windows 11'de denendi. Linux ve macOS'ta yalnızca otomatik testler çalıştı. |

## Neler denendi

Örnek sayfaların ve eşleştirmenin sayıları Postgres kullanan Next.js'ten.

- **18 örnek sayfa.** Next.js ile; 12'sinde bilerek konmuş bir hata var, 6'sı sağlam. 11 hatada sebep de kod satırı da doğru çıktı. Sağlam sayfaların hiçbirinde sebep yazılmadı. Prisma 7, 6 ve 5 ile de sonuç aynıydı.
- **Uygulaman.** 9 uygulamanın 87 testi araçla da araçsız da aynı sonucu verdi.
- **Eşleştirme.** Bilerek zor seçilmiş 348 metinde güçlü eşleşmelerin 143'ü doğru, 7'si yanlıştı. Yanlışların her biri, sayfanın uydurduğu ya da sunucunun hesapladığı ve satırda da bulunan bir sayıydı.
- **Sürümler.** Next.js 16.5.3 ile Drizzle 0.45.4, Prisma 6 ve 7 ([ayrıntılar](gate.md)). Vite 8.4.6 ile Express, Fastify ve Hono. SvelteKit 3.7.0, Nuxt 4.7.1 ve Astro 7.5.3.
- **Diğer veritabanları.** MySQL 8.4.6 ile `mysql2` 3.27.0, SQLite ile `better-sqlite3` 13.2.0, MongoDB 8.0.13 ile `mongodb` 6.20.0 ve 7.9.0, Mongoose 8.24.15 ve 9.13.7 denendi. Web paneli olan bir bot (Fastify, Mongoose, Svelte) araçla da araçsız da aynı cevapları ve aynı çıktıyı verdi. Her kütüphane yukarıda yazan en eski sürümüyle de çalıştırıldı, Drizzle 0.33'e kadar. Next.js örneği postgres.js, MySQL, SQLite, MongoDB, Mongoose ve MySQL üzerinde Drizzle ile doğru hücreyi, satırları ve sebebi verdi. SvelteKit, Nuxt, Astro ve Express örnekleri de `pg`, postgres.js, MySQL ve SQLite ile.
- **Supabase.** `@supabase/supabase-js` 2.121.0, Vite'ta ve Next.js 16'da React ile, Supabase'in kullandığı sunucu olan PostgREST 16.8'in arkasındaki Postgres'te denendi. supabase.com'daki bir proje denenmedi.
- **Python.** Python 3.15.3'te Flask 3.1.3, FastAPI 0.170.9 ve Django 6.1.4, Python 3.11.18'de Django 5.2.19 denendi, hepsi SQLite ile, Windows'ta ve Chrome'da. Kart doğru kaydı ve doğru kod satırlarını gösterdi, kaybolan bir yazmada da. FastAPI, Vite'taki React'in arkasında da denendi [[CHECK: the fastapi case of test/integration/vite.test.mjs]]. Postgres'te denenenler: SQLAlchemy 2.1.10 ve `psycopg2` 2.9.13 ile Flask, SQLAlchemy ve `psycopg` 3.3.11 ile FastAPI, `psycopg` ile Django 6.1.4 [[CHECK: fix round 1 of is/postgres, then its browser runs again]]. MySQL 8.4.10'da denenenler: PyMySQL 1.2.4 ile Flask, mysqlclient 2.3.2 ile Django 6.1.4 [[CHECK: fix round 1 of is/mysql and of 5caad2d (is/mysql-kart) joined, then the browser runs again]].
- **Paket.** Sıkıştırılmış hâli 485 KB, 108 dosya. [[CHECK: counted at the join 823e3df, count again at the last one]]

## Bilinen sınırlar

Linux ve macOS'ta yalnızca otomatik testler çalıştı, macOS'ta örnek uygulamalar olmadan. Orada henüz kimse araçla çalışmadı. Python ile orada hiçbir şey çalıştırılmadı. [[CHECK: first CI run]]

- İzlenmeyenler: Postgres dışındaki veritabanlarında Prisma, `node:sqlite`, libSQL (Turso), `mariadb`, `pg.native`, `prisma dev`, Redis, sunucuda `@supabase/supabase-js` ve `@neondatabase/serverless` ile Neon. Supabase ya da Neon veritabanı `pg` veya postgres.js üzerinden her Postgres gibi çalışmalı, ama ikisi de denenmedi.
- Sayfadan kullanılan Supabase'de bir veritabanı fonksiyonunun (`rpc()`), bir trigger'ın ya da başka birinin yazdığı görülmez. Kart, fonksiyonun çağrıldığı yeri söyler.
- MariaDB, Atlas ve sharded MongoDB denenmedi.
- Python'da `asyncpg`, `aiosqlite`, `mysql-connector-python`, MongoDB, bellekteki SQLite, gevent, eventlet ve Celery işçileri desteklenmez. Python 3.12, 3.13 ve 3.14 denenmedi. Sunuculardan yalnız uvicorn ile Flask'ın ve Django'nun kendi sunucusu denendi.
- Yalnız kendi bilgisayarında, `localhost` ya da `127.0.0.1` ile açılan sayfada çalışır. Tünel arkasında ve Codespaces'te çalışmaz.
- Form alanlarına bakılmaz. Toplam gibi hesaplanan bir değerin geçmişi ve sebebi çıkmaz, yalnız onu ekrana yazan satır çıkar.
- Sunucuda çizilen sayfalarda eşleşme çoğu kez zayıftır, tek haneli bir sayıya da sebep yazılmaz.
- Araç açılmadan önceki ya da uygulamanın dışından gelen yazmalar geçmişte yoktur.
- Next.js 15 `next dev` komutunu webpack ile çalıştırır, orada sorgular kaçabilir: `next dev --turbopack` kullan.
- Edge ortamı, HTTPS'li Vite ve Node ile Python dışındaki dillerde yazılmış sunucular çalışmaz.
- Content-Security-Policy'si betiği engelleyen sayfaya betik eklenmez. Terminale bunu yazar. Betiğe izin verip aracın portuna isteği yasaklayan sayfa, her başlatmada bir kez bunun senin bilgisayarın olduğunu onaylamanı ister.
- Artı eksi düğmelerine art arda hızlı basmak kayıp yazma olarak görünebilir.
- Fare gerekir. Kart klavye odağını almaz.
- Turborepo yalnız listelenen değişkenleri geçirir: `globalPassThroughEnv` içine `NODE_OPTIONS` ve `BUT_WHY_*`, Python için `PYTHONPATH` de ekle (belgesinden alındı, denenmedi).

Listenin tamamı [limits.md](limits.md) dosyasında (İngilizce).

## Gizlilik

- Her şey bilgisayarında kalır. Hesap yok, bulut yok, telemetri yok.
- Geçmiş yalnız bellekte durur. Komut kapanınca silinir, dolunca en eski kayıtlar düşer.
- Toplayıcı yalnız `127.0.0.1` adresini dinler. Betik yalnız aynı bilgisayardan açılan sayfaya eklenir.
- Sayfadan kullanılan Supabase'de sayfa, ne sorduğunu ve gelen ilk satırları bilgisayarındaki toplayıcıya bildirir. Anahtar ve kullanıcının oturumu sayfadan çıkmaz.
- Kopyalanan metinde tıkladığın değer ve geçmişi, yanındaki etiket, tablo ve sütun adları, satırın kimliği, dosya yolları ve parametreleri atılmış istek adresleri bulunur. Yazma hata verdiyse veritabanının hata metni de girer.
- `but-why mcp` ile bağladığın bir AI aynı metni, sen önce okumadan alır ve son işlemini istediği zaman sorabilir. Bu kurulumu yapmadıkça ona hiçbir şey gitmez.
- Değer kodunda duruyorsa kodun o satırı da metne girer. Yanındaki sırlar adına ya da biçimine göre maskelenir, Python'da her yazılışta değil ([ayrıntısı](limits.md#secrets-from-python), İngilizce).
- Metne başka satırlar gerekiyorsa yalnız sayıları, tarihleri, doğru/yanlış değerleri ve üretilmiş kimlikleri girer. On ve daha çok haneli sayılar girmez.
- Maskeleme ada bakar. Parola, token, API anahtarı, secret, hash, tek kullanımlık ve kurtarma kodu, oturum kimliği, çerez, kart numarası ve IBAN gibi adlanmış sütunlar maskelenir, listelerin ve JSON'ın içinde de. Anahtar ve değer sütunlu bir ayar tablosunda böyle bir adın yanındaki değer ve Stripe ya da GitHub anahtarı gibi bilinen biçimdeki anahtarlar da maskelenir.
- Başka adla tutulan bir sır maskelenmez, yapıştırmadan önce metne bak.
- Kişisel veriler maskelenmez. E-posta adresi, telefon ya da kimlik numarası; tıkladığın değer, etiket, satırın kimliği, istek yolunun bir parçası ya da hata mesajındaki bir alıntıysa metne girer.
- `NODE_ENV=production` iken hiçbir şey izlenmez. Django'da `DEBUG = False` iken de araç kapanır [[CHECK: fix round 1 of is/asgi]]. Flask ve FastAPI'de böyle bir işaret yok, komutu canlı sunucunun önüne koyma.

## Geliştirme

```sh
npm ci
npm run build
npm test
```

Ayrıntılar [CONTRIBUTING.md](../CONTRIBUTING.md) dosyasında. Güvenlik bildirimi için [SECURITY.md](../SECURITY.md).

## Lisans

[MIT](../LICENSE)
