import { constants, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { TarCheckpoint, UntarResumableOptions } from '../src/index.js';
import { TarLimitError, TarParseError, untarResumable } from '../src/index.js';
import { concat, enc, makeTar, type Member } from './fixtures.js';

// a fixed generator, so the archives are the same on every run
let seed = 7;
const random = () => (seed = (Math.imul(seed, 48271) >>> 0) % 2147483647);

// noise becomes stored blocks, runs become long matches, small alphabets become dynamic codes
function body(i: number): Uint8Array {
	const size = 2000 + (random() % 40000);
	if (i % 3 === 0) return Uint8Array.from({ length: size }, () => random() & 0xff);
	if (i % 3 === 1) return new Uint8Array(size).fill(65 + (i % 26));
	return enc.encode('<?php function f() { return $value; }\n'.repeat(1 + size / 40));
}

const long = `${'nested/'.repeat(20)}file.php`;
const members: Member[] = [
	...Array.from({ length: 120 }, (_, i) => ({ name: `site/file-${i}.php`, body: body(i) })),
	{ name: '././@LongLink', type: 'L', body: `${long}\0` },
	{ name: 'truncated-name', body: 'behind a long name' },
	{ name: 'site/last.txt', body: 'end' }
];
const tar = makeTar(members);

const archives = {
	'plain tar': tar,
	'gzip level 0': gzipSync(tar, { level: 0 }),
	'gzip level 1': gzipSync(tar, { level: 1 }),
	'gzip level 9': gzipSync(tar, { level: 9 }),
	'gzip with fixed codes': gzipSync(tar, { strategy: constants.Z_FIXED }),
	'gzip in two members with padding': concat([
		gzipSync(tar.subarray(0, 700_001)),
		gzipSync(tar.subarray(700_001)),
		new Uint8Array(300)
	])
};

function source(bytes: Uint8Array, chunk = 65536) {
	const opened: number[] = [];
	const open = (offset: number) => {
		opened.push(offset);
		let at = offset;
		return new ReadableStream<Uint8Array>({
			pull(controller) {
				if (at >= bytes.length) return controller.close();
				controller.enqueue(bytes.slice(at, (at += chunk)));
			}
		});
	};
	return { open, opened };
}

interface Read {
	path: string;
	bytes: Uint8Array;
	checkpoint: TarCheckpoint;
}

async function read(bytes: Uint8Array, options: UntarResumableOptions = {}, chunk?: number) {
	const { open, opened } = source(bytes, chunk);
	const entries: Read[] = [];
	for await (const entry of untarResumable(open, options)) {
		const data = new Uint8Array(await new Response(entry.body).arrayBuffer());
		entries.push({ path: entry.path, bytes: data, checkpoint: entry.checkpoint });
	}
	return { entries, opened };
}

const summary = (entries: Read[]) => entries.map((e) => [e.path, e.bytes.length, sum(e.bytes)]);
const sum = (bytes: Uint8Array) => bytes.reduce((a, b) => (Math.imul(a, 31) + b) | 0, 0);

const expected = async () => (await read(tar)).entries;

describe.each(Object.entries(archives))('%s', (_, bytes) => {
	it('reads every member as the archive holds it', async () => {
		const { entries } = await read(bytes);
		expect(entries.map((e) => e.path).slice(-2)).toEqual([long, 'site/last.txt']);
		expect(summary(entries)).toEqual(summary(await expected()));
		expect(entries[3]!.bytes).toEqual(members[3]!.body);
	});

	it('continues at any checkpoint without reading from the start', async () => {
		const { entries } = await read(bytes);
		for (const k of [1, 40, 77, 119, 120, 121]) {
			const from = structuredClone(entries[k]!.checkpoint);
			const rest = await read(bytes, { from });
			expect(summary(rest.entries), `from member ${k}`).toEqual(summary(entries.slice(k)));
			if (k > 40) expect(rest.opened[0], `offset for member ${k}`).toBeGreaterThan(0);
		}
	});
});

describe('resumable gzip', () => {
	const small = gzipSync(makeTar(members.slice(0, 4)));

	it('copes with input that arrives a few bytes at a time', async () => {
		const { entries } = await read(small, {}, 7);
		const rest = await read(small, { from: entries[2]!.checkpoint }, 7);
		expect(summary(rest.entries)).toEqual(summary(entries.slice(2)));
	});

	it('skips the file name a gzip header may carry', async () => {
		const named = concat([small.subarray(0, 10), enc.encode('site.tar\0'), small.subarray(10)]);
		named[3] = 8;
		expect((await read(named)).entries).toHaveLength(4);
	});

	// each mark held is a 32 KiB window, which once grew with the size of the member being read
	it.each([
		['read by the caller', 0, ['a/first', 'a/big', 'a/after']],
		['dropped by strip', 2, ['after']]
	])('holds a few marks through a large member %s', async (_, strip, paths) => {
		const noise = Uint8Array.from({ length: 4 << 20 }, () => random() & 0xff);
		const big = gzipSync(
			makeTar([
				{ name: 'a/first', body: 'x' },
				{ name: strip ? 'big' : 'a/big', body: noise },
				{ name: strip ? 'a/b/after' : 'a/after', body: 'y' }
			])
		);
		let most = 0;
		const options = { strip, onHeld: (held: number) => (most = Math.max(most, held)) };
		const { entries } = await read(big, options);
		expect(entries.map((e) => e.path)).toEqual(paths);
		expect(most).toBeLessThanOrEqual(3);

		const last = entries.at(-1)!;
		expect(last.checkpoint.gzip!.out).toBeGreaterThan(3 << 20);
		const rest = await read(big, { strip, from: last.checkpoint });
		expect(summary(rest.entries)).toEqual(summary([last]));
	});

	it('keeps the member limit across a resume', async () => {
		const { entries } = await read(small);
		const from = entries[2]!.checkpoint;
		await expect(read(small, { from, maxEntries: 3 })).rejects.toThrow(TarLimitError);
	});

	it.each([
		['is cut short', small.subarray(0, small.length - 40)],
		['fails its checksum', corrupt(small, small.length - 6)],
		['has bytes after the end', concat([small, enc.encode('junk')])]
	])('refuses a stream that %s', async (_, bytes) => {
		await expect(read(bytes)).rejects.toThrow(TarParseError);
	});
});

function corrupt(bytes: Uint8Array, at: number): Uint8Array {
	// a Buffer's slice is a view, which would damage the shared fixture
	const copy = new Uint8Array(bytes);
	copy[at]! ^= 0xff;
	return copy;
}
