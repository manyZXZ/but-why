export type Lang = 'en' | 'tr';

// Every text the tool shows. A text that one language lacks does not compile.
const en = {
  /** Lines the tool writes into the app's terminal. */
  tool: {
    off: (reason: string) => `switched off, your app goes on without it (${reason})`,
    production: 'NODE_ENV is production',
    noReader: (reason: string) => `could not read your database on a connection of its own, so values have no source until it can (${reason})`,
  },
  /** The command `but-why`. */
  command: {
    usage: 'Usage: but-why <command>, for example: but-why npm run dev',
    willWatch: (names: string[]) => `will watch: ${names.join(', ')}`,
    watched: (name: string) => `${name} is watched`,
    notWatched: (name: string) => `${name} is not watched`,
    http2: 'the HTTPS (HTTP/2) server is not watched',
    noServer: 'I did not see the server; package.json may be setting NODE_OPTIONS again',
    noQuery: (library: string) => `${library} is in the project, but I have not seen a query of it yet`,
    production: 'NODE_ENV is production, so I watch nothing',
    notStarted: (command: string, reason: string) => `could not start ${command} (${reason})`,
  },
  /** The card, the last action and the text for the AI. */
  card: {
  },
  /** What only the page shows. */
  page: {
  },
};

const tr: typeof en = {
  tool: {
    off: (reason: string) => `kendini kapattı, uygulaman onsuz sürüyor (${reason})`,
    production: 'NODE_ENV production oldu',
    noReader: (reason: string) => `veritabanını kendi bağlantısından okuyamadı, okuyana kadar değerlerin kaynağı görünmez (${reason})`,
  },
  command: {
    usage: 'Kullanım: but-why <komut>, örneğin: but-why npm run dev',
    willWatch: (names: string[]) => `izlenecek: ${names.join(', ')}`,
    watched: (name: string) => `${name} izleniyor`,
    notWatched: (name: string) => `${name} izlenmiyor`,
    http2: 'HTTPS (HTTP/2) sunucusu izlenmiyor',
    noServer: "sunucuyu göremedim; package.json NODE_OPTIONS'ı yeniden yazıyor olabilir",
    noQuery: (library: string) => `${library} projede var, henüz bir sorgusunu görmedim`,
    production: 'NODE_ENV production, bu yüzden hiçbir şey izlemiyorum',
    notStarted: (command: string, reason: string) => `${command} açılamadı (${reason})`,
  },
  card: {
  },
  page: {
  },
};

export const texts: Record<Lang, typeof en> = { en, tr };

/** The language of the terminal: the first of these variables that is set decides, then the system. */
export function systemTexts(env: Record<string, string | undefined> = process.env): typeof en {
  const name = env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
  return texts[/^tr\b|^tr_/i.test(name) ? 'tr' : 'en'];
}
