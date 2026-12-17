import { TarParseError, TarPathError } from './errors.js';

export const BLOCK = 512;

export const NAME_AT = 0;
export const NAME_LEN = 100;
export const MODE_AT = 100;
export const MODE_LEN = 8;
export const SIZE_AT = 124;
export const SIZE_LEN = 12;
export const MTIME_AT = 136;
export const MTIME_LEN = 12;
export const CHECKSUM_AT = 148;
export const CHECKSUM_LEN = 8;
export const TYPE_AT = 156;
export const LINKNAME_AT = 157;
export const PREFIX_AT = 345;
export const PREFIX_LEN = 155;
export const MAGIC_END_AT = 262;

const NUL = 0x00;
const SPACE = 0x20;

export const TYPE_OLD_FILE = 0x00;
export const TYPE_FILE = 0x30;
export const TYPE_HARDLINK = 0x31;
export const TYPE_SYMLINK = 0x32;
export const TYPE_CHAR = 0x33;
export const TYPE_BLOCK = 0x34;
export const TYPE_DIR = 0x35;
export const TYPE_FIFO = 0x36;
export const TYPE_CONTIGUOUS = 0x37;
export const TYPE_PAX = 0x78;
export const TYPE_PAX_GLOBAL = 0x67;
export const TYPE_LONGNAME = 0x4c;
export const TYPE_LONGLINK = 0x4b;

const utf8 = new TextDecoder();

// reads past the end throw here instead of yielding undefined
export function byteAt(bytes: Uint8Array, index: number): number {
	const b = bytes[index];
	if (b === undefined)
		throw new TarParseError(`read past end of archive at byte ${index}`, index);
	return b;
}

export function isZeroBlock(bytes: Uint8Array, at: number): boolean {
	for (let i = at; i < at + BLOCK; i++) if (byteAt(bytes, i) !== NUL) return false;
	return true;
}

// utf-8 is assumed; the header has no charset field
export function readField(bytes: Uint8Array, at: number, len: number): string {
	let end = at;
	while (end < at + len && byteAt(bytes, end) !== NUL) end++;
	return utf8.decode(bytes.subarray(at, end));
}

export function readCString(body: Uint8Array): string {
	const end = body.indexOf(NUL);
	return utf8.decode(body.subarray(0, end === -1 ? body.length : end));
}

// nul or space padding may sit before or after the digits; any other byte throws, so random
// bytes never read as a plausible size. A blank field is 0.
export function parseOctal(bytes: Uint8Array, at: number, len: number, field: string): number {
	// gnu base-256 only encodes sizes over 8 GiB, too big for a worker; refuse rather than misread
	if ((byteAt(bytes, at) & 0x80) !== 0) {
		throw new TarParseError(
			`${field} field uses GNU base-256 encoding, which is unsupported`,
			at
		);
	}

	let value = 0;
	let digits = 0;
	let terminated = false;

	for (let i = at; i < at + len; i++) {
		const b = byteAt(bytes, i);
		if (b === NUL || b === SPACE) {
			terminated = digits > 0;
			continue;
		}
		if (terminated) {
			throw new TarParseError(`${field} field has junk after its terminator`, at);
		}
		if (b < 0x30 || b > 0x37) {
			throw new TarParseError(`${field} field is not octal (byte 0x${b.toString(16)})`, at);
		}
		value = value * 8 + (b - 0x30);
		digits++;
	}

	return value;
}

// absolute paths and '..' segments are refused; '.' and empty segments are dropped
export function safeParts(name: string): string[] {
	if (name.startsWith('/')) throw new TarPathError(name, 'absolute paths are refused');
	const parts = name.split('/').filter((p) => p !== '' && p !== '.');
	for (const p of parts) {
		if (p === '..') throw new TarPathError(name, '".." would escape the target directory');
	}
	return parts;
}
