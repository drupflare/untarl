/**
 * A malformed, truncated, or out-of-range archive. Messages start with `untar: `; `offset` is the
 * byte position when it is known.
 */
export class TarParseError extends Error {
	offset: number | undefined;

	constructor(message: string, offset?: number) {
		super(`untar: ${message}`);
		this.name = 'TarParseError';
		this.offset = offset;
	}
}

/**
 * A member whose path would escape the target directory. Never thrown by `parseTar()`. Messages
 * start with `untar: `; `path` is the refused name.
 */
export class TarPathError extends Error {
	path: string;

	constructor(path: string, reason: string) {
		super(`untar: refused path ${JSON.stringify(path)}: ${reason}`);
		this.name = 'TarPathError';
		this.path = path;
	}
}

/**
 * A member that exceeds one of the limits passed to `untarStream()`. Messages start with `untar: `;
 * `limit` names the option that was exceeded.
 */
export class TarLimitError extends Error {
	limit: string;

	constructor(limit: string, message: string) {
		super(`untar: ${message}`);
		this.name = 'TarLimitError';
		this.limit = limit;
	}
}

/**
 * A member of a type the stream reader refuses: a device node, a FIFO, an unknown typeflag, or a
 * link when `links: 'refuse'` is set. Messages start with `untar: `; `path` is the member name.
 */
export class TarTypeError extends Error {
	path: string;

	constructor(path: string, reason: string) {
		super(`untar: refused entry ${JSON.stringify(path)}: ${reason}`);
		this.name = 'TarTypeError';
		this.path = path;
	}
}
