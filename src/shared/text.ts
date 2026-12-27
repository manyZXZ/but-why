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
