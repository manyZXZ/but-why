export function watchClient(_Client: Function): void {}

export function watchPool(_Pool: Function): void {}

/** One name per database a connection points to. */
export function dbOf(config: { host?: string; port?: number; database?: string; user?: string }): string {
  return `${config.host ?? 'localhost'}:${config.port ?? 5432}/${config.database ?? config.user ?? ''}`;
}
