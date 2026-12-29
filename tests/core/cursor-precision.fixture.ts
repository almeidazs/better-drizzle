import { expect } from 'bun:test';

type Row = Record<string, unknown> & { id: unknown };
type Token = Record<string, unknown> | null | undefined;
type Order = Record<string, unknown>[];
type Page = {
	data: Row[];
	pagination: { nextCursor: Token; previousCursor: Token };
};

/** The delegate calls the walkers need, for any table of any dialect. */
export type CursorDelegate = {
	cursor(args: object): PromiseLike<Page>;
	findMany(args: object): PromiseLike<Row[]>;
};

export const idsOf = (rows: readonly Row[]) => rows.map((row) => row.id);

// More pages than any test table has rows: a looping cursor stops here.
const MAX_PAGES = 50;

type FetchPage = (args: { after?: Token; before?: Token }) => PromiseLike<Page>;

/** Walks every page forwards, then back to the start, as row ids. */
export const walkPages = async (fetchPage: FetchPage) => {
	let page = await fetchPage({});
	const forwards = idsOf(page.data);
	let pages = 1;
	while (page.pagination.nextCursor && pages < MAX_PAGES) {
		page = await fetchPage({ after: page.pagination.nextCursor });
		forwards.push(...idsOf(page.data));
		pages += 1;
	}
	const backwards = idsOf(page.data);
	pages = 1;
	while (page.pagination.previousCursor && pages < MAX_PAGES) {
		page = await fetchPage({ before: page.pagination.previousCursor });
		backwards.unshift(...idsOf(page.data));
		pages += 1;
	}
	return { backwards, forwards };
};

/** The database's own order, read without a cursor. */
const expectedIds = async (delegate: CursorDelegate, orderBy: Order) =>
	idsOf(await delegate.findMany({ orderBy: [...orderBy, { id: 'asc' }] }));

export const expectFullWalk = async (
	delegate: CursorDelegate,
	orderBy: Order,
	limit: number,
) => {
	const expected = await expectedIds(delegate, orderBy);
	const { backwards, forwards } = await walkPages((args) =>
		delegate.cursor({ ...args, limit, orderBy }),
	);
	expect(forwards).toEqual(expected);
	expect(backwards).toEqual(expected);
};

/** The same walk through `findMany({ cursor, take })`. */
export const expectFindManyWalk = async (
	delegate: CursorDelegate,
	field: string,
	direction: 'asc' | 'desc',
) => {
	const orderBy = [{ [field]: direction }, { id: 'asc' }];
	const expected = await expectedIds(delegate, [{ [field]: direction }]);
	const token = (row: Row | undefined) =>
		row && { id: row.id, [field]: row[field] };

	let rows = await delegate.findMany({ orderBy, take: 2 });
	let last = rows.at(-1);
	const forwards = idsOf(rows);
	for (let page = 0; rows.length && page < MAX_PAGES; page += 1) {
		rows = await delegate.findMany({
			cursor: token(last),
			orderBy,
			take: 2,
		});
		forwards.push(...idsOf(rows));
		last = rows.at(-1) ?? last;
	}
	expect(forwards).toEqual(expected);

	const backwards = [last?.id];
	let first = last;
	for (let page = 0; page < MAX_PAGES; page += 1) {
		rows = await delegate.findMany({
			cursor: token(first),
			orderBy,
			take: -2,
		});
		if (!rows.length) break;
		backwards.unshift(...idsOf(rows));
		first = rows[0];
	}
	expect(backwards).toEqual(expected);
};
