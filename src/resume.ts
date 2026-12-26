import { _inflateResumable, type GzipMark } from './inflate.js';
import {
	_readTar,
	type TarPosition,
	type TarStreamEntry,
	type UntarStreamOptions
} from './stream.js';

export type { GzipMark } from './inflate.js';

/**
 * Where a resumable read can be continued. Plain data with one `Uint8Array`, so it survives
 * `structuredClone` and Durable Object storage; `JSON.stringify` does not keep the bytes.
 */
export interface TarCheckpoint extends TarPosition {
	/** present when the archive is gzipped */
	gzip?: GzipMark;
}

/** The archive's bytes from `offset` to the end, such as an R2 range read. */
export type OpenArchive = (
	offset: number
) => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;

/** A member, with the checkpoint that yields it again. */
export interface ResumableTarEntry extends TarStreamEntry {
	/** pass as `from` to get this member again and everything after it */
	checkpoint: TarCheckpoint;
}

/** {@link untarStream}'s options, plus where to continue. */
export interface UntarResumableOptions extends UntarStreamOptions {
	/** continue at the member this checkpoint came with */
	from?: TarCheckpoint;
	/** @internal how many gzip marks are held, each a 32 KiB window */
	onHeld?: (marks: number) => void;
}

// reads enough to see the gzip magic and hands back a stream that still starts at byte 0
async function sniff(
	stream: ReadableStream<Uint8Array>
): Promise<{ gzip: boolean; stream: ReadableStream<Uint8Array> }> {
	const reader = stream.getReader();
	const held: Uint8Array[] = [];
	const head: number[] = [];
	while (head.length < 2) {
		const next = await reader.read();
		if (next.done) break;
		held.push(next.value);
		head.push(...next.value.subarray(0, 2 - head.length));
	}
	return {
		gzip: head[0] === 0x1f && head[1] === 0x8b,
		stream: new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					const chunk = held.shift();
					if (chunk) return controller.enqueue(chunk);
					const next = await reader.read();
					if (next.done) controller.close();
					else controller.enqueue(next.value);
				},
				cancel: (reason) => reader.cancel(reason)
			},
			{ highWaterMark: 0 }
		)
	};
}

function skip(stream: ReadableStream<Uint8Array>, bytes: number): ReadableStream<Uint8Array> {
	let left = bytes;
	return stream.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				if (left >= chunk.length) left -= chunk.length;
				else {
					controller.enqueue(chunk.subarray(left));
					left = 0;
				}
			}
		})
	);
}

/**
 * Reads a `.tar` or `.tar.gz` that can be left and picked up again, both formats alike. Each
 * member carries the checkpoint that yields it again, so a caller with a budget stops before a
 * member, stores `entry.checkpoint` and passes it as `from` next time.
 *
 * Gzip is inflated here and not by `DecompressionStream`, which cannot save its place. Resuming a
 * gzipped archive reads again from the last deflate block at or before the member.
 *
 * @example
 * ```ts
 * const open = async (offset: number) => (await bucket.get(key, { range: { offset } }))!.body;
 * for await (const entry of untarResumable(open, { from: saved })) {
 * 	if (outOfBudget()) return save(entry.checkpoint);
 * 	await store(entry.path, entry.body);
 * }
 * ```
 */
export async function* untarResumable(
	open: OpenArchive,
	options: UntarResumableOptions = {}
): AsyncGenerator<ResumableTarEntry, void, undefined> {
	const { from, onHeld, ...tarOptions } = options;
	const marks: GzipMark[] = [];
	// no checkpoint still to be made can point before this offset
	let floor = 0;
	// only the last block at or before an offset can still be needed
	const prune = (offset: number) => {
		while (marks.length > 1 && marks[1]!.out <= offset) marks.shift();
	};
	// marks arrive while a body is read, so one large member must not collect them
	const inflate = (raw: ReadableStream<Uint8Array>, mark?: GzipMark) =>
		_inflateResumable(
			raw,
			(next) => {
				marks.push(next);
				prune(floor);
				onHeld?.(marks.length);
			},
			mark
		);

	let gzipped: boolean;
	let tar: ReadableStream<Uint8Array>;
	if (from?.gzip) {
		gzipped = true;
		const raw = await open(Math.floor(from.gzip.bit / 8));
		tar = skip(inflate(raw, from.gzip), from.offset - from.gzip.out);
	} else if (from) {
		gzipped = false;
		tar = await open(from.offset);
	} else {
		const first = await sniff(await open(0));
		gzipped = first.gzip;
		tar = gzipped ? inflate(first.stream) : first.stream;
	}

	let position: TarPosition = from ?? { offset: 0, members: 0, total: 0 };
	const entries = _readTar(
		tar,
		tarOptions,
		position,
		(next) => (position = next),
		(end) => (floor = end)
	);
	for await (const entry of entries) {
		const checkpoint: TarCheckpoint = { ...position };
		if (gzipped) {
			prune(position.offset);
			checkpoint.gzip = marks[0]!;
		}
		// set only now, so this member's own mark was taken first
		floor = position.offset + entry.size;
		yield Object.assign(entry, { checkpoint });
	}
}
