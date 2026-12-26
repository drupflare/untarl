// the tsconfig loads workers types only; these declare the few node calls the system-tar tests make
declare module 'node:child_process' {
	export function execFileSync(
		file: string,
		args: string[],
		options?: { env?: Record<string, string | undefined>; encoding?: 'utf8' }
	): string;
	export function spawnSync(file: string, args: string[]): { status: number | null };
}

declare module 'node:fs' {
	export function mkdtempSync(prefix: string): string;
	export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
	export function writeFileSync(path: string, data: Uint8Array | string): void;
	export function readFileSync(path: string): Uint8Array;
	export function symlinkSync(target: string, path: string): void;
	export function linkSync(existing: string, path: string): void;
}

declare module 'node:zlib' {
	export function gzipSync(
		data: Uint8Array,
		options?: { level?: number; strategy?: number }
	): Uint8Array<ArrayBuffer>;
	export const constants: { Z_FIXED: number };
}

declare module 'node:os' {
	export function tmpdir(): string;
}

declare module 'node:path' {
	export function join(...parts: string[]): string;
}

declare const process: { env: Record<string, string | undefined> };
