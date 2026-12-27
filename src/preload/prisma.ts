/** A Prisma query was created in the code. The returned function gives that line back when it runs. */
export function prismaBorn(execute: Function): Function {
  return execute;
}

/** Undefined: Prisma goes its own way. */
export function watchPrisma(_client: object, _params: object): Promise<unknown> | undefined {
  return undefined;
}
