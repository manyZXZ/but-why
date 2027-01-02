import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowed } from './support/speed.mjs';

process.env.TZ = 'Europe/Istanbul';                          // the page of these tests is in UTC+3
const { isSecret, isSecretAt, isSecretPath, leftOut, namesOfParams, roundsTo, sameValue, Secrets, unpacked, ValueIndex, withSecrets } = await import('../dist/shared/value.js');

const languages = ['tr', 'en', 'en-US', 'en-IN', 'hi-IN', 'de', 'de-CH', 'fr', 'fr-CH', 'es', 'es-MX', 'it', 'pt-BR', 'pt-PT', 'nl', 'sv', 'nb', 'da',
  'fi', 'pl', 'cs', 'ru', 'uk', 'hu', 'ro', 'ja', 'zh-CN', 'ko', 'ar', 'ar-EG', 'fa', 'he', 'id', 'vi', 'th'];

test('columns that hold a secret', () => {
  const secret = ['password_hash', 'apiKey', 'reset_token', 'key', 'accesstoken', 'accessTokens', 'hashedpassword', 'recovery_keys', 'privatekey', 'sshkey',
    'userpwd', 'şifre', 'otp', 'Şifre', 'ŞİFRE', 'APIKey', 'api-key', 'private_key', 'webhookSecret', 'cvv', 'refreshToken', 'usage_token_secret', 'gizliAnahtar'];
  const open = ['keyword', 'coins', 'monkey', 'turkey', 'pinned', 'shipping', 'hashtag', 'token_count', 'maxTokens', 'tokenBalance', 'tokens_used', 'hotkey',
    'spinner', 'position', 'asphalt', 'publicname'];
  assert.deepEqual(secret.filter((name) => !isSecret(name)), []);
  assert.deepEqual(open.filter(isSecret), []);
});

test('names of columns and whether their value is hidden, in snake_case and camelCase', () => {
  const secret = `pass user_pass passcode pincode pin_code pw cvc cvv totp otp jwt cookie session_id sid connection_string dsn iban card_number recovery_code recovery_codes
    backup_code backup_codes verification_code reset_code auth_code security_code access_tokens refresh_tokens session_tokens auth_tokens api_tokens device_tokens push_tokens
    reset_tokens stripe_key password_hash session_token two_factor_backup_codes user_session_id api_key2 APIkey used_token
    pwhash confirmation_code access_code invite_code security_answer bearer csrf nonce signature private_pem pem seed_phrase mnemonic wallet_seed magic_link
    database_url database_uri db_url db_uri redis_url redis_uri mongo_url mongo_uri mongodb_uri amqp_url amqp_uri webhook_url webhook_uri slack_webhook_url DATABASE_URL
    credit_card credit_card_no card_no card_number cc_number kart_no kart_numarasi kredi_karti kredi_karti_no connection_url
    sms_code login_code mfa_code 2fa_code two_factor_code activation_code reset_link login_link recovery_phrase
    one_time_code oneTimeCode door_code guvenlik_sorusu_cevabi güvenlikSorusuCevabı yenileme_kodu
    password_for_order password_reset_date api_key_hash_type sms_kodu giris_kodu aktivasyon_kodu api_anahtari
    gizli_soru gizli_cevap dogrulama_kodu guvenlik_kodu onay_kodu davet_kodu kurtarma_kodu doğrulama_kodu güvenlik_kodu GÜVENLİK_KODU`;
  const open = `tokens input_tokens output_tokens total_tokens max_tokens token_price sort_key s3_key object_key storage_key file_key image_key cache_key translation_key content_hash
    file_hash commit_hash pin_count secretary anahtar_kelime pass_rate boarding_pass token_name foreign_key country_code zip_code code status_code error_code token_count api_tokens_used passenger_count compass passed_at
    primary_key salt_per_100g signature_date signature_count token_type pass_count pin_order password_status api_key_type credit_card_type
    card_note cc_email order_status order_count posting_date login_count activation_date connection_status reset_type
    url image_url website_url db_name database webhook_name announcement designature gizli posta_kodu urun_kodu`;
  const wrong = [[secret, true], [open, false]].flatMap(([names, hidden]) => names.split(/\s+/)
    .flatMap((name) => [name, name.replace(/_(\w)/g, (_, letter) => letter.toUpperCase())]).filter((name) => isSecret(name) !== hidden));
  assert.deepEqual(wrong, []);
  // The same inside of JSON, where the name before it can only add to it.
  const inside = [[secret, true], [open, false]].flatMap(([names, hidden]) => names.split(/\s+/).flatMap((name) => [name, name.replace(/_(\w)/g, (_, letter) => letter.toUpperCase())])
    .flatMap((name) => [`config.${name}`, `config.list[#].${name}`]).filter((path) => isSecretPath(path) !== hidden && !/(?:s3|storage|file|translation|primary)Key$/.test(path)));
  assert.deepEqual(inside, []);
  // But so Azure, DeepL, S3 and whoever encrypts each file call a real key. Only in small letters with a line these are the place of a file or the id of a row.
  for (const name of ['storageKey', 'StorageKey', 'storageKeys', 'STORAGE_KEY', 'primaryKey', 'PrimaryKey', 'translationKey', 's3Key', 'fileKey']) assert.deepEqual([isSecretPath(`azure.${name}`), isSecret(name)], [true, false], name);
  const found = new Secrets();
  found.add(['settings'], JSON.stringify({ azure: { storageKey: 'plain words' }, deepl: [{ translationKey: 'more words' }], file: { storage_key: 'cat one', cacheKey: 'cat two', fileHash: 'cat three' } }));
  assert.deepEqual(found.told().secrets, ['plain words', 'more words']);
});

test('names written together in small letters, as Postgres makes them of passHash without quotes, and more words for the same', () => {
  const secret = `passhash pinhash userhash otphash hashedpw dbpass smtppass userpass adminpass rootpass mailpass ftppass otpcode usersessionid sessionid sessionids cardnum card_num usercardnum card_pan cardpan
    ibanno ibannumber cvccode cvv_code verify_code verifycode confirm_code email_code emailcode authorization http_authorization authorization_header conn_str connstr connection_str bcrypt password_bcrypt argon2id
    gizlianahtar apianahtari ozelanahtar erisim_jetonu erisimjetonu erişim_jetonu yenileme_jetonu api_jetonu erisim_jetonlari oturum_id oturumid tek_kullanimlik_kod`;
  const open = `compass bypass trespass passenger passport_country boarding_pass user_passed mail_passed email phone phone_country zip_code postal_code country_code phone_code code error_code status_code pass_rate
    session_count session_idle_time sessionidle card_type card_panel discard_number author authorized_at authorization_status authorization_level user_id user_hashtag coins email_verified email_codec
    jeton jetonlar jeton_sayisi bcrypt_rounds connected_at anahtar_kelime oturum_sayisi oturum iban_count verify_count confirmed_at`;
  assert.deepEqual(secret.split(/\s+/).filter((name) => !isSecret(name)), []);
  assert.deepEqual(open.split(/\s+/).filter(isSecret), []);
});

test('a list has its secrets under a name in the plural', () => {
  for (const name of ['recovery_codes', 'recoveryCodes', 'backup_codes', 'api_keys', 'apikeys', 'tokens', 'refreshTokens', 'jetonlar', 'session_ids', 'passwords']) assert.equal(isSecretPath(`${name}[#]`), true, name);
  for (const name of ['codes', 'tags', 'emails', 'country_codes', 'sort_keys', 'scores']) assert.equal(isSecretPath(`${name}[#]`), false, name);
});

test('under a name like tokens or jeton a number is a count, and a text a secret', () => {
  for (const [path, value, isHidden] of [['tokens', 120, false], ['tokens', '1200', false], ['tokens', '1,200', false], ['tokens', null, false], ['tokens', 'tok-abc', true], ['jeton', 50, false], ['jeton', '50', false], ['jeton', 'ab12cd', true],
    ['tokens.access', 'ab12cd', true], ['tokens.prompt', 12, false], ['usage.tokens', 12, false], ['webhooks.url', 'https://x.y/z', true], ['coins', 'ab12cd', false], ['password', 12, true], ['name', 'tokens', false]])
    assert.equal(isSecretAt(path, value), isHidden, `${path} = ${value}`);
});

const at = '2026-12-07T09:05:00.000Z';                       // 12:05 in the page
const rows = [
  // text, languages, value, whether it is the same
  ['1.234,50 ₺', ['tr', 'en'], '1234.50', true],
  ['$1,234.50', ['en'], 1234.5, true],
  ['1\u202f234', ['fr'], 1234, true],
  ['$19.99', ['en'], 1999, true],
  ['$19.99', ['en'], 19.99, true],
  ['$19.99', ['en'], '1999.00', false],
  ['20', ['tr'], 200, false],
  ['20.000', ['tr', 'en'], 20000, true],
  ['20.000', ['tr', 'en'], 20, false],
  ['20.000', ['tr', 'en'], '20.000', true],
  ['1,500', ['tr'], '1.500', true],
  ['0.500', ['en'], 0.5, true],
  ['12.5', ['en'], 125, false],
  ['0532 123 45 67', ['tr'], '5321234567', false],
  ['05321234567', ['tr'], '5321234567', false],
  ['532 123 45 67', ['tr'], '5321234567', false],
  ['12:30', ['en'], 1230, false],
  ['27.12.2026', ['tr'], 27122026, false],
  ['Dec 7', ['tr'], 7, false],
  ['7 Ara', ['tr'], 7, false],
  ['5 PM', ['en'], 5, false],
  ['5 pts', ['en'], 5, true],
  ['1.2.3', ['en'], 123, false],
  ['(5.00)', ['en'], -5, true],
  ['\u22125', ['sv'], -5, true],
  ['50%', ['en'], 50, true],
  ['%50', ['tr'], 50, true],
  ['20 TL', ['tr'], 20, true],
  ['20 coins', ['en'], 20, false],
  ['Rs500', ['en-IN'], 500, true],
  ['u1', ['en'], 1, false],
  ['u1', ['en'], 'u1', true],
  ['9007199254740993', ['en'], '9007199254740992', false],
  ['9007199254740993', ['en'], '9007199254740993', true],
  ['007', ['en'], 7, false],
  ['007', ['en'], '007', true],
  ['7', ['en'], '007', false],
  ['27.12.2026', ['tr'], '2026-12-27T09:00:00.000Z', true],
  ['27 Aralık 2026', ['tr'], '2026-12-27T09:00:00.000Z', true],
  ['28 Aralık 2026', ['tr'], '2026-12-27T09:00:00.000Z', false],
  ['07.12.2026', ['tr'], at, true],
  ['7.12.2026', ['tr'], at, true],
  ['07 Ara 2026', ['tr'], at, true],
  ['12/7/2026', ['en-US'], at, true],
  ['12/07/2026', ['en-US'], at, true],
  ['Dec 7', ['en-US'], at, true],
  ['Dec 7', ['tr'], at, true],                               // en-US always counts
  ['Dec 7, 2026', ['en-US'], at, true],
  ['Monday, December 7, 2026', ['en-US'], at, true],
  ['2026-12-07', ['tr'], at, true],
  ['12/7/2026, 12:05:00 PM', ['en-US'], at, true],
  ['12/7/2026, 12:06:00 PM', ['en-US'], at, false],
  ['12/7/2026, 12:05:01 PM', ['en-US'], at, false],
  ['Dec 7, 12:05 PM', ['en-US'], at, true],
  ['Dec 7, 12:05\u202fPM', ['en-US'], at, true],
  ['Dec 7, 12:06 PM', ['en-US'], at, false],
  ['Dec 7, 12:05 AM', ['en-US'], at, false],
  ['Dec 7, 9:05 AM', ['en-US'], at, false],
  ['December 7, 2026 at 12:05 PM', ['en-US'], at, true],
  ['7 Aralık 2026 12:05', ['tr'], at, true],
  ['07.12.2026 12:05:00', ['tr'], at, true],
  ['7.12.2026 klo 12.05', ['fi'], at, true],
  ['2026. 12. 7. 오후 12:05:00', ['ko'], at, true],
  ['12:05:00 7/12/2026', ['vi'], at, true],
  ['12/7/2026, 1:05 PM', ['en-US'], '2026-12-07T10:05:00.000Z', true],
  ['12/7/2026, 1:05 AM', ['en-US'], '2026-12-07T10:05:00.000Z', false],
  // the value as JSON or cut out of it
  [at, ['en'], '2026-12-07T12:05:00.000+03:00', true],
  ['2026-12-07 09:05', ['en'], '2026-12-07T12:05:00.000+03:00', true],
  ['2026-12-07T09:06:00.000Z', ['en'], '2026-12-07T12:05:00.000+03:00', false],
  ['2026-12-07T09:05:00.123Z', ['en'], '2026-12-07 09:05:00.123456', true],
  ['2026-12-26', ['en'], '2026-12-27T01:00:00.000+03:00', true],      // toISOString().slice(0, 10)
  // without a time zone: local time or UTC
  ['27.12.2026', ['tr'], '2026-12-27 22:30:00', true],
  ['28.12.2026', ['tr'], '2026-12-27 22:30:00', true],
  ['29.12.2026', ['tr'], '2026-12-27 22:30:00', false],
  ['28.12.2026 01:30', ['tr'], '2026-12-27 22:30:00', true],
  ['27.12.2026', ['tr'], '2026-12-27', true],
  ['2026-02-30', ['tr'], '2026-02-30', true],                // not a day: only a text
  ['02.03.2026', ['tr'], '2026-02-30', false],
  ['true', ['en'], true, true],
  ['false', ['en'], true, false],
  ['  New\n  mug ', ['en'], 'New mug', true],
  ['New mug', ['en'], 'new mug', false],
  ['', ['en'], null, false],
  ['-', ['en'], null, false],
  ['', ['en'], '', false],
  ['null', ['en'], null, false],
  ['Dec 7', ['', 'not a language', 'tr_TR'], at, true],
];

test('what a text on screen shows', () => {
  for (const [text, locales, value, same] of rows) {
    const index = new ValueIndex();
    index.add(value, 'it');
    for (const used of [locales, ...locales.map((locale) => [locale])]) {
      const what = `"${text}" in ${used} and ${JSON.stringify(value)}`;
      assert.equal(sameValue(text, value, used), same, what);
      assert.deepEqual(index.find(text, used), same ? ['it'] : [], `index: ${what}`);
    }
  }
});

const formats = [{}, { minimumFractionDigits: 2, maximumFractionDigits: 2 }, ...['TRY', 'USD', 'EUR'].map((currency) => ({ style: 'currency', currency }))];
const amounts = [0, 5, 20, 999, 1000, 1234, 12345, 1234567, 12345678, 1234.5, 1234567.89, 0.5, 12.5, -1234.5, -20];

test('numbers as Intl writes them in 35 languages', () => {
  assert.equal(languages.length, 35);
  const missed = [];
  for (const language of languages) for (const value of amounts) for (const format of formats) {
    const text = new Intl.NumberFormat(language, format).format(value);
    if (!sameValue(text, value, [language])) missed.push(`${language}: ${text} is ${value}`);
  }
  assert.deepEqual(missed, []);
});

test('days and times as Intl writes them in 35 languages', () => {
  const dates = [{ dateStyle: 'full' }, { dateStyle: 'long' }, { dateStyle: 'medium' }, { dateStyle: 'short' }, { year: 'numeric', month: '2-digit', day: '2-digit' },
    ...['short', 'long'].flatMap((month) => [{ month, day: 'numeric' }, { year: 'numeric', month, day: 'numeric' }])];
  const missed = [];
  const wrong = [];
  for (const language of languages) for (const iso of [at, '2026-03-05T20:45:07.000Z', '2026-11-30T22:09:00.000Z']) {
    const date = new Date(iso);
    const texts = [date.toLocaleDateString(language), date.toLocaleString(language), ...dates.map((format) => date.toLocaleDateString(language, format)),
      ...['long', 'medium', 'short'].flatMap((dateStyle) => ['medium', 'short'].map((timeStyle) => date.toLocaleString(language, { dateStyle, timeStyle }))),
      date.toLocaleString(language, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })];
    for (const text of texts) {
      if (!sameValue(text, iso, [language])) missed.push(`${language}: ${text}`);
      if (sameValue(text, new Date(date.getTime() + 2 * 86_400_000).toISOString(), [language])) wrong.push(`${language}: ${text}`);     // one day more can be the same day in UTC
    }
  }
  assert.deepEqual(missed, []);
  assert.deepEqual(wrong, []);
});

test('a shortened number: every value that is written so after rounding, and none by its first digits', () => {
  const all = [3, 4, 57, 57.3, 573, 600, 999, 999.5, 1000, 1200, 1204.5, 1499, 1500, 3000, 4853, 56_500, 57_250, 57_300, '57312', 57_349, 57_350, 57_500, 1_150_000, 1_249_999, 1_250_000, 2_600_000_000, 3_000_000_000, 3_000_000_000_000, -57_300];
  for (const [text, locales, ...values] of [
    ['57.3K', ['en-US'], 57_250, 57_300, '57312', 57_349], ['57.3K+', ['en-US'], 57_250, 57_300, '57312', 57_349], ['57K', ['en-US'], 56_500, 57_250, 57_300, '57312', 57_349, 57_350], ['57.30k', ['en-US'], 57_300],
    ['1K', ['en-US'], 999.5, 1000, 1200, 1204.5, 1499], ['4.9K', ['en-US'], 4853], ['$1.2M', ['en-US'], 1_150_000, 1_249_999], ['1.2 million', ['en-US'], 1_150_000, 1_249_999], ['1.2 M', ['en-US'], 1_150_000, 1_249_999],
    ['3B', ['en-US'], 2_600_000_000, 3_000_000_000], ['-57.3K', ['en-US'], -57_300], ['\u221257.3K', ['en-US'], -57_300],
    // By the language of the page: a B is a thousand in Turkish, a billion in Spanish.
    ['57,3\u00a0B', ['tr'], 57_250, 57_300, '57312', 57_349], ['57,3 B', ['en-US', 'tr'], 57_250, 57_300, '57312', 57_349], ['57,3B', ['tr'], 57_250, 57_300, '57312', 57_349], ['57,3 bin', ['tr'], 57_250, 57_300, '57312', 57_349], ['3 B', ['tr'], 3000],
    ['1,2 Mn', ['tr'], 1_150_000, 1_249_999], ['3 Mr', ['tr'], 2_600_000_000, 3_000_000_000], ['3 B', ['es'], 3_000_000_000_000], ['3000 M', ['es'], 3_000_000_000], ['1,2 Mio. €', ['de'], 1_150_000, 1_249_999], ['1,2 Mn TL', ['tr'], 1_150_000, 1_249_999], ['1,2 Mio €', ['de'], 1_150_000, 1_249_999],
    ['57.3K', ['tr'], 57_250, 57_300, '57312', 57_349], ['57,3K', ['de'], 57_250, 57_300, '57312', 57_349], ['5.7\u4e07', ['ja'], 56_500, 57_250, 57_300, '57312', 57_349, 57_350],
    // English and Turkish do not agree, and people write a dot and no space in every language.
    ['3B', ['tr']], ['3B', ['en', 'tr']], ['57.3B', ['en', 'tr']], ['1,200K', ['en-US']],
    // Bytes, minutes and the color of a lamp.
    ['3 B', ['en-US'], 3], ['3 B', ['tr'], 3000], ['3m', ['en-US'], 3], ['3000K', ['en-US'], 3000], ['57 kg', ['en-US'], 57], ['4 KEYS', ['en-US'], 4],
  ]) assert.deepEqual(all.filter((value) => sameValue(text, value, locales)), values, `"${text}" in ${locales}`);
  assert.ok(sameValue('3B', '3B', ['en', 'tr']), 'the name of a flat');
});

test('what Intl writes for a shortened number fits it, in every language', () => {
  const wrong = [];
  for (const language of languages) for (const options of [{}, { maximumFractionDigits: 1 }, { maximumFractionDigits: 0 }, { compactDisplay: 'long' }, { style: 'currency', currency: 'EUR' }]) {
    const format = new Intl.NumberFormat(language, { notation: 'compact', ...options });
    for (const value of [1_000, 1_249, 4_853, 21_000, 52_000, 57_312, 949_000, 1_234_567, 45_600_000, 3_000_000_000]) {
      const text = format.format(value), types = format.formatToParts(value).map(({ type }) => type);
      if (!types.includes('compact') || !types.includes('integer')) continue;
      if (/\p{L}EUR/u.test(text)) continue;                  // "1 kEUR" in Mexico, up to ICU 76: it looks like a word, as "4 KEYS" does
      if (!sameValue(text, value, [language])) wrong.push(`${language}: ${text} for ${value}`);
      for (const other of [value * 1.6, value / 1.6]) if (sameValue(text, other, [language])) wrong.push(`${language}: ${text} for ${other}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('a text that is longer than any date takes no time', () => {
  const longest = 'Montag, 7. Dezember 2026 um 12:05:00 Osteurop\u00e4ische Normalzeit';
  assert.ok(sameValue(longest, at, ['de']));
  const start = performance.now(), hours = 'Mon 09:30 - 18:00, '.repeat(1_000);
  assert.ok(!sameValue(hours, at, ['en-US']));
  assert.ok(sameValue(hours, hours, ['en-US']));
  const time = performance.now() - start;
  assert.ok(time < allowed(3_000), `${time} ms`);                    // it takes about 20, and without a limit for the text 8,000
});

test('the index finds what looking at every value finds, also after values were taken out', () => {
  let seed = 7;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const pick = (list) => list[random(list.length)];
  const day = () => Date.UTC(2026, random(3), 1 + random(28), random(24), random(60), random(3) ? 0 : random(60));
  const pad = (n) => String(n).padStart(2, '0');
  const plain = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const kinds = [() => random(300), () => String(random(300)), () => random(3000) / 100, () => (random(3000) / 100).toFixed(2), () => (random(3000) / 1000).toFixed(3),
    () => random(40) * 1000, () => -random(50), () => `Name ${random(80)}`, () => `u${random(50)}`, () => random(2) === 0, () => null, () => '', () => 'true',
    () => new Date(day()).toISOString(), () => plain(day()), () => plain(day()).slice(0, 10), () => `${plain(day())}+03`, () => `0${random(99)}`];
  const values = Array.from({ length: 2000 }, () => pick(kinds)());
  const locales = ['tr', 'en-US', 'de', 'ar-EG'];
  const texts = Array.from({ length: 300 }, () => {
    const language = pick(locales);
    const date = new Date(day());
    return pick([() => String(random(300)), () => (random(40) * 987).toLocaleString(language, { notation: 'compact' }), () => (random(3000) / 100).toLocaleString(language, { style: 'currency', currency: 'USD' }), () => (random(40) * 1000).toLocaleString(language),
      () => (random(3000) / 1000).toFixed(3), () => `Name ${random(80)}`, () => `u${random(50)}`, () => 'true', () => '', () => '-', () => date.toLocaleDateString(language),
      () => date.toLocaleString(language), () => date.toLocaleDateString(language, { month: 'short', day: 'numeric' }), () => date.toISOString(), () => date.toISOString().slice(0, 10),
      () => date.toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' }), () => `${pad(random(24))}:${pad(random(60))}`, () => `0${random(99)}`])();
  });
  const index = new ValueIndex();
  const entries = values.map((value, no) => ({ value, no }));
  for (const entry of entries) index.add(entry.value, entry);
  let hits = 0;
  const compare = (left, when) => {
    for (const text of texts) for (const used of [['tr'], ['de', 'ar-EG']]) {
      const wanted = left.filter((entry) => sameValue(text, entry.value, used)).map((entry) => entry.no);
      hits += wanted.length;
      assert.deepEqual(index.find(text, used).map((entry) => entry.no).sort((a, b) => a - b), wanted, `"${text}" in ${used} ${when}`);
    }
  };
  compare(entries, 'at first');
  assert.ok(hits > 2000, `only ${hits} hits: the texts do not try the index`);
  for (const entry of entries) if (entry.no % 3 === 0) index.delete(entry.value, entry);
  compare(entries.filter((entry) => entry.no % 3 !== 0), 'after a third was taken out');
  for (const entry of entries) index.delete(entry.value, entry);
  compare([], 'after all were taken out');
});

test('the same value of two items: one can go, the other stays', () => {
  const index = new ValueIndex();
  index.add(20, 'a');
  index.add(20, 'b');
  index.add('20.00', 'c');
  index.delete(20, 'a');
  index.delete(20, 'never added');
  index.delete(21, 'b');
  assert.deepEqual(index.find('20', ['en']).sort(), ['b', 'c']);
});

test('the secrets in lists, JSON and bytes, which the history does not take', () => {
  const found = (name, ...values) => {
    const secrets = new Secrets();
    for (const value of values) secrets.add([name].flat(), value);
    const { secrets: texts = [], moreSecrets = false } = secrets.told();
    return [texts, moreSecrets];
  };
  const none = [[], false];
  assert.deepEqual(found('recovery_codes', ['K7P2-QX9M', 'AAAA-BBBB']), [['K7P2-QX9M', 'AAAA-BBBB'], false]);
  assert.deepEqual(found(['codes', 'recoveryCodes'], ['K7P2-QX9M']), [['K7P2-QX9M'], false], 'the name in the code');
  assert.deepEqual(found('api_keys', '{K7P2,"a \\"b\\", c",NULL}'), [['K7P2', 'a "b", c'], false], 'as Postgres writes a list');
  assert.deepEqual(found('backup_codes', '["K7P2","Q9X4"]'), [['K7P2', 'Q9X4'], false], 'JSON in a text');
  assert.deepEqual(found('backup_codes', 'K7P2-1111, Q9X4-2222'), [['K7P2-1111, Q9X4-2222', 'K7P2-1111', 'Q9X4-2222'], false], 'a list in a text');
  assert.deepEqual(found('tokens', ['tok-abc', 120]), [['tok-abc'], false], 'a number is a count');
  assert.deepEqual(found('tokens', { access: 'tok-abc', used: 120 }), [['tok-abc'], false]);
  assert.deepEqual(found('pins', [4711, 12]), none);
  assert.deepEqual(found('pin', [4711, 12]), [['4711'], false]);
  assert.deepEqual(found('session_ids', [120, 4711]), [['4711'], false], '120 is the number of a row');
  assert.deepEqual(found('password_hash', Buffer.from('ab01ff', 'hex')), [['ab01ff', 'qwH/'], false]);
  assert.deepEqual(found('password_hash', Buffer.from('$2b$10$abc\0\0')), [['24326224313024616263' + '0000', 'JDJiJDEwJGFiYwAA', '$2b$10$abc'], false], 'MySQL fills a BINARY up');
  assert.deepEqual(found('api_keys', [{ name: 'Production', key: 'key-one', scopes: ['read'], createdAt: '2026-12-27T09:00:00Z', lastUsedBy: 'Ada' }]), [['key-one'], false], 'what stands beside a secret');
  assert.deepEqual(found(['key', 'api_key'], ['abc-def']), [['abc-def'], false], 'the name that says more');
  // A name that says nothing: only what lies in there under the name of a secret.
  assert.deepEqual(found('config', { smtp: { host: 'mail.x', password: 'horse-1' }, users: [{ apiKey: 'key-1', name: 'Ada' }] }), [['horse-1', 'key-1'], false]);
  assert.deepEqual(found('config', '{"smtp":{"password":"horse-1"}}'), [['horse-1'], false]);
  assert.deepEqual(found('config', [{ key: 'theme', value: 'dark' }, { key: 'first_name' }]), none, 'the name of a setting');
  assert.deepEqual(found('licenses', [{ key: 'AB12-CD34-EF56' }]), [['AB12-CD34-EF56'], false], 'and one that looks like a key');
  for (const value of [{ a: 1, b: ['x'] }, ['red', 'blue'], '{red,blue}', Buffer.from('abc'), new Date(0), null, true, '{', '[', new Map()]) assert.deepEqual(found('data', value), none);
  assert.deepEqual(found('password', { get: () => {} }), none);
});

test('secrets that are too many or too long: it is told that there are more', () => {
  const told = (name, value, isCut) => { const secrets = new Secrets(); secrets.add([name], value); return secrets.told(isCut); };
  const codes = Array.from({ length: 501 }, (_, i) => `code-${i}-x`);
  assert.deepEqual(told('recovery_codes', codes.slice(1)), { secrets: codes.slice(1) });
  assert.deepEqual(told('recovery_codes', codes), { secrets: codes.slice(0, 500), moreSecrets: true });
  assert.deepEqual(told('private_key', 'x'.repeat(4_001)), { moreSecrets: true });
  assert.deepEqual(told('signature', Buffer.alloc(3_100)), { moreSecrets: true });
  assert.deepEqual(told('password', new Map([['a', 'b']])), { moreSecrets: true }, 'nobody knows what the page makes of it');
  assert.deepEqual(told('recovery_codes', ['K7P2-QX9M'], true), { secrets: ['K7P2-QX9M'], moreSecrets: true }, 'the event does not have all rows');
  let deep = 'horse-1';
  for (let i = 0; i < 30; i++) deep = [deep];
  assert.deepEqual(told('passwords', deep), { moreSecrets: true });
  // What has no such name is no secret, however much it is. And it takes no time.
  const from = performance.now();
  for (const value of ['x'.repeat(5_000), Buffer.alloc(3_000), Array.from({ length: 300_000 }, (_, i) => i / 7), Array.from({ length: 100_000 }, (_, i) => ({ [`k${i}`]: 'x' })), deep]) assert.deepEqual(told('data', value, true), {});
  assert.ok(performance.now() - from < allowed(500));
  // The same after a lot of it.
  const secrets = new Secrets();
  secrets.add(['data'], Array.from({ length: 100_000 }, () => ({ a: 'x' })));
  secrets.add(['recovery_codes'], ['K7P2-QX9M']);
  assert.deepEqual(secrets.told(), { secrets: ['K7P2-QX9M'] });
});

test('which column a parameter is for', () => {
  const pg = {
    'update users set recovery_codes = $2, name = $1 where id = $3': [['name'], ['recovery_codes'], ['id']],
    'insert into "users" ("id", "recoveryCodes") values ($1, $2), ($3, array_cat($4, $5)) returning id': [['id'], ['recoveryCodes'], ['id'], ['recoveryCodes'], ['recoveryCodes']],
    'insert into users(name, codes)values($1,$2) on conflict (name) do update set codes = $2, n = users.n + $3': [['name'], ['codes', 'codes'], ['n']],
    'insert into users (name, codes) select * from unnest($1::text[], $2::text[])': [['name'], ['codes']],
    'update users set codes = array_append(codes, $1), n = coalesce($2, n) where u.token in ($3, $4) and id = any($5)': [['codes'], ['n'], ['token'], ['token'], ['id']],
    "update t set a = 'b = $1, $2' /* c = $1 */, d = $1 -- e = $2\n where \"f g\" = $2": [['d'], ['f g']],
    'select $1, f(a = b, $2) from t where (a = 1) or $3': [[], [], []],
    'insert into users values ($1, $2)': [[], []],
    "update t set a = 'x\\', b = $1": [['b']],
  };
  for (const [text, names] of Object.entries(pg)) assert.deepEqual(namesOfParams({ text, params: names.map(() => null) }), names, text);
  const of = (dialect, text, count, names) => namesOfParams({ dialect, text, names, params: Array(count).fill(null) });
  assert.deepEqual(of('mysql', "insert into `users` set `name` = 'it\\'s ?', `codes` = ?, n = ? where `a b` = ?", 3), [['codes'], ['n'], ['a b']]);
  assert.deepEqual(of('sqlite', 'update users set codes = :list, n = ? where id = ?2', 3, ['', '', 'list']), [['n'], ['id'], ['list', 'codes']]);
  assert.deepEqual(of('sqlite', 'update users set codes = @apiKeys', 1, ['apiKeys']), [['apiKeys', 'codes']]);
  // A text that would take long is not read. A quote that is never closed takes no time.
  assert.deepEqual(namesOfParams({ text: `update t set a = $1${' '.repeat(100_000)}`, params: [null] }), [[]]);
  const from = performance.now();
  for (const sign of ["'", '"', '/*', '(', 'a ', '$1,', "'' "]) namesOfParams({ text: sign.repeat(100_000 / sign.length - 1), params: [null] });
  assert.ok(performance.now() - from < allowed(1_000));
});

test('an event is sent with the secrets that it leaves out, and without everything else', () => {
  const sql = { t: 'sql', text: 'update users set recovery_codes = $1, config = $2, tags = $3 where id = $4', truncated: false };
  const sent = withSecrets({ ...sql, params: [leftOut(['K7P2-QX9M']), '{"smtp":{"password":"horse-1"},"host":"mail.x"}', leftOut(['red']), 1],
    fields: [{ name: 'id', codeName: null }, { name: 'c', codeName: 'backupCodes' }, { name: 'k', codeName: null, from: { schema: null, table: 'users', column: 'api_keys' } }, { name: 'tags', codeName: null }],
    rows: [[1, leftOut(['Q9X4-1111']), leftOut(['key-abc-1']), leftOut(['blue'])], [2, null, leftOut([]), leftOut(['green'])]] });
  assert.deepEqual(sent.secrets, ['K7P2-QX9M', 'horse-1', 'Q9X4-1111', 'key-abc-1']);
  assert.deepEqual([sent.params[0], sent.rows, 'moreSecrets' in sent], [{ omitted: true }, [[1, { omitted: true }, { omitted: true }, { omitted: true }], [2, null, { omitted: true }, { omitted: true }]], false]);
  const plain = { ...sql, params: [1, 'a'], fields: [{ name: 'password', codeName: null }], rows: [['hunter22']] };
  assert.deepEqual(withSecrets(plain), plain, 'a cell knows its own name');
  // Prisma: a text in a list, or one that is only asked for, is in no row.
  const objects = withSecrets({ t: 'objects', args: { where: { resetToken: 'tok-abc', mode: 'insensitive' }, orderBy: { token: 'desc' }, data: { name: 'Ada', recoveryCodes: { set: ['K7P2-QX9M'] }, tokens: { push: 'tok-def' }, data: leftOut({ pin: 4711 }) } },
    result: [{ id: 1, name: 'Ada', codes: leftOut(['Q9X4-1111'], 'backup_codes'), tags: leftOut(['red'], 'tags') }], truncated: false });
  assert.deepEqual(objects.secrets, ['tok-abc', 'K7P2-QX9M', 'tok-def', '4711', 'Q9X4-1111']);
  assert.deepEqual(objects.result, [{ id: 1, name: 'Ada', codes: { omitted: true }, tags: { omitted: true } }]);
  assert.deepEqual(withSecrets({ t: 'objects', args: {}, result: leftOut(['x-secret']), truncated: false }).result, { omitted: true });
});

// What a process that does not know the rule sends: the values that are left out, raw.
const raw = { t: 'sql', text: 'select * from users', params: [], fields: [], rows: [], truncated: false, packed: true };
const column = (name) => ({ name, codeName: null, tableId: 0, columnId: 0 });

test('what a process could not judge is judged on arrival', () => {
  const event = unpacked({ ...raw, fields: ['id', 'settings', 'password'].map(column),
    rows: [[1, { omitted: true, was: { apiKey: 'k-12345678', theme: 'dark' } }, { omitted: true, cut: true }]] });
  assert.deepEqual(event.rows, [[1, { omitted: true }, { omitted: true }]]);
  assert.deepEqual(event.secrets, ['k-12345678']);
  assert.equal(event.moreSecrets, true);                     // the cut one stands under a secret name
  assert.equal('packed' in event, false);
});

test('bytes come as hex', () => {
  const sent = { ...raw, text: 'select token from keys', fields: [column('token')] };
  delete sent.packed;
  const event = unpacked({ ...sent, packed: true, rows: [[{ omitted: true, hex: 'deadbeefdeadbeef' }]] });
  assert.deepEqual(event, withSecrets({ ...sent, rows: [[leftOut(Buffer.from('deadbeefdeadbeef', 'hex'), 'token')]] }));   // the same as from a Node app
  assert.ok(event.secrets.length);
});

test('a parameter that was left out is judged by the column that it is for, and a long one that did not come under the name of a secret tells that there are more', () => {
  const update = { ...raw, text: 'update users set settings = $1, recovery_codes = $2 where id = $3' };
  const event = unpacked({ ...update, params: [{ omitted: true, was: '{"apiKey":"k-12345678"}' }, { omitted: true, was: ['K7P2-QX9M'] }, 'u1'] });
  assert.deepEqual([event.params, event.secrets, 'moreSecrets' in event], [[{ omitted: true }, { omitted: true }, 'u1'], ['k-12345678', 'K7P2-QX9M'], false]);
  assert.equal(unpacked({ ...update, params: [1, { omitted: true, cut: true }, 'u1'] }).moreSecrets, true);
  assert.equal('moreSecrets' in unpacked({ ...update, params: [{ omitted: true, cut: true }, 1, 'u1'], fields: [column('bio')], rows: [[{ omitted: true, cut: true }]] }), false);
});

test('a value that came in a shape that cannot be read is left out, and nothing of it stays', () => {
  const unreadable = [{ omitted: true }, { omitted: true, hex: 'zz' }, { omitted: true, hex: 'no hex k-12345678' }, { omitted: true, hex: 'abc' }, { omitted: true, hex: 7 },
    { omitted: true, hex: null }, { password: 'k-12345678' }, ['k-12345678']];
  const odd = [...unreadable, { omitted: true, was: null }];
  const event = unpacked({ ...raw, params: odd, fields: odd.map(() => column('password')), rows: [[...odd]] });
  const left = odd.map(() => ({ omitted: true }));
  assert.deepEqual([event.params, event.rows, event.secrets], [left, [left], undefined]);

  // Nobody knows what such a value was. Under the name of a secret it may have been one, so a text that nobody knows may be it.
  const told = (name, value) => [
    unpacked({ ...raw, fields: [column(name)], rows: [[value]] }),
    unpacked({ ...raw, text: `update users set ${name} = $1 where id = $2`, params: [value, 'u1'] }),
  ].map(({ moreSecrets = false }) => moreSecrets);
  for (const value of unreadable) {
    assert.deepEqual([told('recovery_code', value), told('bio', value)], [[true, true], [false, false]], JSON.stringify(value));
  }
  assert.deepEqual(told('recovery_code', { omitted: true, was: null }), [false, false], 'there was nothing');
});

// What `formats.date_format` of Django 5.2 and 6.1 prints for the languages en and tr, with the moment that it is of.
const DJANGO = [
  ['2027-01-01 22:55:00', 'Jan. 1, 2027', 'Jan. 1, 2027, 10:55 p.m.', '01/01/2027 10:55 p.m.'],
  ['2026-09-05 18:00:00', 'Sept. 5, 2026', 'Sept. 5, 2026, 6 p.m.', '09/05/2026 6 p.m.'],
  ['2026-03-03 12:00:00', 'March 3, 2026', 'March 3, 2026, noon', '03/03/2026 noon'],
  ['2026-06-01 00:00:00', 'June 1, 2026', 'June 1, 2026, midnight', '06/01/2026 midnight'],
  ['2026-08-09 04:05:00', 'Aug. 9, 2026', 'Aug. 9, 2026, 4:05 a.m.', '08/09/2026 4:05 a.m.'],
  ['2026-10-09 01:00:00', 'Oct. 9, 2026, 1 a.m.'], ['2026-11-30 13:30:00', 'Nov. 30, 2026, 1:30 p.m.'], ['2026-02-28 23:00:00', 'Feb. 28, 2026, 11 p.m.'], ['2026-12-31 12:30:00', 'Dec. 31, 2026, 12:30 p.m.'],
];
const DJANGO_TR = [['2027-01-01 22:55:00', '01 Ocak 2027', '01 Ocak 2027 22:55', '01 Oca 2027', '01 Oca 2027 22:55'], ['2026-09-05 00:00:00', '05 Eylül 2026', '05 Eyl 2026 00:00']];

test('a date as Django writes it: the months of English with their dots, hours without minutes, a.m. and p.m., noon and midnight', () => {
  for (const [list, language] of [[DJANGO, 'en'], [DJANGO_TR, 'tr']]) {
    for (const [moment, ...shown] of list) {
      const index = new ValueIndex();
      index.add(moment, 'row');
      for (const text of shown) {
        assert.equal(sameValue(text, moment, [language]), true, text);
        assert.deepEqual(index.find(text, [language]), ['row'], text);
      }
    }
  }
});

test('a date as Django writes it is not another moment', () => {
  for (const [text, moment] of [['Sept. 5, 2026', '2026-09-06 00:00:00'], ['Sept. 5, 2026, 6 p.m.', '2026-09-05 18:30:00'], ['Sept. 5, 2026, 6 p.m.', '2026-09-05 06:00:00'],
    ['March 3, 2026, noon', '2026-03-03 00:00:00'], ['March 3, 2026, midnight', '2026-03-03 12:00:00'], ['Jan. 1, 2027, 10:55 a.m.', '2027-01-01 22:55:00'],
    ['Jan. 1, 2027', '2027-01-02'], ['Jun. 1, 2026', '2026-06-01'], ['noon', '2026-03-03 12:00:00']]) {
    const index = new ValueIndex();
    index.add(moment, 'row');
    assert.equal(sameValue(text, moment, ['en']), false, `${text} ${moment}`);
    assert.deepEqual(index.find(text, ['en']), [], text);
  }
});

/** An index with these values, each read by a request of a run in which Django has told this zone, or none. */
function inZones(values) {
  const index = new ValueIndex(), zones = Object.values(values).map(([, zone]) => zone).filter(Boolean);
  for (const [item, [value]] of Object.entries(values)) index.add(value, item);
  return (text, locales = ['en'], asked = zones) => index.find(text, locales, asked, (item, zone) => values[item][1] === zone).sort();
}

// The clock of this computer at 19:55, and 19:55 UTC: two moments wherever the computer is not in UTC.
const HERE = new Date(2027, 0, 1, 19, 55).toISOString().replace('Z', '+00:00'), THERE = '2027-01-01T19:55:00+00:00';
const SHOWN = ['Jan. 1, 2027, 7:55 p.m.', '2027-01-01, 7:55 p.m.'];         // as Django writes it, and as a browser does in en-CA

test('in the zone that Django has told, a moment is compared as well as in the local one: if both find something, all of it counts', () => {
  const find = inZones({ local: [HERE, 'UTC'], utc: [THERE, 'UTC'] });
  assert.deepEqual(find(SHOWN[0]), HERE === THERE ? ['local', 'utc'] : ['local', 'utc']);
  assert.equal(sameValue(SHOWN[0], THERE, ['en'], 'UTC'), true);
});

test('without a zone a time is a local one, as a browser writes it, and a zone holds only for the rows of its own run', () => {
  const find = inZones({ django: [THERE, 'UTC'], node: [THERE] });
  assert.deepEqual(find(SHOWN[0]), HERE === THERE ? ['django', 'node'] : ['django']);
  if (HERE !== THERE) for (const [text, locale] of [[SHOWN[0], 'en'], [SHOWN[1], 'en-CA']]) {
    assert.equal(sameValue(text, THERE, [locale]), false, text);
    assert.deepEqual(find(text, [locale], []), [], text);
  }
});

test('summer time and a zone with half an hour: also a moment without a zone, which Django keeps as UTC, and in the way of writing that a template chooses', () => {
  for (const [zone, moment, shown] of [
    ['Europe/London', '2027-01-15T12:00:00+00:00', 'Jan. 15, 2027, noon'], ['Europe/London', '2027-07-15T12:00:00+00:00', 'July 15, 2027, 1 p.m.'],
    ['America/Toronto', '2027-07-15 12:00:00', '2027-07-15 08:00'], ['America/Toronto', '2027-01-15 12:00:00', '15.01.2027 07:00'],
    ['Asia/Kolkata', '2027-03-01T20:45:00+00:00', 'March 2, 2027, 2:15 a.m.'], ['Asia/Kolkata', '2027-03-01 20:45:00.123456', 'March 2, 2027'],
    ['Australia/Adelaide', '2027-12-31T14:00:00+00:00', '01 Ocak 2028 00:30'],
  ]) {
    const find = inZones({ row: [moment, zone] });
    assert.deepEqual(find(shown, ['en', 'tr']), ['row'], `${shown} ${zone}`);
    assert.equal(sameValue(shown, moment, ['en', 'tr'], zone), true, `${shown} ${zone}`);
  }
});

test('a day without a time is in no zone, and rows that were added or taken out later are found or not', () => {
  assert.deepEqual(inZones({ row: ['2027-01-15', 'Pacific/Kiritimati'] })('Jan. 16, 2027'), []);
  const index = new ValueIndex(), find = () => index.find('Jan. 15, 2027, 9 p.m.', ['en'], ['Asia/Tokyo'], () => true);
  assert.deepEqual(find(), []);
  index.add('2027-01-15T12:00:00+00:00', 'row');
  assert.deepEqual(find(), ['row']);
  index.delete('2027-01-15T12:00:00+00:00', 'row');
  assert.deepEqual(find(), []);
});

test('a float that has a rounding rest after fifteen digits is found by the number without it', () => {
  const index = new ValueIndex();
  index.add(107.69000000000001, 'row');
  assert.equal(sameValue('107.69', 107.69000000000001, ['en']), true);
  assert.deepEqual(index.find('107.69', ['en']), ['row']);
  assert.deepEqual(index.find('107.69000000000001', ['en']), ['row']);
  assert.equal(sameValue('58.64', 58.638, ['en']), false);                       // only a column that is declared decimal is rounded further
  index.delete(107.69000000000001, 'row');
  assert.deepEqual(index.find('107.69', ['en']), []);
});

test('whether a number is shown rounded: to the decimals that are written, and to at least one', () => {
  for (const [text, value] of [['58.64', 58.638], ['$58.64', 58.638], ['58,64', 58.638], ['1,234.50', 1234.4951], ['0.12', 0.125], ['60.00', 59.999]]) assert.equal(roundsTo(text, value, ['en', 'tr']), true, text);
  for (const [text, value] of [['58.64', 58.65], ['58.64', 58.6351 - 0.001], ['59', 58.638], ['4.5', 4.52], ['12.5', 12.46], ['1,234', 1233.9], ['58.64', -58.638], ['x', 1]]) assert.equal(roundsTo(text, value, ['en']), false, `${text} ${value}`);
});

test('a session that a framework keeps in a table is a secret', () => {
  for (const name of ['session_data', 'session_payload', 'sessiondata', 'SessionData']) assert.equal(isSecret(name), true, name);
  assert.equal(isSecretPath('django_session.session_data'), true);
  for (const name of ['session_date', 'expire_date', 'session_count', 'session_data_mb', 'training_session_data']) assert.equal(isSecret(name), false, name);
});

test('with a zone of Django, 300 times on 2,000 rows of one day take no time', () => {
  const index = new ValueIndex(), all = Array.from({ length: 2_000 }, (_, i) => new Date(Date.UTC(2027, 0, 5) + i * 43_000).toISOString().replace('Z', '+00:00'));
  all.forEach((moment, i) => index.add(moment, i));
  const texts = all.slice(0, 300).map((moment) => new Date(moment).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' }));
  const find = (text) => index.find(text, ['en-CA'], ['Asia/Kolkata'], () => true);
  find(texts[0]);
  const from = performance.now();
  for (const text of texts) find(text);
  assert.ok(performance.now() - from < allowed(50), `${performance.now() - from} ms`);
});
