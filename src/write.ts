const BLOCK = 512;
const NAME_LEN = 100;
const PREFIX_LEN = 155;
// the largest size a ustar size field holds: eleven octal digits, 8 GiB - 1
const MAX_OCTAL_SIZE = 0o77777777777;

const TYPEFLAG_FILE = 0x30;
const TYPEFLAG_SYMLINK = 0x32;
const TYPEFLAG_DIR = 0x35;
const TYPEFLAG_PAX = 0x78;

const encoder = new TextEncoder();

/** A member as `tarStream()` accepts it. `size` is required with a stream body, because the header is written first. */
export interface TarWriteEntry {
	path: string;
	mode?: number;
	/** seconds since the epoch; 0 when omitted, so output stays deterministic */
	mtime?: number;
	/** defaults to `file` */
	type?: 'file' | 'dir' | 'symlink';
	/** required for `symlink`, refused for the other types */
	linkTarget?: string;
	size?: number;
	body?: Uint8Array | ReadableStream<Uint8Array>;
}

function octalField(value: number, width: number, field: string): string {
	const max = 8 ** (width - 1);
	if (!Number.isInteger(value) || value < 0 || value >= max) {
		throw new RangeError(`tar: ${field} ${value} does not fit in a ${width}-byte octal field`);
	}
	return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function paddedLength(size: number): number {
	return Math.ceil(size / BLOCK) * BLOCK;
}

// a ustar name is split at the leftmost slash that leaves the name short enough, so the prefix
// is as short as it can be; null means the path needs a pax record
function splitUstar(path: string): { name: string; prefix: string } | null {
	if (encoder.encode(path).length <= NAME_LEN) return { name: path, prefix: '' };
	for (let i = 0; i < path.length; i++) {
		if (path[i] !== '/') continue;
		const name = path.slice(i + 1);
		if (encoder.encode(name).length > NAME_LEN) continue;
		const prefix = path.slice(0, i);
		return encoder.encode(prefix).length <= PREFIX_LEN ? { name, prefix } : null;
	}
	return null;
}

// the length field counts its own digits, so the digit count is found by fixed point
function paxRecord(key: string, value: string): Uint8Array {
	const tail = encoder.encode(` ${key}=${value}\n`);
	let digits = 1;
	while (String(tail.length + digits).length > digits) digits++;
	const head = encoder.encode(String(tail.length + digits));
	const out = new Uint8Array(head.length + tail.length);
	out.set(head);
	out.set(tail, head.length);
	return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

// bytes past the field width are cut, which only the name and linkname fields can hit
function putBytes(block: Uint8Array, at: number, len: number, value: Uint8Array): void {
	block.set(value.subarray(0, len), at);
}

interface HeaderFields {
	name: Uint8Array;
	prefix: string;
	mode: number;
	size: number;
	mtime: number;
	typeflag: number;
	linkname: Uint8Array;
}

function headerBlock(f: HeaderFields): Uint8Array {
	const block = new Uint8Array(BLOCK);
	putBytes(block, 0, NAME_LEN, f.name);
	block.set(encoder.encode(octalField(f.mode, 8, 'mode')), 100);
	block.set(encoder.encode('0000000\0'), 108);
	block.set(encoder.encode('0000000\0'), 116);
	block.set(encoder.encode(octalField(f.size, 12, 'size')), 124);
	block.set(encoder.encode(octalField(f.mtime, 12, 'mtime')), 136);
	block.fill(0x20, 148, 156);
	block[156] = f.typeflag;
	putBytes(block, 157, NAME_LEN, f.linkname);
	block.set(encoder.encode('ustar\0'), 257);
	block.set(encoder.encode('00'), 263);
	block.set(encoder.encode('0000000\0'), 329);
	block.set(encoder.encode('0000000\0'), 337);
	block.set(encoder.encode(f.prefix).subarray(0, PREFIX_LEN), 345);

	let sum = 0;
	for (const b of block) sum += b;
	block.set(encoder.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
	return block;
}

function zeros(length: number): Uint8Array {
	return new Uint8Array(length);
}

async function* writeEntry(entry: TarWriteEntry): AsyncGenerator<Uint8Array, void, undefined> {
	const { path } = entry;
	if (path === '' || path.endsWith('/') || path.includes('\0')) {
		throw new RangeError(`tar: invalid member path ${JSON.stringify(path)}`);
	}

	const type = entry.type ?? 'file';
	if (type !== 'symlink' && entry.linkTarget !== undefined) {
		throw new RangeError(
			`tar: linkTarget is only for symlinks, got ${type} ${JSON.stringify(path)}`
		);
	}
	if (type !== 'file' && (entry.body !== undefined || (entry.size ?? 0) !== 0)) {
		throw new RangeError(`tar: ${type} ${JSON.stringify(path)} takes no body`);
	}

	let size = entry.size ?? 0;
	const body = entry.body;
	if (type === 'file') {
		if (body instanceof Uint8Array) {
			if (entry.size !== undefined && entry.size !== body.length) {
				throw new RangeError(
					`tar: size ${entry.size} does not match body of ${body.length} bytes`
				);
			}
			size = body.length;
		} else if (body === undefined && size !== 0) {
			throw new RangeError(
				`tar: size ${size} given for ${JSON.stringify(path)} without a body`
			);
		} else if (body !== undefined && entry.size === undefined) {
			throw new RangeError(
				`tar: a stream body for ${JSON.stringify(path)} needs size up front`
			);
		}
	}

	const linkTarget = entry.linkTarget ?? '';
	if (type === 'symlink' && linkTarget === '') {
		throw new RangeError(`tar: symlink ${JSON.stringify(path)} needs a linkTarget`);
	}
	if (linkTarget.includes('\0')) throw new RangeError('tar: NUL is refused in a link target');

	const pathBytes = encoder.encode(path);
	const linkBytes = encoder.encode(linkTarget);
	const ustar = splitUstar(path);
	const records: Uint8Array[] = [];
	if (ustar === null) records.push(paxRecord('path', path));
	if (linkBytes.length > NAME_LEN) records.push(paxRecord('linkpath', linkTarget));
	if (size > MAX_OCTAL_SIZE) records.push(paxRecord('size', String(size)));

	if (records.length > 0) {
		const paxBody = concat(records);
		const base = path.slice(path.lastIndexOf('/') + 1);
		yield headerBlock({
			name: encoder.encode(`PaxHeaders/${base}`),
			prefix: '',
			mode: 0o644,
			size: paxBody.length,
			mtime: 0,
			typeflag: TYPEFLAG_PAX,
			linkname: new Uint8Array(0)
		});
		const padded = zeros(paddedLength(paxBody.length));
		padded.set(paxBody);
		yield padded;
	}

	const typeflag =
		type === 'dir' ? TYPEFLAG_DIR : type === 'symlink' ? TYPEFLAG_SYMLINK : TYPEFLAG_FILE;
	const defaultMode = type === 'dir' ? 0o755 : type === 'symlink' ? 0o777 : 0o644;
	yield headerBlock({
		name: ustar?.name === undefined ? pathBytes : encoder.encode(ustar.name),
		prefix: ustar?.prefix ?? '',
		mode: entry.mode ?? defaultMode,
		size: size > MAX_OCTAL_SIZE ? 0 : size,
		mtime: entry.mtime ?? 0,
		typeflag,
		linkname: linkBytes
	});

	if (body instanceof Uint8Array) {
		if (body.length > 0) yield body;
	} else if (body !== undefined) {
		const reader = body.getReader();
		let total = 0;
		try {
			for (;;) {
				const next = await reader.read();
				if (next.done) break;
				total += next.value.length;
				if (total > size) {
					throw new RangeError(
						`tar: body of ${JSON.stringify(path)} yields more than ${size} bytes`
					);
				}
				if (next.value.length > 0) yield next.value;
			}
			if (total !== size) {
				throw new RangeError(
					`tar: body of ${JSON.stringify(path)} yields ${total} bytes, size says ${size}`
				);
			}
		} finally {
			await reader.cancel().catch(() => {});
		}
	}

	const pad = paddedLength(size) - size;
	if (pad > 0) yield zeros(pad);
}

async function* writeArchive(
	entries: AsyncIterable<TarWriteEntry> | Iterable<TarWriteEntry>
): AsyncGenerator<Uint8Array, void, undefined> {
	for await (const entry of entries) yield* writeEntry(entry);
	yield zeros(BLOCK * 2);
}

/**
 * Writes a tar archive as a byte stream, one header or body chunk per pull.
 *
 * A stream body is copied through as it arrives, so the archive is never held whole. Output is
 * deterministic: uid and gid are 0, no user or group names are written, and a missing `mtime` is 0.
 * A member whose path does not fit the ustar name and prefix fields, or whose size is over 8 GiB,
 * gets a pax extended header. A link target over 100 bytes also gets one.
 *
 * The stream errors if a stream body yields a different number of bytes than `size` declares.
 *
 * @throws {RangeError} on an invalid path, a size or body that disagree, a stream body without
 *   `size`, a symlink without `linkTarget`, or a value a header field cannot hold.
 */
export function tarStream(
	entries: AsyncIterable<TarWriteEntry> | Iterable<TarWriteEntry>
): ReadableStream<Uint8Array> {
	const chunks = writeArchive(entries);
	return new ReadableStream<Uint8Array>(
		{
			pull: async (controller) => {
				const next = await chunks.next();
				if (next.done) controller.close();
				else controller.enqueue(next.value);
			},
			cancel: async () => {
				await chunks.return(undefined);
			}
		},
		{ highWaterMark: 0 }
	);
}
