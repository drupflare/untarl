import { execFileSync, spawnSync } from 'node:child_process';
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
	TarLimitError,
	TarParseError,
	TarPathError,
	TarTypeError,
	parseTar,
	untarStream,
	type UntarStreamOptions
} from '../src/index.js';
import { concat, enc, makeTar, octal, paxRecord, streamOf, text, type Member } from './fixtures.js';

interface Got {
	path: string;
	type: string;
	mode: number;
	size: number;
	mtime: number;
	linkTarget?: string;
	data: string;
}

async function readBody(body: ReadableStream<Uint8Array>): Promise<string> {
	const parts: Uint8Array[] = [];
	for await (const chunk of body) parts.push(chunk);
	return text(concat(parts));
}

async function collect(
	bytes: Uint8Array,
	options: UntarStreamOptions = {},
	chunk = bytes.length
): Promise<Got[]> {
	const out: Got[] = [];
	for await (const e of untarStream(streamOf(bytes, chunk), options)) {
		const got: Got = {
			path: e.path,
			type: e.type,
			mode: e.mode,
			size: e.size,
			mtime: e.mtime,
			data: await readBody(e.body)
		};
		if (e.linkTarget !== undefined) got.linkTarget = e.linkTarget;
		out.push(got);
	}
	return out;
}

async function firstError(bytes: Uint8Array, options?: UntarStreamOptions): Promise<unknown> {
	try {
		await collect(bytes, options);
	} catch (e) {
		return e;
	}
	return undefined;
}

const mixed: Member[] = [
	{ name: 'mod/', type: '5' },
	{ name: 'mod/mod.info.yml', body: 'name: Mod\n', mode: 0o600 },
	{ name: 'mod/src/Plugin/Block.php', body: '<?php\n// block\n' },
	{ name: 'mod/empty.txt', body: '' },
	{ name: 'mod/bin.dat', body: new Uint8Array([0, 1, 2, 255, 128, 10, 13, 0]) }
];

describe('untarStream: entries match parseTar', () => {
	it('yields the same names, types, sizes and bytes as the buffered reader', async () => {
		const archive = makeTar(mixed);
		const buffered = parseTar(archive);
		const streamed = await collect(archive);
		// the stream reader drops the trailing slash of a directory name
		expect(streamed.map((e) => [e.path, e.type, e.size])).toEqual(
			buffered.map((e) => [e.name.replace(/\/$/, ''), e.type, e.size])
		);
		for (const [i, entry] of buffered.entries()) {
			if (entry.type === 'file') expect(streamed[i]?.data).toBe(text(entry.bytes));
		}
	});

	it('reads the mode and the zero mtime the header records', async () => {
		const [, info] = await collect(makeTar(mixed));
		expect(info).toMatchObject({ path: 'mod/mod.info.yml', mode: 0o600, mtime: 0 });
	});

	it('yields the same entries when the input arrives one byte at a time', async () => {
		const archive = makeTar([
			{ name: '././@LongLink', type: 'L', body: `mod/${'deep_'.repeat(30)}z.txt\0` },
			{ name: 'stub.txt', body: 'long name' },
			{ name: 'mod/a.bin', body: new Uint8Array(1500).fill(7) }
		]);
		const whole = await collect(archive);
		expect(await collect(archive, {}, 1)).toEqual(whole);
		expect(await collect(archive, {}, 7)).toEqual(whole);
		expect(await collect(archive, {}, 513)).toEqual(whole);
	});

	it('yields nothing for an empty input', async () => {
		expect(await collect(new Uint8Array(0))).toEqual([]);
	});

	it('stops at the two zero blocks and never reads what follows', async () => {
		const archive = concat([
			makeTar([{ name: 'mod/a.txt', body: 'a' }]),
			makeTar([{ name: 'mod/never.txt', body: 'x' }])
		]);
		expect((await collect(archive)).map((e) => e.path)).toEqual(['mod/a.txt']);
	});

	it('lets the caller skip a body without reading it', async () => {
		const archive = makeTar([
			{ name: 'mod/skip.bin', body: new Uint8Array(3000).fill(1) },
			{ name: 'mod/keep.txt', body: 'kept' }
		]);
		const names: string[] = [];
		let kept = '';
		for await (const e of untarStream(streamOf(archive, 100))) {
			names.push(e.path);
			if (e.path === 'mod/keep.txt') kept = await readBody(e.body);
		}
		expect(names).toEqual(['mod/skip.bin', 'mod/keep.txt']);
		expect(kept).toBe('kept');
	});

	it('closes the input when the caller stops early', async () => {
		let cancelled = false;
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					makeTar([
						{ name: 'mod/a.txt', body: 'a' },
						{ name: 'mod/b', body: 'b' }
					])
				);
			},
			cancel() {
				cancelled = true;
			}
		});
		for await (const _ of untarStream(input)) break;
		expect(cancelled).toBe(true);
	});
});

describe('untarStream: names, pax and GNU long names', () => {
	it('applies a pax path to the entry it describes', async () => {
		const long = `mod/${'pax_component_'.repeat(9)}z.txt`;
		const got = await collect(
			makeTar([
				{ name: 'PaxHeaders/mod', type: 'x', body: paxRecord('path', long) },
				{ name: 'mod/truncated.txt', body: 'paxed' }
			])
		);
		expect(got.map((e) => [e.path, e.data])).toEqual([[long, 'paxed']]);
	});

	it('takes mtime from a pax record, including a fractional one', async () => {
		const got = await collect(
			makeTar([
				{
					name: 'PaxHeaders/a',
					type: 'x',
					body: concat([paxRecord('mtime', '1700000000.5'), paxRecord('uid', '1000')])
				},
				{ name: 'mod/a.txt', body: 'a' }
			])
		);
		expect(got[0]?.mtime).toBe(1700000000.5);
	});

	it('takes size from a pax record over the header size field', async () => {
		const got = await collect(
			makeTar([
				{
					name: 'PaxHeaders/a',
					type: 'x',
					body: paxRecord('size', '5')
				},
				{ name: 'mod/a.txt', body: 'hello', rawSize: '00000000000\0' }
			])
		);
		expect(got).toEqual([
			expect.objectContaining({ path: 'mod/a.txt', size: 5, data: 'hello' })
		]);
	});

	it('resolves a GNU L long name and consumes a K long link name without emitting it', async () => {
		const long = `mod/src/${'deeply_nested_'.repeat(8)}name.txt`;
		const got = await collect(
			makeTar([
				{ name: '././@LongLink', type: 'L', body: `${long}\0` },
				{ name: long.slice(0, 100), body: 'long' },
				{ name: '././@LongLink', type: 'K', body: `${'a'.repeat(120)}\0` },
				{ name: 'mod/s', type: '2', linkname: 'x' }
			])
		);
		expect(got.map((e) => [e.path, e.type])).toEqual([
			[long, 'file'],
			['mod/s', 'symlink']
		]);
	});

	it('joins a ustar prefix onto the name', async () => {
		const got = await collect(
			makeTar([{ name: 'file.txt', prefix: 'verylongmodule/src', body: 'p' }])
		);
		expect(got[0]?.path).toBe('verylongmodule/src/file.txt');
	});

	it('reads a pax header with a malformed record as a named error, not a silent skip', async () => {
		const bad = makeTar([{ name: 'PaxHeaders/a', type: 'x', body: 'not a pax record' }]);
		expect(await firstError(bad)).toBeInstanceOf(TarParseError);
	});

	it('refuses a GNU long name over the metadata cap', async () => {
		const huge = makeTar([{ name: '././@LongLink', type: 'L', body: 'a'.repeat(70 * 1024) }]);
		const err = await firstError(huge);
		expect(err).toBeInstanceOf(TarLimitError);
		expect((err as TarLimitError).limit).toBe('metadata');
	});
});

describe('untarStream: strip', () => {
	const wrapped = makeTar([
		{ name: 'mod/', type: '5' },
		{ name: 'mod/mod.info.yml', body: 'name: Mod' },
		{ name: 'mod/src/Block.php', body: '<?php' }
	]);

	it('drops the leading components and yields the stripped path', async () => {
		const got = await collect(wrapped, { strip: 1 });
		expect(got.map((e) => e.path)).toEqual(['mod.info.yml', 'src/Block.php']);
	});

	it('keeps the full path at the default strip of 0', async () => {
		const got = await collect(wrapped);
		expect(got.map((e) => e.path)).toEqual(['mod', 'mod/mod.info.yml', 'mod/src/Block.php']);
	});

	it('refuses a negative or fractional strip with a RangeError', async () => {
		await expect(collect(wrapped, { strip: -1 })).rejects.toThrow(RangeError);
		await expect(collect(wrapped, { strip: 1.5 })).rejects.toThrow(RangeError);
	});
});

describe('untarStream: checksum and truncation', () => {
	it('refuses a header whose checksum does not match', async () => {
		const archive = makeTar([{ name: 'mod/a.txt', body: 'a' }]);
		archive[1] = archive[1]! ^ 0x01;
		const err = await firstError(archive);
		expect(err).toBeInstanceOf(TarParseError);
		expect((err as TarParseError).message).toMatch(/checksum mismatch/);
	});

	it('accepts a checksum summed as signed bytes, as some writers do', async () => {
		const archive = makeTar([{ name: 'mod/é.txt', body: 'a' }]);
		let unsigned = 0;
		let signed = 0;
		for (let i = 0; i < 512; i++) {
			const b = i >= 148 && i < 156 ? 0x20 : archive[i]!;
			unsigned += b;
			signed += b > 127 ? b - 256 : b;
		}
		expect(signed).not.toBe(unsigned);
		expect(signed).toBeGreaterThan(0);
		archive.set(enc.encode(`${octal(signed, 6)}\0 `), 148);
		expect(await collect(archive)).toHaveLength(1);
	});

	it('refuses a header cut short, naming the offset', async () => {
		const archive = makeTar([{ name: 'mod/a.txt', body: 'a' }]);
		const err = await firstError(archive.slice(0, 1024 + 40));
		expect(err).toBeInstanceOf(TarParseError);
		expect((err as TarParseError).message).toMatch(/truncated header/);
	});

	it('refuses a body cut short when read', async () => {
		const archive = makeTar([{ name: 'mod/a.txt', body: 'a'.repeat(600) }]);
		const gen = untarStream(streamOf(archive.slice(0, 512 + 300)));
		const first = await gen.next();
		await expect(readBody(first.value!.body)).rejects.toThrow(/truncated/);
	});

	it('refuses a body cut short when the caller skips it', async () => {
		const archive = makeTar([
			{ name: 'mod/a.txt', body: 'a'.repeat(600) },
			{ name: 'mod/b.txt', body: 'b' }
		]);
		await expect(firstError(archive.slice(0, 512 + 300))).resolves.toBeInstanceOf(
			TarParseError
		);
	});

	it('refuses a size that is not a safe integer', async () => {
		const huge = makeTar([
			{ name: 'PaxHeaders/a', type: 'x', body: paxRecord('size', '99999999999999999999') },
			{ name: 'mod/a.txt', body: 'a' }
		]);
		const err = await firstError(huge);
		expect(err).toBeInstanceOf(TarParseError);
		expect((err as TarParseError).message).toMatch(/not a safe integer/);
	});

	it('refuses a GNU base-256 size', async () => {
		const wide = new Uint8Array(12);
		wide[0] = 0x80;
		wide[11] = 0x01;
		expect(await firstError(makeTar([{ name: 'mod/a.txt', rawSize: wide }]))).toBeInstanceOf(
			TarParseError
		);
	});

	it('refuses a pax record whose length runs past the header body', async () => {
		const body = enc.encode('999 path=mod/a.txt\n');
		const err = await firstError(makeTar([{ name: 'PaxHeaders/a', type: 'x', body }]));
		expect(err).toBeInstanceOf(TarParseError);
		expect((err as TarParseError).message).toMatch(/pax record length is out of range/);
	});

	it('refuses a pax record with no key', async () => {
		const body = enc.encode('8 nokey\n');
		const err = await firstError(makeTar([{ name: 'PaxHeaders/a', type: 'x', body }]));
		expect((err as TarParseError).message).toMatch(/pax record has no key/);
	});
});

describe('untarStream: path safety', () => {
	it.each([
		['a parent-relative member', '../escape.txt'],
		['a parent-relative member below the wrapper', 'mod/../../escape.txt'],
		['an absolute member', '/etc/passwd'],
		['a backslash in the name', 'mod\\evil.txt']
	])('refuses %s with TarPathError', async (_label, name) => {
		expect(await firstError(makeTar([{ name, body: 'x' }]))).toBeInstanceOf(TarPathError);
	});

	it('refuses a NUL byte carried in a pax path', async () => {
		const body = paxRecord('path', 'mod/a\u0000b.txt');
		const err = await firstError(
			makeTar([
				{ name: 'PaxHeaders/a', type: 'x', body },
				{ name: 'mod/x', body: 'x' }
			])
		);
		expect(err).toBeInstanceOf(TarPathError);
	});

	it('refuses a hostile directory name, even though it has no body', async () => {
		expect(await firstError(makeTar([{ name: '../evil/', type: '5' }]))).toBeInstanceOf(
			TarPathError
		);
	});

	it('allows a filename that merely starts with dots', async () => {
		expect(
			(await collect(makeTar([{ name: 'mod/..hidden', body: 'x' }]))).map((e) => e.path)
		).toEqual(['mod/..hidden']);
	});
});

describe('untarStream: links', () => {
	it('keeps a symlink whose target stays inside the root', async () => {
		const got = await collect(
			makeTar([{ name: 'mod/sub/link', type: '2', linkname: '../mod.info.yml' }])
		);
		expect(got).toEqual([
			expect.objectContaining({
				path: 'mod/sub/link',
				type: 'symlink',
				linkTarget: '../mod.info.yml'
			})
		]);
	});

	it('refuses a symlink whose target climbs out of the root', async () => {
		const err = await firstError(
			makeTar([{ name: 'mod/link', type: '2', linkname: '../../etc' }])
		);
		expect(err).toBeInstanceOf(TarPathError);
	});

	it('refuses a symlink with an absolute target', async () => {
		const err = await firstError(
			makeTar([{ name: 'mod/link', type: '2', linkname: '/etc/passwd' }])
		);
		expect(err).toBeInstanceOf(TarPathError);
	});

	it('refuses a hard link whose target is an escape', async () => {
		const err = await firstError(makeTar([{ name: 'mod/hard', type: '1', linkname: '../x' }]));
		expect(err).toBeInstanceOf(TarPathError);
	});

	it('keeps a hard link to a member inside the archive', async () => {
		const got = await collect(
			makeTar([
				{ name: 'mod/a.txt', body: 'a' },
				{ name: 'mod/b.txt', type: '1', linkname: 'mod/a.txt' }
			])
		);
		expect(got[1]).toMatchObject({ type: 'hardlink', linkTarget: 'mod/a.txt' });
	});

	it('refuses every link when links is refuse', async () => {
		const err = await firstError(makeTar([{ name: 'mod/link', type: '2', linkname: 'a' }]), {
			links: 'refuse'
		});
		expect(err).toBeInstanceOf(TarTypeError);
	});

	it.each([
		['a character device', '3'],
		['a block device', '4'],
		['a FIFO', '6'],
		['an unknown typeflag', 'Z']
	])('refuses %s with TarTypeError', async (_label, type) => {
		expect(await firstError(makeTar([{ name: 'mod/x', type, body: '' }]))).toBeInstanceOf(
			TarTypeError
		);
	});
});

describe('untarStream: limits', () => {
	const two = makeTar([
		{ name: 'mod/a.txt', body: 'aaaa' },
		{ name: 'mod/b.txt', body: 'bbbb' }
	]);

	it('refuses more entries than maxEntries', async () => {
		const err = await firstError(two, { maxEntries: 1 });
		expect(err).toBeInstanceOf(TarLimitError);
		expect((err as TarLimitError).limit).toBe('maxEntries');
	});

	it('refuses one entry declared over maxEntryBytes, before its body is read', async () => {
		const err = await firstError(two, { maxEntryBytes: 3 });
		expect((err as TarLimitError).limit).toBe('maxEntryBytes');
	});

	it('refuses a total over maxTotalBytes', async () => {
		const err = await firstError(two, { maxTotalBytes: 7 });
		expect((err as TarLimitError).limit).toBe('maxTotalBytes');
	});

	it('refuses a path over maxPathBytes in UTF-8 bytes', async () => {
		const err = await firstError(makeTar([{ name: 'mod/ñññ.txt', body: 'x' }]), {
			maxPathBytes: 10
		});
		expect((err as TarLimitError).limit).toBe('maxPathBytes');
	});

	it('passes an archive exactly at each limit', async () => {
		const got = await collect(two, {
			maxEntries: 2,
			maxEntryBytes: 4,
			maxTotalBytes: 8,
			maxPathBytes: 9
		});
		expect(got).toHaveLength(2);
	});
});

describe('untarStream: backpressure', () => {
	it('pulls the input only as far as the reader reads', async () => {
		const archive = makeTar([{ name: 'mod/big.bin', body: new Uint8Array(1024 * 1024) }]);
		let pulls = 0;
		let at = 0;
		const source = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					if (at >= archive.length) {
						controller.close();
						return;
					}
					controller.enqueue(archive.slice(at, at + 4096));
					at += 4096;
				}
			},
			{ highWaterMark: 0 }
		);

		const gen = untarStream(source);
		const first = await gen.next();
		const reader = first.value!.body.getReader();
		await reader.read();
		await reader.read();
		// 256 chunks in the archive; two body reads need about three
		expect(pulls).toBeLessThan(10);
		expect(at).toBeLessThan(archive.length);
		await reader.cancel();
		await gen.return(undefined);
	});
});

describe('untarStream: system tar archives', () => {
	const hasTar = spawnSync('tar', ['--version']).status === 0;
	let archive: Uint8Array;
	let longDir: string;
	const longFile = `mod/${'x'.repeat(70)}/${'y'.repeat(70)}/long-file-name.txt`;

	beforeAll(() => {
		if (!hasTar) return;
		const base = mkdtempSync(join(tmpdir(), 'untarl-'));
		const mod = join(base, 'mod');
		mkdirSync(join(mod, 'src', 'Plugin'), { recursive: true });
		writeFileSync(join(mod, 'mod.info.yml'), 'name: Mod\n');
		writeFileSync(join(mod, 'src', 'Plugin', 'Block.php'), '<?php\n');
		writeFileSync(join(mod, 'empty.txt'), '');
		symlinkSync('mod.info.yml', join(mod, 'link.yml'));
		linkSync(join(mod, 'mod.info.yml'), join(mod, 'hard.yml'));
		longDir = join(mod, 'x'.repeat(70), 'y'.repeat(70));
		mkdirSync(longDir, { recursive: true });
		writeFileSync(join(longDir, 'long-file-name.txt'), 'long');
		const out = join(base, 'out.tar');
		execFileSync('tar', ['-cf', out, '-C', base, 'mod'], {
			env: { ...process.env, COPYFILE_DISABLE: '1' }
		});
		archive = new Uint8Array(readFileSync(out));
	});

	it.skipIf(!hasTar)('reads a GNU or bsdtar archive to the same files as parseTar', async () => {
		const files = new Map(
			parseTar(archive)
				.filter((e) => e.type === 'file')
				.map((e) => [e.name, text(e.bytes)])
		);
		// the two names share one inode, so tar stores the second as a hard link
		expect(files.get('mod/mod.info.yml') ?? files.get('mod/hard.yml')).toBe('name: Mod\n');
		expect(files.get('mod/src/Plugin/Block.php')).toBe('<?php\n');
		expect(files.get('mod/empty.txt')).toBe('');
		expect(files.get(longFile)).toBe('long');

		const streamed = await collect(archive);
		const streamFiles = new Map(
			streamed.filter((e) => e.type === 'file').map((e) => [e.path, e.data])
		);
		expect(streamFiles).toEqual(files);
	});

	it.skipIf(!hasTar)('yields the symlink and the hard link with their targets', async () => {
		const got = await collect(archive);
		expect(got.find((e) => e.path === 'mod/link.yml')).toMatchObject({
			type: 'symlink',
			linkTarget: 'mod.info.yml'
		});
		const hard = got.filter((e) => e.type === 'hardlink');
		expect(hard).toHaveLength(1);
		expect(['mod/mod.info.yml', 'mod/hard.yml']).toContain(hard[0]?.linkTarget);
	});
});
