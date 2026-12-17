import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTar, tarStream, untarStream, type TarWriteEntry } from '../src/index.js';
import { concat, enc, text } from './fixtures.js';

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const chunk of stream) parts.push(chunk);
	return concat(parts);
}

const write = (entries: Iterable<TarWriteEntry>) => readAllBytes(tarStream(entries));

async function streamed(bytes: Uint8Array) {
	const out = [];
	for await (const e of untarStream(new Response(bytes).body!)) {
		out.push({
			path: e.path,
			type: e.type,
			mode: e.mode,
			mtime: e.mtime,
			linkTarget: e.linkTarget,
			data: text(await readAllBytes(e.body))
		});
	}
	return out;
}

const sample: TarWriteEntry[] = [
	{ path: 'mod', type: 'dir', mode: 0o755 },
	{ path: 'mod/a.txt', body: new TextEncoder().encode('hello'), mode: 0o600, mtime: 1700000000 },
	{ path: 'mod/bin.dat', body: new Uint8Array([0, 1, 2, 255, 128, 10, 13, 0]) },
	{ path: 'mod/empty.txt' },
	{ path: 'mod/link', type: 'symlink', linkTarget: 'a.txt' }
];

describe('tarStream: round trips through both readers', () => {
	it('reads back every member through parseTar', async () => {
		const files = parseTar(await write(sample)).filter((e) => e.type === 'file');
		expect(files.map((e) => [e.name, e.size])).toEqual([
			['mod/a.txt', 5],
			['mod/bin.dat', 8],
			['mod/empty.txt', 0]
		]);
		expect(text(files[0]?.bytes)).toBe('hello');
		expect(files[1]?.bytes).toEqual(new Uint8Array([0, 1, 2, 255, 128, 10, 13, 0]));
	});

	it('reads back types, modes, mtimes and link targets through untarStream', async () => {
		const got = await streamed(await write(sample));
		expect(got.map((e) => [e.path, e.type])).toEqual([
			['mod', 'directory'],
			['mod/a.txt', 'file'],
			['mod/bin.dat', 'file'],
			['mod/empty.txt', 'file'],
			['mod/link', 'symlink']
		]);
		expect(got[1]).toMatchObject({ mode: 0o600, mtime: 1700000000, data: 'hello' });
		expect(got[4]).toMatchObject({ linkTarget: 'a.txt' });
	});

	it('round-trips a multi-chunk stream body with its declared size', async () => {
		const chunks = [new Uint8Array(700).fill(1), new Uint8Array(3).fill(2), new Uint8Array(0)];
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const c of chunks) controller.enqueue(c);
				controller.close();
			}
		});
		const bytes = await write([{ path: 'mod/big.bin', body, size: 703 }]);
		const [entry] = parseTar(bytes);
		expect(entry?.bytes).toEqual(concat(chunks));
	});
});

describe('tarStream: deterministic and well formed', () => {
	it('writes the same bytes for the same input', async () => {
		expect(await write(sample)).toEqual(await write(sample));
	});

	it('writes uid, gid and user names as zero and empty', async () => {
		const header = (await write([{ path: 'mod/a.txt', body: enc.encode('a') }])).subarray(
			0,
			512
		);
		expect(text(header.subarray(108, 116))).toBe('0000000\0');
		expect(text(header.subarray(116, 124))).toBe('0000000\0');
		expect(header.subarray(265, 297).every((b) => b === 0)).toBe(true);
		expect(header.subarray(297, 329).every((b) => b === 0)).toBe(true);
	});

	it('pads to whole blocks and ends with two zero blocks', async () => {
		const bytes = await write([{ path: 'mod/a.txt', body: enc.encode('a') }]);
		expect(bytes.length % 512).toBe(0);
		expect(bytes.subarray(bytes.length - 1024).every((b) => b === 0)).toBe(true);
	});

	it('writes a mtime of zero when none is given', async () => {
		const [entry] = await streamed(await write([{ path: 'mod/a.txt', body: enc.encode('a') }]));
		expect(entry?.mtime).toBe(0);
	});

	it('writes an empty archive as two zero blocks', async () => {
		const bytes = await write([]);
		expect(bytes.length).toBe(1024);
		expect(parseTar(bytes)).toEqual([]);
	});
});

describe('tarStream: pax extended headers', () => {
	it('splits a path that fits the ustar prefix and name without a pax header', async () => {
		const path = `${'a'.repeat(60)}/${'b'.repeat(60)}/c.txt`;
		const bytes = await write([{ path, body: enc.encode('c') }]);
		expect(bytes[156]).toBe(0x30);
		expect(bytes[345]).toBe(0x61);
		expect(parseTar(bytes)[0]?.name).toBe(path);
	});

	it('writes a pax path record for a path past the ustar split limit', async () => {
		const path = `mod/${'seg_'.repeat(70)}f.txt`;
		const bytes = await write([{ path, body: enc.encode('long') }]);
		expect(bytes[156]).toBe(0x78);
		expect(parseTar(bytes).map((e) => e.name)).toEqual([path]);
		const [entry] = await streamed(bytes);
		expect(entry?.path).toBe(path);
		expect(entry?.data).toBe('long');
	});

	it('writes a pax linkpath record for a symlink target over 100 bytes', async () => {
		const target = `../${'up_'.repeat(30)}target.txt`;
		const got = await streamed(
			await write([{ path: 'mod/link', type: 'symlink', linkTarget: target }])
		);
		expect(got[0]).toMatchObject({ type: 'symlink', linkTarget: target });
	});

	it('declares a body over 8 GiB in a pax size record and leaves the header size zero', async () => {
		const eightGiB = 8 * 1024 ** 3;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(1));
			}
		});
		const reader = tarStream([{ path: 'mod/huge.bin', body, size: eightGiB + 1 }]).getReader();
		const paxHeader = (await reader.read()).value!;
		const paxBody = (await reader.read()).value!;
		expect(text(paxHeader.subarray(0, 12))).toBe('PaxHeaders/h');
		expect(text(paxBody)).toContain(`size=${eightGiB + 1}\n`);
		await reader.cancel();
	});
});

describe('tarStream: stream bodies must match their declared size', () => {
	const fromChunks = (chunks: Uint8Array[]) =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const c of chunks) controller.enqueue(c);
				controller.close();
			}
		});

	it('errors the stream when the body yields fewer bytes than size', async () => {
		const body = fromChunks([new Uint8Array(5)]);
		await expect(write([{ path: 'mod/a', body, size: 8 }])).rejects.toThrow(
			/yields 5 bytes, size says 8/
		);
	});

	it('errors the stream when the body yields more bytes than size', async () => {
		const body = fromChunks([new Uint8Array(5), new Uint8Array(5)]);
		await expect(write([{ path: 'mod/a', body, size: 8 }])).rejects.toThrow(
			/yields more than 8/
		);
	});

	it('refuses a stream body with no size up front', async () => {
		await expect(
			write([{ path: 'mod/a', body: fromChunks([new Uint8Array(2)]) }])
		).rejects.toThrow(/needs size up front/);
	});

	it('refuses a Uint8Array body whose length differs from size', async () => {
		await expect(write([{ path: 'mod/a', body: new Uint8Array(2), size: 3 }])).rejects.toThrow(
			RangeError
		);
	});
});

describe('tarStream: refusals on bad input', () => {
	it.each([
		['an empty path', { path: '' }],
		['a trailing slash', { path: 'mod/' }],
		['a NUL in the path', { path: 'mod/a\u0000b' }],
		['a symlink with no target', { path: 'mod/l', type: 'symlink' as const }],
		['a linkTarget on a file', { path: 'mod/a', linkTarget: 'x' }],
		['a body on a directory', { path: 'mod', type: 'dir' as const, body: new Uint8Array(1) }]
	] satisfies [string, TarWriteEntry][])('refuses %s', async (_label, entry) => {
		await expect(write([entry])).rejects.toThrow(RangeError);
	});

	it('refuses a mode that does not fit the header field', async () => {
		await expect(write([{ path: 'mod/a', mode: -1 }])).rejects.toThrow(RangeError);
	});
});

describe('tarStream: pull-based output', () => {
	it('builds an entry only when the reader asks for its chunks', async () => {
		let built = 0;
		function* entries(): Generator<TarWriteEntry> {
			for (let i = 0; i < 1000; i++) {
				built++;
				yield { path: `mod/f${i}`, body: enc.encode('x') };
			}
		}
		const reader = tarStream(entries()).getReader();
		await reader.read();
		expect(built).toBeLessThanOrEqual(2);
		await reader.cancel();
	});
});

const hasTar = spawnSync('tar', ['--version']).status === 0;

describe.skipIf(!hasTar)('tarStream: the system tar reads what we write', () => {
	it('lists and extracts a tarStream archive with the system tar', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'untarl-write-'));
		const file = join(dir, 'out.tar');
		writeFileSync(file, await write(sample));
		const listing = execFileSync('tar', ['-tf', file], { encoding: 'utf8' });
		expect(listing).toContain('mod/a.txt');
		expect(listing).toContain('mod/empty.txt');
		const content = execFileSync('tar', ['-xOf', file, 'mod/a.txt'], { encoding: 'utf8' });
		expect(content).toBe('hello');
	});
});
