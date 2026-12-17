export const enc = new TextEncoder();
export const dec = new TextDecoder();

export interface Member {
	name: string;
	body?: string | Uint8Array;
	/** typeflag character; '0' is a regular file */
	type?: string;
	mode?: number;
	prefix?: string;
	/** writes the GNU magic, which keeps atime where ustar keeps the prefix */
	gnu?: boolean;
	/** raw bytes for the 12-byte size field, for headers a real tar would never write */
	rawSize?: string | Uint8Array;
	/** raw bytes for the 100-byte linkname field */
	linkname?: string;
}

function put(block: Uint8Array, at: number, value: string | Uint8Array, max: number): void {
	const raw = typeof value === 'string' ? enc.encode(value) : value;
	if (raw.length > max) throw new Error(`fixture field too long: ${raw.length} > ${max}`);
	block.set(raw, at);
}

export const octal = (value: number, width: number) => value.toString(8).padStart(width, '0');

export function concat(parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((n, p) => n + p.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

const bodyBytes = (body: string | Uint8Array | undefined): Uint8Array =>
	typeof body === 'string' ? enc.encode(body) : (body ?? new Uint8Array(0));

/** @param endBlocks how many zero blocks close the archive; two is what tar writes */
export function makeTar(members: Member[], endBlocks = 2): Uint8Array {
	const blocks: Uint8Array[] = [];

	for (const m of members) {
		const body = bodyBytes(m.body);
		const header = new Uint8Array(512);
		put(header, 0, m.name, 100);
		put(header, 100, `${octal(m.mode ?? 0o644, 7)}\0`, 8);
		put(header, 108, '0000000\0', 8);
		put(header, 116, '0000000\0', 8);
		put(header, 124, m.rawSize ?? `${octal(body.length, 11)}\0`, 12);
		put(header, 136, `${octal(0, 11)}\0`, 12);
		// the checksum is defined as the sum with this field read as eight spaces
		header.fill(0x20, 148, 156);
		put(header, 156, m.type ?? '0', 1);
		if (m.linkname !== undefined) put(header, 157, m.linkname, 100);
		if (m.gnu) put(header, 257, 'ustar  \0', 8);
		else {
			put(header, 257, 'ustar\0', 6);
			put(header, 263, '00', 2);
		}
		if (m.prefix !== undefined) put(header, 345, m.prefix, 155);
		let sum = 0;
		for (const b of header) sum += b;
		put(header, 148, `${octal(sum, 6)}\0 `, 8);
		blocks.push(header);

		if (body.length > 0) {
			const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
			padded.set(body);
			blocks.push(padded);
		}
	}

	for (let i = 0; i < endBlocks; i++) blocks.push(new Uint8Array(512));
	return concat(blocks);
}

/** One pax record, `"<len> <key>=<value>\n"`, where len counts its own digits. */
export function paxRecord(key: string, value: string): Uint8Array {
	const tail = enc.encode(` ${key}=${value}\n`);
	let len = tail.length + 1;
	while (String(len).length + tail.length !== len) len = String(len).length + tail.length;
	return concat([enc.encode(String(len)), tail]);
}

export function streamOf(bytes: Uint8Array, chunk = bytes.length): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (let at = 0; at < bytes.length; at += chunk) {
				controller.enqueue(bytes.subarray(at, Math.min(at + chunk, bytes.length)));
			}
			controller.close();
		}
	});
}

export const text = (bytes: Uint8Array | undefined) => dec.decode(bytes);
