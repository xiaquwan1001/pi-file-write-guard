/**
 * Test harness for the guard: a fake ExtensionAPI that records handlers, plus the context shape
 * the guard actually reads (cwd, ui.notify, sessionManager.getBranch/getCwd).
 */

import type { Handler } from "./types.ts";

export interface Mounted {
	fire: (name: string, event: unknown, ctx: unknown) => Promise<unknown>;
	handlers: Record<string, Handler[]>;
}

export function mount(register: (pi: never) => void): Mounted {
	const handlers: Record<string, Handler[]> = {};
	const fakePi = {
		on: (name: string, fn: Handler) => {
			(handlers[name] ??= []).push(fn);
		},
	} as never;
	register(fakePi);
	const fire = async (name: string, event: unknown, ctx: unknown) => {
		let result: unknown;
		for (const fn of handlers[name] ?? []) result = (await fn(event, ctx)) ?? result;
		return result;
	};
	return { fire, handlers };
}

export function ctxFor(cwd: string, branch: unknown[] = [], notes: string[] = []) {
	return {
		cwd,
		ui: { notify: (message: string) => notes.push(message) },
		sessionManager: { getBranch: () => branch, getCwd: () => cwd },
	};
}

export type Ctx = ReturnType<typeof ctxFor>;
