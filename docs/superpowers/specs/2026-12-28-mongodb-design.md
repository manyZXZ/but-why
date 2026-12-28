# MongoDB ve Mongoose desteği

Kullanıcının kararı (28 Aralık 2026): SQL veritabanlarından sonra eklenecek. Yapımı, `postgres`, `mysql2` ve `better-sqlite3` işi birleşince başlar.

## Neden

Kullanıcının kendi uygulamaları MongoDB'yi Mongoose ile kullanıyor. SQL desteği onlarda kart açtırmıyor. Haftalık indirme: `mongodb` 20,7, `mongoose` 8,2 milyon.

## Hedef

- `mongodb` sürücüsü ve Mongoose izlenir; sürüm aralığı yapım başında sürücünün eski kaynaklarına bakılarak yazılır.
- Kart bugünkü soruları yanıtlar: hangi koleksiyon, hangi belge, hangi alan; okuyan ve yazan satır, önceki değer, şimdi kayıtlı değer, üç sebep.
- Kullanıcının kodunda en çok geçen çağrılar tam çalışır: `find`, `findOne`, `updateOne`, `findOneAndUpdate`, `create`, `save`, `deleteOne`, `updateMany`, `lean`; `$set`, `$inc`, `$unset`, `$setOnInsert`, `$push`, `$pull`, `$addToSet`.

## Hedef değil

- Redis'ten okunan değerler. Önbellekten gelen değerin kaynağı söylenmez, sınırlara yazılır.
- `aggregate` ile hesaplanan değerler: hesaplanmış denir, hücre söylenmez.
- Prisma'nın MongoDB'si, Atlas Data API, change stream.

## Yaklaşımlar

1. **Belge için ayrı olay ve ayrı okuyucu, ortak geçmiş (seçilen).** Sorgu zaten nesne olarak geliyor, SQL okuyucuya gerek yok. Geçmiş, sebep bulma ve kart aynı kalır.
2. Belgeyi satıra çevirip SQL yolundan geçirmek: iç içe alanlar ve diziler bozulur, yanlış cevap doğar.
3. Sürücünün hazır izleme olayları (`monitorCommands`): kod satırını taşımaz, uygulamanın bağlantı ayarını değiştirmeyi gerektirir.

## Parçalar

- **Hücre:** şema yerine veritabanı, tablo yerine koleksiyon, anahtar `_id`, sütun yerine noktalı alan yolu (`settings.prefix`). Kartın metni "tablo" ve "sütun" yerine "koleksiyon" ve "alan" der.
- **Dinleme yeri:** sürücünün her işlemi geçirdiği `executeOperation`. Tekrar denemeler tek işlem sayılır.
- **Satır:** Mongoose sorguyu sonradan çalıştırır, satır sorgunun yazıldığı yerden alınır (Drizzle'daki yol). `save()` ve `create()` çağrıldığı satırı taşır.
- **Hangi belge?** `updateOne({ guildId }, …)` cevabı `_id` vermez. Katalog sorusu her koleksiyonun tekil (unique) indekslerini öğrenir. Süzgeç tekil bir alanı eşitlikle veriyorsa belge bellidir; `_id`'si okunmuş belgelerden ya da aracın kendi bağlantısından bulunur. Değilse belge bilinmiyor denir.
- **Yeni değer:** `$set` değeri verir. `$inc` yalnız sonucu dönen çağrılarda (`findOneAndUpdate`) kesindir, yoksa değer bilinmiyor denir ve şimdi kayıtlı değer okunur.
- **Diziler:** elemanın yeri değişebilir. Kendi `_id`'si olan eleman onunla, olmayan dizinin bütünüyle anılır.
- **İşlemler:** oturumla açılan transaction, bugünkü `tx` olaylarıyla.
- **Kayıt olmadı:** eşleşen belge yok, doğrulama ya da tekil indeks hatası, geri alınan işlem. Eşleşip değişmeyen belge hata sayılmaz.

## Bozulmaması gerekenler

`2026-12-28-more-databases-design.md` içindeki kurallar aynen geçerli. Ek olarak: araç yalnız okur ve kendi bağlantısını açar; uygulama uzak bir sunucuya (Atlas) bağlıysa ona da yalnız anahtarla tek belge sorar.

## Sınama

- Gerçek MongoDB, tek düğümlü replika kümesi (transaction için gerekir). Sunucu bu bilgisayarda yok; indirme kullanıcının iznine bağlı.
- Fastify ve Vite ile küçük bir panel; aynı panelde istek dışından yazan bir bot işi.
- Kullanıcının kendi projeleri, canlı Discord botu ve gerçek veritabanı içerdiği için izinsiz çalıştırılmaz.
