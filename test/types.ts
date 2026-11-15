/** Minimal handler shape: the guard only ever returns `{ block, reason }` or nothing. */
export type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>;
