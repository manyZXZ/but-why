# Daha çok veritabanı ve çatı

Kullanıcının seçimi (28 Aralık 2026): "SQL'leri ekle: önce postgres.js, sonra MySQL ve SQLite; dört çatıyı da teste koyarım."

## Neden

Araç bugün yalnız `pg`, Drizzle ve Prisma ile Postgres'i izliyor. Haftalık indirmelerde `postgres` 45, `mysql2` 28, `better-sqlite3` 18 milyon. Express, SvelteKit, Nuxt ve Astro'da `pg` ile değişiklik yapmadan çalıştığı görüldü, ama bunu tutan bir test yok.

## Hedef

- `postgres` (3 ve 4), `mysql2` (callback ve promise) ve `better-sqlite3` izlenir. Üçünde de Drizzle, kendi satırı ve sütun adlarıyla.
- Kart her birinde bugünkü `pg` ile aynı şeyi gösterir: hücre, okuyan ve yazan satır, önceki değer, şimdi kayıtlı değer, üç sebep (kayıt olmadı, ekran eski, kayıp yazma), geri alınan işlem.
- Express, SvelteKit, Nuxt ve Astro kalıcı testlerde: tek değer, eşit değerli satırları olan bir liste, sunucuda çizilen sayfa.

## Hedef değil

- MongoDB, Redis, Supabase'in tarayıcıdan kullanımı, `@libsql/client`, `node:sqlite`, `mariadb` paketi, PlanetScale'in HTTP sürücüsü.
- MySQL ve SQLite üzerinde Prisma. Araç bunu terminalde söylemeye devam eder.
- Node dışındaki diller.

## Bozulmaması gerekenler

- **Uygulama bozulmaz.** Sonuç, hata, sıra, zamanlama ve işlem davranışı araçsız haliyle aynı kalır. Aracın her hatası `quietly` içinde yutulur.
- **Yanlış cevap, cevapsızlıktan kötüdür.** Metin ya da sonuç kesin değilse satır bilinmiyor denir.
- Aracın kendi sorgusu ayrı bir bağlantıdan gider, yalnız okur, süresi sınırlıdır ve uygulamayı ayakta tutmaz.
- `npx but-why` ile gelen bağımlılık artmaz: sürücüler uygulamanın kendi kopyasından, yeni SQL okuyucu bu depodan.

## Yaklaşımlar

1. **Her sürücü için ince bir dinleyici, ortak geçmiş (seçilen).** Olay biçimi, geçmiş, sebep bulma ve kart aynı kalır. Yeni parça: sürücü başına bir dosya, bir SQL okuyucu, veritabanı başına katalog sorusu.
2. Hazır SQL okuyucu: `node-sql-parser` 92 MB, `sql-parser-cst` GPL. İkisi de `npx` ile inen MIT bir araca uymuyor.
3. Uygulama ile veritabanı arasına vekil sunucu: her dilde çalışır, ama hangi kod satırının ve hangi isteğin sorduğunu göremez. Aracın asıl faydası o.

## Parçalar

- `shared/protocol.ts`: olay ve katalogda `dialect` (`mysql`, `sqlite`; yoksa Postgres). Sütun, kimlik numarası yerine adıyla gelebilir (`from`). `newId`: veritabanının ilk yeni satıra verdiği numara. `names`: adlı parametreler.
- `collector/sql-other.ts`: MySQL ve SQLite için küçük SQL okuyucu; `sql.ts` ile aynı sonucu verir, anlamadığında `null`.
- `collector/cells.ts`: sütunları adıyla bulur, büyük küçük harf ayırmaz, `newId`'yi anahtar sayar.
- `preload/postgres-js.ts`, `preload/mysql.ts`, `preload/sqlite.ts`: dinleyiciler. `preload/reader.ts` içindeki `Questions`: katalog ve tek hücre sorusu.
- Katalogdaki türler, aynı değeri tutan Postgres türünün adını alır (`int` için `int4`, `datetime` için `timestamp`). Böylece değerleri karşılaştıran kod tek kalır.

## Sınama

Gerçek Postgres, gerçek SQLite ve gerçek MySQL. Gerçek MySQL yoksa bu belgede ve sınırlarda açıkça yazılır.
