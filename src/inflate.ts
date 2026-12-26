import { TarParseError } from './errors.js';

// DecompressionStream cannot save its place, so a resumable read needs its own inflater

/** Where a gzip stream can be picked up again: the start of one deflate block. */
export interface GzipMark {
	/** position of the block in the compressed input, in bits */
	bit: number;
	/** uncompressed bytes produced before the block */
	out: number;
	/** up to 32 KiB of output before the block, which the block may copy from */
	window: Uint8Array;
	/** CRC-32 of the current gzip member so far */
	crc: number;
	/** bytes of the current gzip member so far, modulo 2^32 */
	length: number;
}

const WINDOW = 32768;
const FLUSH = WINDOW + 65536;
// the longest run one symbol can append
const MATCH_MAX = 258;
// more than a dynamic block header or a gzip trailer and next header need
const LOOKAHEAD = 4096;

const LENGTH_BASE = [
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
	163, 195, 227, 258
];
const LENGTH_EXTRA = [
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0
];
const DIST_BASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
	3073, 4097, 6145, 8193, 12289, 16385, 24577
];
const DIST_EXTRA = [
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13
];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const CRC = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(crc: number, bytes: Uint8Array): number {
	let c = ~crc;
	for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
	return ~c >>> 0;
}

const bad = (why: string): never => {
	throw new TarParseError(`gzip: ${why}`);
};

// a decoding table indexed by the next `bits` input bits; each cell is (symbol << 4) | length
class Huffman {
	readonly table = new Uint16Array(1 << 15);
	mask = 0;

	build(lengths: Uint8Array): this {
		const count = new Uint16Array(16);
		for (const len of lengths) count[len]!++;
		let max = 15;
		while (max > 0 && count[max] === 0) max--;
		this.mask = (1 << max) - 1;
		this.table.fill(0, 0, 1 << max);

		const next = new Uint16Array(16);
		let code = 0;
		let left = 1;
		for (let len = 1; len <= max; len++) {
			left = (left << 1) - count[len]!;
			if (left < 0) bad('over-subscribed code');
			code = (code + (len > 1 ? count[len - 1]! : 0)) << 1;
			next[len] = code;
		}
		for (let symbol = 0; symbol < lengths.length; symbol++) {
			const len = lengths[symbol]!;
			if (len === 0) continue;
			let c = next[len]!++;
			let reversed = 0;
			for (let i = 0; i < len; i++) {
				reversed = (reversed << 1) | (c & 1);
				c >>>= 1;
			}
			for (let i = reversed; i <= this.mask; i += 1 << len) {
				this.table[i] = (symbol << 4) | len;
			}
		}
		return this;
	}
}

const FIXED_LITERALS = new Huffman().build(
	Uint8Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8))
);
const FIXED_DISTANCES = new Huffman().build(new Uint8Array(30).fill(5));

type State = 'member' | 'block' | 'stored' | 'codes' | 'trailer' | 'done';

class Inflater {
	#reader: ReadableStreamDefaultReader<Uint8Array>;
	#in = new Uint8Array(0);
	#pos = 0;
	// compressed offset of #in[0]
	#base: number;
	#eof = false;
	#bits = 0;
	#count = 0;

	#out = new Uint8Array(FLUSH + MATCH_MAX);
	#at = 0;
	#emitted = 0;
	#produced = 0;
	#crc = 0;
	#length = 0;
	#marked = -1;
	#pending: Uint8Array[] = [];
	readonly #onMark: (mark: GzipMark) => void;
	readonly #from: GzipMark | undefined;

	#state: State = 'member';
	#last = false;
	#stored = 0;
	#literals = FIXED_LITERALS;
	#distances = FIXED_DISTANCES;
	readonly #dynLiterals = new Huffman();
	readonly #dynDistances = new Huffman();
	readonly #codeLengths = new Huffman();

	constructor(
		input: ReadableStream<Uint8Array>,
		onMark: (mark: GzipMark) => void,
		from?: GzipMark
	) {
		this.#reader = input.getReader();
		this.#base = from ? Math.floor(from.bit / 8) : 0;
		this.#onMark = onMark;
		this.#from = from;
	}

	async #need(bytes: number): Promise<void> {
		while (!this.#eof && this.#in.length - this.#pos < bytes) {
			const next = await this.#reader.read();
			if (next.done) {
				this.#eof = true;
				break;
			}
			const rest = this.#in.subarray(this.#pos);
			const joined = new Uint8Array(rest.length + next.value.length);
			joined.set(rest);
			joined.set(next.value, rest.length);
			this.#base += this.#pos;
			this.#in = joined;
			this.#pos = 0;
		}
	}

	async cancel(): Promise<void> {
		await this.#reader.cancel().catch(() => {});
	}

	#fill(): void {
		while (this.#count <= 24 && this.#pos < this.#in.length) {
			this.#bits |= this.#in[this.#pos++]! << this.#count;
			this.#count += 8;
		}
	}

	#take(n: number): number {
		if (this.#count < n) this.#fill();
		if (this.#count < n) bad('input ends early');
		const value = this.#bits & ((1 << n) - 1);
		this.#bits >>>= n;
		this.#count -= n;
		return value;
	}

	#symbol(code: Huffman): number {
		if (this.#count < 15) this.#fill();
		const cell = code.table[this.#bits & code.mask]!;
		const len = cell & 15;
		if (len === 0 || len > this.#count) bad('invalid code');
		this.#bits >>>= len;
		this.#count -= len;
		return cell >>> 4;
	}

	#byte(): number {
		return this.#take(8);
	}

	#align(): void {
		const drop = this.#count & 7;
		this.#bits >>>= drop;
		this.#count -= drop;
	}

	#header(): void {
		if (this.#byte() !== 0x1f || this.#byte() !== 0x8b) bad('not a gzip stream');
		if (this.#byte() !== 8) bad('unknown compression method');
		const flags = this.#byte();
		for (let i = 0; i < 6; i++) this.#byte();
		if (flags & 4) {
			let extra = this.#byte() | (this.#byte() << 8);
			while (extra-- > 0) this.#byte();
		}
		for (const flag of [8, 16]) {
			if (flags & flag) while (this.#byte() !== 0);
		}
		if (flags & 2) this.#take(16);
		this.#crc = 0;
		this.#length = 0;
		this.#state = 'block';
	}

	#dynamic(): void {
		const literals = this.#take(5) + 257;
		const distances = this.#take(5) + 1;
		const codes = this.#take(4) + 4;
		const order = new Uint8Array(19);
		for (let i = 0; i < codes; i++) order[ORDER[i]!] = this.#take(3);
		this.#codeLengths.build(order);

		const lengths = new Uint8Array(literals + distances);
		for (let i = 0; i < lengths.length;) {
			const symbol = this.#symbol(this.#codeLengths);
			if (symbol < 16) {
				lengths[i++] = symbol;
				continue;
			}
			if (symbol === 16 && i === 0) bad('repeat with nothing before it');
			const value = symbol === 16 ? lengths[i - 1]! : 0;
			let repeat =
				symbol === 16
					? 3 + this.#take(2)
					: symbol === 17
						? 3 + this.#take(3)
						: 11 + this.#take(7);
			if (i + repeat > lengths.length) bad('repeat past the end');
			while (repeat-- > 0) lengths[i++] = value;
		}
		this.#literals = this.#dynLiterals.build(lengths.subarray(0, literals));
		this.#distances = this.#dynDistances.build(lengths.subarray(literals));
	}

	// a mark copies the window, so one per 64 KiB of output is enough
	#mark(): void {
		this.#commit();
		if (this.#marked >= 0 && this.#produced - this.#marked < 65536) return;
		this.#marked = this.#produced;
		this.#onMark({
			bit: (this.#base + this.#pos) * 8 - this.#count,
			out: this.#produced,
			window: this.#out.slice(Math.max(0, this.#at - WINDOW), this.#at),
			crc: this.#crc,
			length: this.#length
		});
	}

	#block(): void {
		this.#mark();
		this.#last = this.#take(1) === 1;
		const type = this.#take(2);
		if (type === 0) {
			this.#align();
			this.#stored = this.#take(16);
			if (this.#take(16) !== (~this.#stored & 0xffff)) bad('stored length check');
			this.#state = 'stored';
			return;
		}
		if (type === 3) bad('reserved block type');
		if (type === 1) {
			this.#literals = FIXED_LITERALS;
			this.#distances = FIXED_DISTANCES;
		} else this.#dynamic();
		this.#state = 'codes';
	}

	#endBlock(): void {
		this.#state = this.#last ? 'trailer' : 'block';
	}

	// decodes until the output is full, the input runs low or the block ends
	#codes(): void {
		const out = this.#out;
		while (this.#at < FLUSH) {
			if (!this.#eof && this.#in.length - this.#pos < 8) return;
			const symbol = this.#symbol(this.#literals);
			if (symbol < 256) {
				out[this.#at++] = symbol;
				continue;
			}
			if (symbol === 256) {
				this.#endBlock();
				return;
			}
			if (symbol > 285) bad('invalid length code');
			let length = LENGTH_BASE[symbol - 257]! + this.#take(LENGTH_EXTRA[symbol - 257]!);
			const code = this.#symbol(this.#distances);
			if (code > 29) bad('invalid distance code');
			const distance = DIST_BASE[code]! + this.#take(DIST_EXTRA[code]!);
			let from = this.#at - distance;
			if (from < 0) bad('distance before the start');
			if (distance >= length) {
				out.copyWithin(this.#at, from, from + length);
				this.#at += length;
			} else {
				while (length-- > 0) out[this.#at++] = out[from++]!;
			}
		}
	}

	#copyStored(): void {
		while (this.#stored > 0 && this.#count >= 8 && this.#at < FLUSH) {
			this.#out[this.#at++] = this.#take(8);
			this.#stored--;
		}
		if (this.#count === 0) {
			const n = Math.min(this.#stored, FLUSH - this.#at, this.#in.length - this.#pos);
			this.#out.set(this.#in.subarray(this.#pos, this.#pos + n), this.#at);
			this.#pos += n;
			this.#at += n;
			this.#stored -= n;
			if (n === 0 && this.#stored > 0 && this.#eof && this.#at < FLUSH) {
				bad('input ends early');
			}
		}
		if (this.#stored === 0) this.#endBlock();
	}

	// accounts for output not yet counted and answers it
	#commit(): Uint8Array {
		const fresh = this.#out.subarray(this.#emitted, this.#at);
		this.#crc = crc32(this.#crc, fresh);
		this.#length = (this.#length + fresh.length) >>> 0;
		this.#produced += fresh.length;
		this.#emitted = this.#at;
		if (fresh.length > 0) this.#pending.push(fresh.slice());
		return fresh;
	}

	async #trailer(): Promise<void> {
		this.#align();
		this.#commit();
		const crc = (this.#take(16) | (this.#take(16) << 16)) >>> 0;
		const length = (this.#take(16) | (this.#take(16) << 16)) >>> 0;
		if (crc !== this.#crc || length !== this.#length) bad('checksum mismatch');
		this.#at = 0;
		this.#emitted = 0;
		// another member may follow; zero padding after the last one is ignored
		await this.#need(LOOKAHEAD);
		this.#fill();
		if (this.#count >= 16 && (this.#bits & 0xffff) === 0x8b1f) {
			this.#state = 'member';
			return;
		}
		while (this.#count > 0 || this.#pos < this.#in.length || !this.#eof) {
			await this.#need(1);
			this.#fill();
			if (this.#count === 0) break;
			if (this.#take(8) !== 0) bad('trailing data');
		}
		this.#state = 'done';
	}

	async *chunks(): AsyncGenerator<Uint8Array, void, undefined> {
		const from = this.#from;
		if (from) {
			await this.#need(1);
			const skip = from.bit % 8;
			if (skip > 0) {
				this.#fill();
				this.#bits >>>= skip;
				this.#count -= skip;
			}
			this.#out.set(from.window);
			this.#at = this.#emitted = from.window.length;
			this.#produced = from.out;
			this.#crc = from.crc;
			this.#length = from.length;
			this.#state = 'block';
		}
		while (this.#state !== 'done') {
			// a member header may carry a 64 KiB extra field
			await this.#need(this.#state === 'member' ? 70_000 : LOOKAHEAD);
			if (this.#state === 'member') this.#header();
			else if (this.#state === 'block') this.#block();
			else if (this.#state === 'stored') this.#copyStored();
			else if (this.#state === 'codes') this.#codes();
			else await this.#trailer();

			if (this.#at >= FLUSH) {
				this.#commit();
				this.#out.copyWithin(0, this.#at - WINDOW, this.#at);
				this.#at = this.#emitted = WINDOW;
			}
			while (this.#pending.length > 0) yield this.#pending.shift()!;
		}
	}
}

/**
 * Inflates a gzip stream and reports each deflate block it enters, so the read can be continued.
 *
 * With `from`, `input` must start at byte `Math.floor(from.bit / 8)` of the compressed stream.
 *
 * @internal
 */
export function _inflateResumable(
	input: ReadableStream<Uint8Array>,
	onMark: (mark: GzipMark) => void,
	from?: GzipMark
): ReadableStream<Uint8Array> {
	const inflater = new Inflater(input, onMark, from);
	const chunks = inflater.chunks();
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				const next = await chunks.next();
				if (next.done) controller.close();
				else controller.enqueue(next.value);
			},
			async cancel() {
				await inflater.cancel();
			}
		},
		{ highWaterMark: 0 }
	);
}
