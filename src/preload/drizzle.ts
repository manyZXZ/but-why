/** A Drizzle query was created in the code. */
export function born(_query: object): undefined {}

/** A Drizzle query runs. */
export function run<T>(_query: object, execute: () => T): T {
  return execute();
}
