import { TarLimitError, TarParseError, TarPathError, TarTypeError } from './errors.js';
import {
	BLOCK,
	CHECKSUM_AT,
	CHECKSUM_LEN,
	LINKNAME_AT,
	MAGIC_END_AT,
	MODE_AT,
	MODE_LEN,
	MTIME_AT,
	MTIME_LEN,
	NAME_AT,
	NAME_LEN,
	PREFIX_AT,
	PREFIX_LEN,
	SIZE_AT,
	SIZE_LEN,
	TYPE_AT,
	TYPE_BLOCK,
	TYPE_CHAR,
	TYPE_CONTIGUOUS,
	TYPE_DIR,
	TYPE_FIFO,
	TYPE_FILE,
	TYPE_HARDLINK,
	TYPE_LONGLINK,
	TYPE_LONGNAME,
	TYPE_OLD_FILE,
	TYPE_PAX,
	TYPE_PAX_GLOBAL,
	TYPE_SYMLINK,
	byteAt,
	isZeroBlock,
	parseOctal,
	readCString,
	readField,
	safeParts
} from './header.js';

/** What a streamed entry is. Links keep their target in `linkTarget`. */
export type TarStreamType = 'file' | 'directory' | 'symlink' | 'hardlink';

/** One archive member, with its body still in the archive. Read or drop `body` before the next `next()`. */
export interface TarStreamEntry {
	/** path after `strip` components are removed, with no leading or trailing slash */
	path: string;
	type: TarStreamType;
	/** permission bits from the octal `mode` field; 0 when the field is blank */
	mode: number;
	/** body size in bytes */
	size: number;
	/** seconds since the epoch; fractional when a pax `mtime` record carries one */
	mtime: number;
	/** the link's target as the archive names it, for symlinks and hard links only */
	linkTarget?: string;
	body: ReadableStream<Uint8Array>;
}

export interface UntarStreamOptions {
	/** leading path components to drop, as `tarEntryTree()` does; default 0 */
	strip?: number;
	/** `keep` yields links whose target stays inside the root; `refuse` throws on every link. Default `keep` */
	links?: 'refuse' | 'keep';
	/** members allowed before `TarLimitError`; unlimited by default */
	maxEntries?: number;
	/** declared size of one member allowed; unlimited by default */
	maxEntryBytes?: number;
	/** sum of declared member sizes allowed; unlimited by default */
	maxTotalBytes?: number;
	/** UTF-8 bytes allowed in one member path after the ustar, pax and GNU names are resolved */
	maxPathBytes?: number;
}

// a pax or GNU long-name body is buffered whole, so it needs a cap to keep memory flat
const META_MAX = 64 * 1024;
const EMPTY = new Uint8Array(0);
const SPACE = 0x20;
const NL = 0x0a;
const EQUALS = 0x3d;
const utf8 = new TextDecoder();
const encoder = new TextEncoder();

// the reader pulls from the source only when a read needs bytes, so a slow consumer holds at most
// the chunk in hand
class ByteSource {
	#reader: ReadableStreamDefaultReader<Uint8Array>;
	#chunk: Uint8Array = EMPTY;
	#at = 0;
	#eof = false;

	constructor(stream: ReadableStream<Uint8Array>) {
		this.#reader = stream.getReader();
	}

	async #refill(): Promise<boolean> {
		while (this.#at >= this.#chunk.length) {
			if (this.#eof) return false;
			const next = await this.#reader.read();
			if (next.done) {
				this.#eof = true;
				return false;
			}
			this.#chunk = next.value;
			this.#at = 0;
		}
		return true;
	}

	// up to max bytes as a view into the current chunk; empty only at end of input
	async take(max: number): Promise<Uint8Array> {
		if (!(await this.#refill())) return EMPTY;
		const end = this.#at + Math.min(max, this.#chunk.length - this.#at);
		const out = this.#chunk.subarray(this.#at, end);
		this.#at = end;
		return out;
	}

	// fewer than n bytes only at end of input
	async readUpTo(n: number): Promise<Uint8Array> {
		const out = new Uint8Array(n);
		let got = 0;
		while (got < n) {
			const piece = await this.take(n - got);
			if (piece.length === 0) break;
			out.set(piece, got);
			got += piece.length;
		}
		return got === n ? out : out.subarray(0, got);
	}

	async close(): Promise<void> {
		await this.#reader.cancel().catch(() => {});
	}
}

class EntryBody {
	#src: ByteSource;
	#name: string;
	#size: number;
	#left: number;

	constructor(src: ByteSource, name: string, size: number) {
		this.#src = src;
		this.#name = name;
		this.#size = size;
		this.#left = size;
	}

	async #take(max: number): Promise<Uint8Array> {
		const piece = await this.#src.take(Math.min(max, this.#left));
		if (piece.length === 0) {
			throw new TarParseError(
				`entry ${JSON.stringify(this.#name)} truncated: ${this.#size - this.#left} of ${this.#size} body bytes`
			);
		}
		this.#left -= piece.length;
		return piece;
	}

	async drain(): Promise<void> {
		while (this.#left > 0) await this.#take(this.#left);
	}

	stream(): ReadableStream<Uint8Array> {
		return new ReadableStream<Uint8Array>(
			{
				pull: async (controller) => {
					if (this.#left === 0) {
						controller.close();
						return;
					}
					controller.enqueue(await this.#take(this.#left));
					if (this.#left === 0) controller.close();
				}
			},
			{ highWaterMark: 0 }
		);
	}
}

interface Pending {
	path?: string;
	linkpath?: string;
	size?: number;
	mtime?: number;
}

const padding = (size: number): number => (BLOCK - (size % BLOCK)) % BLOCK;

// unsigned and signed sums both pass, because writers disagree on which one they sum
function verifyChecksum(header: Uint8Array, at: number): void {
	const stored = parseOctal(header, CHECKSUM_AT, CHECKSUM_LEN, 'checksum');
	let unsigned = 0;
	let signed = 0;
	for (let i = 0; i < BLOCK; i++) {
		const b = i >= CHECKSUM_AT && i < CHECKSUM_AT + CHECKSUM_LEN ? SPACE : byteAt(header, i);
		unsigned += b;
		signed += b > 127 ? b - 256 : b;
	}
	if (stored !== unsigned && stored !== signed) {
		throw new TarParseError(`checksum mismatch: header records ${stored}`, at);
	}
}

// strict framing: a bad record is a named error, unlike parseTar's lenient pax scan
function parsePaxRecords(body: Uint8Array): Map<string, string> {
	const out = new Map<string, string>();
	let i = 0;
	while (i < body.length) {
		const sp = body.indexOf(SPACE, i);
		const lenText = sp === -1 ? '' : utf8.decode(body.subarray(i, sp));
		if (!/^[0-9]+$/.test(lenText)) throw new TarParseError('pax record has no length', i);
		const len = Number(lenText);
		if (!Number.isSafeInteger(len) || len <= sp - i + 2 || i + len > body.length) {
			throw new TarParseError('pax record length is out of range', i);
		}
		if (body[i + len - 1] !== NL) {
			throw new TarParseError('pax record does not end with a newline', i);
		}
		const record = body.subarray(sp + 1, i + len - 1);
		const eq = record.indexOf(EQUALS);
		if (eq <= 0) throw new TarParseError('pax record has no key', i);
		out.set(utf8.decode(record.subarray(0, eq)), utf8.decode(record.subarray(eq + 1)));
		i += len;
	}
	return out;
}

function applyPax(records: Map<string, string>, pending: Pending): void {
	for (const [key, value] of records) {
		if (key === 'path') pending.path = value;
		else if (key === 'linkpath') pending.linkpath = value;
		else if (key === 'size') {
			const size = Number(value);
			if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(size)) {
				throw new TarParseError(`pax size ${JSON.stringify(value)} is not a safe integer`);
			}
			pending.size = size;
		} else if (key === 'mtime') {
			const mtime = Number(value);
			if (!/^-?[0-9]+(\.[0-9]+)?$/.test(value) || !Number.isFinite(mtime)) {
				throw new TarParseError(`pax mtime ${JSON.stringify(value)} is not a number`);
			}
			pending.mtime = mtime;
		}
	}
}

function refuseType(name: string, flag: number): never {
	const kind =
		flag === TYPE_CHAR
			? 'character device'
			: flag === TYPE_BLOCK
				? 'block device'
				: flag === TYPE_FIFO
					? 'FIFO'
					: `unknown typeflag 0x${flag.toString(16)}`;
	throw new TarTypeError(name, `${kind} is refused`);
}

// the root is the stripped extraction root. A symlink resolves against its own directory; a hard
// link's target is an archive member name, so it resolves against the root.
function checkLinkTarget(
	name: string,
	type: TarStreamType,
	target: string,
	dirParts: string[]
): void {
	if (target === '') throw new TarPathError(name, 'empty link target');
	if (target.includes('\0') || target.includes('\\')) {
		throw new TarPathError(
			name,
			`link target ${JSON.stringify(target)} has a NUL or backslash`
		);
	}
	if (target.startsWith('/')) {
		throw new TarPathError(name, `absolute link target ${JSON.stringify(target)} is refused`);
	}
	const stack = type === 'symlink' ? [...dirParts] : [];
	for (const seg of target.split('/')) {
		if (seg === '' || seg === '.') continue;
		if (seg !== '..') {
			stack.push(seg);
			continue;
		}
		if (stack.length === 0) {
			throw new TarPathError(name, `link target ${JSON.stringify(target)} escapes the root`);
		}
		stack.pop();
	}
}

/**
 * Reads a tar archive from a byte stream, one entry at a time, without buffering it.
 *
 * Each yielded entry carries its `body` as a stream still tied to the archive. Read it, or leave
 * it: the next `next()` drains whatever is left. Memory is bounded by one 512-byte header, a
 * capped pax or GNU long-name body, and the chunk in hand. The header checksum is verified.
 *
 * Refuses, with a named error: a bad checksum, a truncated header or body, a size that is not a
 * safe integer, a malformed pax record, an absolute, backslashed or `..` path, a link whose target
 * is absolute or leaves the root, a device node, a FIFO or an unknown typeflag. Limits throw
 * `TarLimitError`. Links are refused with `TarTypeError` when `links` is `refuse`.
 *
 * Closing the iterator early (a `break` or `return()`) cancels the input stream.
 *
 * @throws {RangeError} when `strip` is not a non-negative integer.
 * @throws {TarParseError} on a malformed or truncated archive.
 * @throws {TarPathError} on an unsafe member or link path.
 * @throws {TarTypeError} on a refused entry type.
 * @throws {TarLimitError} when a `max*` option is exceeded.
 */
export async function* untarStream(
	input: ReadableStream<Uint8Array>,
	options: UntarStreamOptions = {}
): AsyncGenerator<TarStreamEntry, void, undefined> {
	yield* _readTar(input, options, { offset: 0, members: 0, total: 0 });
}

/** Where a tar read stands before one member: its first header and the limit counters. */
export interface TarPosition {
	/** uncompressed offset of the member's first header */
	offset: number;
	/** members before this one */
	members: number;
	/** sum of their declared sizes */
	total: number;
}

/**
 * {@link untarStream} over input that starts at `from`, reporting each member's position before it
 * is yielded. `onSkip` gets the offset where a member that is not yielded ends, before its data is
 * read past.
 *
 * @internal
 */
export async function* _readTar(
	input: ReadableStream<Uint8Array>,
	options: UntarStreamOptions,
	from: TarPosition,
	onEntry?: (position: TarPosition) => void,
	onSkip?: (end: number) => void
): AsyncGenerator<TarStreamEntry, void, undefined> {
	const strip = options.strip ?? 0;
	if (!Number.isInteger(strip) || strip < 0) {
		throw new RangeError(`untar: strip must be a non-negative integer, got ${strip}`);
	}
	const links = options.links ?? 'keep';

	const src = new ByteSource(input);
	let { offset, members, total } = from;
	let zeroBlocks = 0;
	let pending: Pending = {};
	// a long name or pax record belongs to the member after it
	let group = offset;

	try {
		for (;;) {
			if (pending.path === undefined && pending.linkpath === undefined) {
				if (pending.size === undefined && pending.mtime === undefined) group = offset;
			}
			const header = await src.readUpTo(BLOCK);
			if (header.length === 0) break;
			if (header.length < BLOCK) {
				if (zeroBlocks > 0) break;
				throw new TarParseError(
					`truncated header: ${header.length} of ${BLOCK} bytes at offset ${offset}`,
					offset
				);
			}
			if (isZeroBlock(header, 0)) {
				offset += BLOCK;
				zeroBlocks++;
				if (zeroBlocks >= 2) break;
				continue;
			}
			zeroBlocks = 0;

			const headerAt = offset;
			offset += BLOCK;
			verifyChecksum(header, headerAt);

			const flag = byteAt(header, TYPE_AT);
			const headerSize = parseOctal(header, SIZE_AT, SIZE_LEN, 'size');

			if (
				flag === TYPE_LONGNAME ||
				flag === TYPE_LONGLINK ||
				flag === TYPE_PAX ||
				flag === TYPE_PAX_GLOBAL
			) {
				if (headerSize > META_MAX) {
					throw new TarLimitError(
						'metadata',
						`metadata entry of ${headerSize} bytes exceeds ${META_MAX}`
					);
				}
				const body = await src.readUpTo(headerSize);
				if (body.length < headerSize) {
					throw new TarParseError(
						`metadata entry truncated at offset ${headerAt}`,
						headerAt
					);
				}
				offset += headerSize + (await finishPadding(src, headerSize, headerAt));

				if (flag === TYPE_LONGNAME) pending.path = readCString(body);
				else if (flag === TYPE_LONGLINK) pending.linkpath = readCString(body);
				else if (flag === TYPE_PAX) applyPax(parsePaxRecords(body), pending);
				else parsePaxRecords(body);
				continue;
			}

			const rawName = readField(header, NAME_AT, NAME_LEN);
			// gnu magic ("ustar " with a space) keeps atime in the prefix slot
			const gnu = byteAt(header, MAGIC_END_AT) === SPACE;
			const prefix = gnu ? '' : readField(header, PREFIX_AT, PREFIX_LEN);
			const name = pending.path ?? (prefix === '' ? rawName : `${prefix}/${rawName}`);
			const linkpath = pending.linkpath ?? readField(header, LINKNAME_AT, NAME_LEN);
			const size = pending.size ?? headerSize;
			const mtime = pending.mtime ?? parseOctal(header, MTIME_AT, MTIME_LEN, 'mtime');
			const mode = parseOctal(header, MODE_AT, MODE_LEN, 'mode');
			pending = {};

			let type: TarStreamType;
			if (flag === TYPE_OLD_FILE || flag === TYPE_FILE || flag === TYPE_CONTIGUOUS) {
				type = name.endsWith('/') ? 'directory' : 'file';
			} else if (flag === TYPE_DIR) type = 'directory';
			else if (flag === TYPE_SYMLINK) type = 'symlink';
			else if (flag === TYPE_HARDLINK) type = 'hardlink';
			else refuseType(name, flag);

			if (name === '')
				throw new TarParseError(`entry at offset ${headerAt} has no name`, headerAt);
			if (name.includes('\0')) throw new TarPathError(name, 'NUL is refused in a path');
			if (name.includes('\\')) throw new TarPathError(name, 'backslash is refused in a path');
			const parts = safeParts(name);

			members++;
			total += size;
			if (options.maxEntries !== undefined && members > options.maxEntries) {
				throw new TarLimitError(
					'maxEntries',
					`archive has more than ${options.maxEntries} entries`
				);
			}
			if (options.maxEntryBytes !== undefined && size > options.maxEntryBytes) {
				throw new TarLimitError(
					'maxEntryBytes',
					`entry ${JSON.stringify(name)} is ${size} bytes, over ${options.maxEntryBytes}`
				);
			}
			if (options.maxTotalBytes !== undefined && total > options.maxTotalBytes) {
				throw new TarLimitError(
					'maxTotalBytes',
					`archive exceeds ${options.maxTotalBytes} bytes`
				);
			}
			if (
				options.maxPathBytes !== undefined &&
				encoder.encode(name).length > options.maxPathBytes
			) {
				throw new TarLimitError(
					'maxPathBytes',
					`path ${JSON.stringify(name)} is over ${options.maxPathBytes} bytes`
				);
			}

			const kept = parts.slice(strip);
			if (kept.length === 0) {
				onSkip?.(offset + size);
				offset += await finishEntry(src, name, size, headerAt);
				continue;
			}

			const isLink = type === 'symlink' || type === 'hardlink';
			if (isLink) {
				if (links === 'refuse') throw new TarTypeError(name, `${type} is refused`);
				checkLinkTarget(name, type, linkpath, kept.slice(0, -1));
			}

			const body = new EntryBody(src, name, size);
			const entry: TarStreamEntry = {
				path: kept.join('/'),
				type,
				mode,
				size,
				mtime,
				body: body.stream()
			};
			if (isLink) entry.linkTarget = linkpath;
			onEntry?.({ offset: group, members: members - 1, total: total - size });
			yield entry;

			offset += await finishEntry(src, name, size, headerAt, body);
		}
	} finally {
		await src.close();
	}
}

// skips the 512-byte padding after a body that the header says is `size` bytes long
async function finishPadding(src: ByteSource, size: number, at: number): Promise<number> {
	const pad = padding(size);
	if (pad === 0) return 0;
	const got = await src.readUpTo(pad);
	if (got.length < pad) throw new TarParseError(`padding truncated at offset ${at}`, at);
	return pad;
}

async function finishEntry(
	src: ByteSource,
	name: string,
	size: number,
	at: number,
	body?: EntryBody
): Promise<number> {
	await (body ?? new EntryBody(src, name, size)).drain();
	return size + (await finishPadding(src, size, at));
}
