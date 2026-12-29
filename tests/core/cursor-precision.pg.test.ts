import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test';

import { defineRelations } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import {
	bigint,
	index,
	integer,
	numeric,
	pgTable,
	primaryKey,
	text,
	timestamp,
} from 'drizzle-orm/pg-core';
import { drizzle as drizzlePostgresJs } from 'drizzle-orm/postgres-js';
import { Client } from 'pg';
import postgres from 'postgres';

import { better, param } from '../../src';
import { softDelete } from '../../src/plugins/soft-delete';
import {
	type CursorDelegate,
	expectFindManyWalk,
	expectFullWalk,
	idsOf,
	walkPages,
} from './cursor-precision.fixture';
import { regionPlugin } from './scopes.fixture';

const events = pgTable(
	'better_drizzle_precision_events',
	{
		id: integer('id').primaryKey(),
		at: timestamp('at'),
		atTz: timestamp('at_tz', { precision: 5, withTimezone: true }),
		price: numeric('price', { mode: 'number' }),
		size: bigint('size', { mode: 'number' }),
		// Exact in JavaScript, so their SQL must not change.
		atMs: timestamp('at_ms', { precision: 3 }),
		atText: timestamp('at_text', { mode: 'string' }),
		cost: numeric('cost', { mode: 'number', precision: 15, scale: 2 }),
	},
	(table) => [index('better_drizzle_precision_events_at').on(table.at)],
);

const scoped = pgTable('better_drizzle_precision_scoped', {
	id: integer('id').primaryKey(),
	at: timestamp('at').notNull(),
	deletedAt: timestamp('deleted_at'),
	region: text('region').notNull(),
});

const logs = pgTable(
	'better_drizzle_precision_logs',
	{
		at: timestamp('at', { withTimezone: true }).notNull(),
		id: integer('id').notNull(),
	},
	(table) => [primaryKey({ columns: [table.at, table.id] })],
);

const exactLogs = pgTable(
	'better_drizzle_precision_exact_logs',
	{
		at: timestamp('at', { precision: 3, withTimezone: true }).notNull(),
		id: integer('id').notNull(),
	},
	(table) => [primaryKey({ columns: [table.at, table.id] })],
);

const counters = pgTable('better_drizzle_precision_counters', {
	id: bigint('id', { mode: 'number' }).primaryKey(),
	name: text('name').notNull(),
});

const relations = defineRelations({
	counters,
	events,
	exactLogs,
	logs,
	scoped,
});

const DATABASE_URL = process.env.DATABASE_URL;

const TABLES = `better_drizzle_precision_events, better_drizzle_precision_scoped,
	better_drizzle_precision_logs, better_drizzle_precision_exact_logs,
	better_drizzle_precision_counters`;

const LOSSY = ['at', 'atTz', 'price', 'size'] as const;
const TOKEN_AT = new Date('2024-01-01T00:00:00.123Z');

describe.skipIf(!DATABASE_URL)('cursor precision (PostgreSQL)', () => {
	let pg: Client;
	let sqlClient: ReturnType<typeof postgres>;
	const queries: { params: unknown[]; query: string }[] = [];

	const createClient = () =>
		better(
			drizzle({
				client: pg,
				logger: {
					logQuery: (query, params) =>
						queries.push({ params, query }),
				},
				relations,
			}),
		);
	const createScopedClient = () =>
		better(drizzle({ client: pg, relations }), {
			plugins: [regionPlugin(), softDelete()],
		});
	let db: ReturnType<typeof createClient>;

	const delegate = (driver: string) =>
		(driver === 'postgres-js'
			? better(drizzlePostgresJs({ client: sqlClient, relations }))
			: db
		).events as unknown as CursorDelegate;

	beforeAll(async () => {
		pg = new Client({ connectionString: DATABASE_URL });
		await pg.connect();
		sqlClient = postgres(DATABASE_URL as string, {
			max: 1,
			onnotice: () => {},
		});
		await pg.query(`
			drop table if exists ${TABLES};
			create table better_drizzle_precision_events (
				id integer primary key,
				at timestamp,
				at_tz timestamptz(5),
				price numeric,
				size bigint,
				at_ms timestamp(3),
				at_text timestamp,
				cost numeric(15, 2)
			);
			create index better_drizzle_precision_events_at
				on better_drizzle_precision_events (at);
			create table better_drizzle_precision_scoped (
				id integer primary key,
				at timestamp not null,
				deleted_at timestamp,
				region text not null
			);
			create table better_drizzle_precision_logs (
				at timestamptz not null, id integer not null, primary key (at, id)
			);
			create table better_drizzle_precision_exact_logs (
				at timestamptz(3) not null, id integer not null, primary key (at, id)
			);
			create table better_drizzle_precision_counters (
				id bigint primary key, name text not null
			);
		`);
		db = createClient();
	});

	beforeEach(async () => {
		// Inside millisecond .123, id order and time order disagree.
		await pg.query(`
			truncate ${TABLES};
			insert into better_drizzle_precision_events (id, at, at_tz, price, size) values
				(1, '2024-01-01 00:00:00.123999', '2024-01-01 00:00:00.12399Z', 9007199254740993, 9007199254740993),
				(2, '2024-01-01 00:00:00.123456', '2024-01-01 00:00:00.12345Z', 9007199254740992, 9007199254740992),
				(3, '2024-01-01 00:00:00.123456', '2024-01-01 00:00:00.12345Z', 9007199254740992, 9007199254740992),
				(4, '2024-01-01 00:00:00.123001', '2024-01-01 00:00:00.12301Z', 9007199254740991.5, 9007199254740991),
				(5, '2024-01-01 00:00:00.124', '2024-01-01 00:00:00.124Z', 0.1, 9223372036854775807),
				(6, '2024-01-01 00:00:00.122999', '2024-01-01 00:00:00.12299Z', 0.10000000000000000001, 9223372036854775806),
				(7, null, null, null, null),
				(8, null, null, null, null),
				(9, '1969-12-31 23:59:59.9995', '1969-12-31 23:59:59.9995Z', -9007199254740993, -9223372036854775808),
				(10, '1969-12-31 23:59:59.9991', '1969-12-31 23:59:59.9991Z', -9007199254740993.25, -9223372036854775807),
				(11, '2024-01-01 00:00:00.1235', '2024-01-01 00:00:00.1235Z', 0, 0);
			update better_drizzle_precision_events set
				at_ms = date_trunc('milliseconds', at), at_text = at, cost = id;
			insert into better_drizzle_precision_scoped (id, at, region) values
				(1, '2024-01-01 00:00:00.1237', 'eu'),
				(2, '2024-01-01 00:00:00.1235', 'us'),
				(3, '2024-01-01 00:00:00.1233', 'eu');
			insert into better_drizzle_precision_logs values
				('2024-01-01 00:00:00.123999Z', 1), ('2024-01-01 00:00:00.123456Z', 2);
			insert into better_drizzle_precision_exact_logs values
				('2024-01-01 00:00:00.123Z', 1), ('2024-01-01 00:00:00.123Z', 2), ('2024-01-01 00:00:00.124Z', 0);
			insert into better_drizzle_precision_counters values
				(1, 'a'), (9007199254740991, 'b'), (9007199254740992, 'c'), (9007199254740993, 'd');
		`);
		queries.length = 0;
	});

	afterAll(async () => {
		await pg?.query(`drop table if exists ${TABLES}`);
		await pg?.end();
		await sqlClient?.end();
	});

	describe.each(['node-postgres', 'postgres-js'])('%s', (driver) => {
		test.each(LOSSY)(
			'cursor() visits every row once by %s',
			async (field) => {
				for (const limit of [1, 3])
					for (const order of [
						'asc',
						'desc',
						{ direction: 'asc', nulls: 'first' },
						{ direction: 'desc', nulls: 'last' },
					])
						await expectFullWalk(
							delegate(driver),
							[{ [field]: order }],
							limit,
						);
			},
		);

		test.each(LOSSY)('findMany({ cursor }) walks by %s', async (field) => {
			await expectFindManyWalk(delegate(driver), field, 'asc');
			await expectFindManyWalk(delegate(driver), field, 'desc');
		});
	});

	test('two lossy sort columns and a descending primary key', async () => {
		const expected = idsOf(
			await db.events.findMany({
				orderBy: [{ price: 'desc' }, { at: 'asc' }, { id: 'desc' }],
			}),
		);
		const { backwards, forwards } = await walkPages((args) =>
			(db.events as unknown as CursorDelegate).cursor({
				...args,
				limit: 1,
				orderBy: [{ price: 'desc' }, { at: 'asc' }, { id: 'desc' }],
			}),
		);
		expect(forwards).toEqual(expected);
		expect(backwards).toEqual(expected);
	});

	test('tokens survive a JSON round trip', async () => {
		const events = db.events as unknown as CursorDelegate;
		const expected = idsOf(
			await events.findMany({ orderBy: [{ at: 'asc' }, { id: 'asc' }] }),
		);
		const { forwards } = await walkPages((args) =>
			events.cursor({
				...JSON.parse(JSON.stringify(args)),
				limit: 1,
				orderBy: { at: 'asc' },
			}),
		);
		expect(forwards).toEqual(expected);
	});

	test('a deleted cursor row falls back to the token value', async () => {
		await pg.query(
			'delete from better_drizzle_precision_events where id = 2',
		);
		const { data } = await db.events.cursor({
			after: { at: TOKEN_AT, id: 2 },
			limit: 10,
			orderBy: { at: 'asc' },
		});
		expect(idsOf(data)).toEqual([4, 3, 11, 1, 5, 7, 8]);
	});

	test('a cursor row updated between pages does not move the cursor', async () => {
		for (const at of ["'2030-01-01'", "'2000-01-01'", 'null']) {
			await pg.query(
				`update better_drizzle_precision_events set at = ${at} where id = 2`,
			);
			const { data } = await db.events.cursor({
				after: { at: TOKEN_AT, id: 2 },
				limit: 5,
				orderBy: { at: 'asc' },
			});
			expect(idsOf(data)).toEqual([4, 3, 11, 1, 5]);
		}
	});

	test('prepared cursors compare against the stored value', async () => {
		for (const field of ['at', 'atTz', 'price'] as const)
			for (const direction of ['asc', 'desc'] as const) {
				const orderBy = { [field]: direction };
				const where = { id: { notIn: [7, 8] } };
				const args = { limit: 2, orderBy, where };
				const first = db.events.cursor(args);
				const after = db.events
					.cursor({ ...args, after: param('token') })
					.prepare(`precision_after_${field}_${direction}`);
				const before = db.events
					.cursor({ ...args, before: param('token') })
					.prepare(`precision_before_${field}_${direction}`);
				const expected = idsOf(
					await db.events.findMany({
						orderBy: [orderBy, { id: 'asc' }],
						where,
					}),
				);
				const { backwards, forwards } = await walkPages((args) =>
					args.after
						? (after.execute({ token: args.after }) as never)
						: args.before
							? (before.execute({ token: args.before }) as never)
							: (first as never),
				);
				expect(forwards).toEqual(expected);
				expect(backwards).toEqual(expected);
			}
	});

	test('prepared cursors reject unsafe integers', async () => {
		const page = db.events
			.cursor({
				after: param('token'),
				limit: 1,
				orderBy: { size: 'asc' },
			})
			.prepare('precision_unsafe');
		expect(
			(await page.execute({ token: { id: 11, size: 0 } })).data[0]?.id,
		).toBe(4);
		await expect(
			page.execute({ token: { id: 2, size: 9007199254740992 } }),
		).rejects.toMatchObject({ code: 'INVALID_ARGS' });
	});

	test('prepared legacy tokens without the primary key still work', async () => {
		const page = db.events
			.cursor({ after: param('token'), limit: 3, orderBy: { at: 'asc' } })
			.prepare('precision_legacy');
		const { data } = await page.execute({ token: { at: TOKEN_AT } });
		expect(idsOf(data)).toEqual([4, 2, 3]);
	});

	test('tokens without the primary key keep the plain comparison', async () => {
		const { data } = await db.events.cursor({
			after: { at: TOKEN_AT },
			limit: 3,
			orderBy: { at: 'asc' },
		});
		expect(idsOf(data)).toEqual([4, 2, 3]);
		expect(queries[0]?.query).not.toContain('coalesce');
	});

	test('columns that are exact in JavaScript keep their SQL', async () => {
		for (const [field, value] of [
			['atMs', TOKEN_AT],
			['atText', '2024-01-01 00:00:00.123456'],
			['cost', 1.5],
			['size', 5],
		] as const) {
			await db.events.findMany({
				cursor: { id: 1, [field]: value },
				orderBy: [{ [field]: 'asc' }, { id: 'asc' }],
				select: { id: true },
				take: 1,
			});
			const column = `"better_drizzle_precision_events"."${events[field].name}"`;
			const id = '"better_drizzle_precision_events"."id"';
			expect(queries.pop()?.query).toBe(
				`select "id" from "better_drizzle_precision_events" where ((((${column} > $1) or ((${column} is null)))) or (((${column} = $2) and (${id} > $3)))) order by ${column} asc, ${id} asc limit $4`,
			);
		}
	});

	test('a forged cursor cannot probe a row of another scope', async () => {
		const eu = createScopedClient().$inRegion('eu');
		const page = (id: number) =>
			eu.scoped.cursor({
				after: { at: TOKEN_AT, id },
				limit: 5,
				orderBy: { at: 'asc' },
			});
		// Row 2 is `us` at .1235: comparing with it would hide row 3 (.1233).
		expect(idsOf((await page(2)).data)).toEqual([3, 1]);
		expect(idsOf((await page(3)).data)).toEqual([1]);
	});

	test('root scope overrides reach the cursor row', async () => {
		await pg.query(
			"update better_drizzle_precision_scoped set deleted_at = now(), region = 'eu' where id = 2",
		);
		const eu = createScopedClient().$inRegion('eu');
		const { data } = await eu.scoped.cursor({
			after: { at: TOKEN_AT, id: 2 },
			deleted: 'with',
			limit: 5,
			orderBy: { at: 'asc' },
		} as never);
		expect(idsOf(data as never)).toEqual([1]);
	});

	test('count and exists honor the stored value', async () => {
		const cursor = { at: TOKEN_AT, id: 1 };
		const where = { at: { not: null } };
		expect(await db.events.count({ cursor, where } as never)).toBe(1);
		await db.events.delete({ where: { id: 5 } });
		expect(await db.events.exists({ cursor, where } as never)).toBe(false);
	});

	test('a lossy primary key is rejected before any query runs', async () => {
		for (const args of [
			{ limit: 1 },
			{ after: { at: TOKEN_AT, id: 1 }, limit: 1 },
			{ limit: 1, orderBy: { id: 'asc' } },
		] as const) {
			const error = await Promise.resolve(db.logs.cursor(args)).catch(
				(error) => error,
			);
			expect(error).toMatchObject({
				code: 'INVALID_ARGS',
				details: { cursorField: 'at' },
			});
			expect(error.message).toContain("mode: 'string'");
			expect(error.message).toContain('precision: 3');
		}
		await expect(
			Promise.resolve(
				db.logs.findMany({
					cursor: { at: TOKEN_AT, id: 1 },
					orderBy: [{ at: 'asc' }, { id: 'asc' }],
				}),
			),
		).rejects.toMatchObject({ code: 'INVALID_ARGS' });
		expect(queries).toHaveLength(0);

		// A start position that does not identify a row stays allowed.
		expect(
			await db.logs.findMany({
				cursor: { at: TOKEN_AT },
				orderBy: { at: 'asc' },
			}),
		).toHaveLength(2);
	});

	test('a millisecond timestamp in the primary key pages normally', async () => {
		const { backwards, forwards } = await walkPages((args) =>
			(db.exactLogs as unknown as CursorDelegate).cursor({
				...args,
				limit: 1,
			}),
		);
		expect(forwards).toEqual([1, 2, 0]);
		expect(backwards).toEqual([1, 2, 0]);
	});

	test('a bigint primary key is rejected only past the safe range', async () => {
		const page = await db.counters.cursor({ after: { id: 1 }, limit: 1 });
		expect(page.data[0]?.name).toBe('b');
		const last = await db.counters.cursor({
			after: page.pagination.nextCursor,
			limit: 1,
		});
		for (const extra of [
			{},
			{ select: { name: true } },
			{ orderBy: { name: 'asc' } },
		] as object[]) {
			const error = await Promise.resolve(
				db.counters.cursor({
					after: { name: 'c', ...last.pagination.nextCursor },
					limit: 1,
					...extra,
				}),
			).catch((error) => error);
			expect(error).toMatchObject({
				code: 'INVALID_ARGS',
				details: { cursorField: 'id' },
			});
			expect(error.message).toContain("mode: 'bigint'");
		}
	});

	test('the sort still uses an index on the lossy column', async () => {
		await pg.query(`
			insert into better_drizzle_precision_events (id, at)
				select n, timestamp '2024-02-01' + n * interval '1 microsecond'
				from generate_series(100, 20000) n;
			analyze better_drizzle_precision_events;
		`);
		for (const orderBy of [{ at: 'asc' }, { at: 'desc' }] as const) {
			queries.length = 0;
			const { data } = await db.events.cursor({
				after: { at: new Date('2024-02-01T00:00:00.010Z'), id: 10500 },
				limit: 10,
				orderBy,
			});
			expect(data[0]?.id).toBe(orderBy.at === 'asc' ? 10501 : 10499);
			const { params, query } = queries[0] as (typeof queries)[number];
			const plan = (await pg.query(`explain ${query}`, params)).rows
				.map((row) => row['QUERY PLAN'])
				.join('\n');
			expect(plan).toMatch(
				/Index Scan (Backward )?using better_drizzle_precision_events_at /,
			);
			expect(plan).not.toContain('Seq Scan');
		}
	});
});
