import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test';

import { defineRelations } from 'drizzle-orm';
import {
	bigint,
	datetime,
	decimal,
	float,
	index,
	int,
	mysqlTable,
	primaryKey,
	timestamp,
	varchar,
} from 'drizzle-orm/mysql-core';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';

import { better, param } from '../../src';
import {
	type CursorDelegate,
	expectFindManyWalk,
	expectFullWalk,
	idsOf,
	walkPages,
} from './cursor-precision.fixture';
import { regionPlugin } from './scopes.fixture';

const events = mysqlTable(
	'better_drizzle_precision_events',
	{
		id: int('id').primaryKey(),
		at: datetime('at', { fsp: 6 }),
		stamp: timestamp('stamp', { fsp: 5 }),
		ratio: float('ratio'),
		price: decimal('price', { mode: 'number', precision: 30, scale: 10 }),
		size: bigint('size', { mode: 'number' }),
		total: bigint('total', { mode: 'number', unsigned: true }),
		// Exact in JavaScript, so their SQL must not change.
		atMs: datetime('at_ms', { fsp: 3 }),
		atSecond: datetime('at_second'),
		atText: datetime('at_text', { fsp: 6, mode: 'string' }),
		cost: decimal('cost', { mode: 'number' }),
	},
	(table) => [index('better_drizzle_precision_events_at').on(table.at)],
);

const scoped = mysqlTable('better_drizzle_precision_scoped', {
	id: int('id').primaryKey(),
	at: datetime('at', { fsp: 6 }).notNull(),
	region: varchar('region', { length: 8 }).notNull(),
});

const logs = mysqlTable(
	'better_drizzle_precision_logs',
	{
		at: datetime('at', { fsp: 6 }).notNull(),
		id: int('id').notNull(),
	},
	(table) => [primaryKey({ columns: [table.at, table.id] })],
);

const ratios = mysqlTable('better_drizzle_precision_ratios', {
	id: float('id').primaryKey(),
});

const counters = mysqlTable('better_drizzle_precision_counters', {
	id: bigint('id', { mode: 'number' }).primaryKey(),
	name: varchar('name', { length: 8 }).notNull(),
});

const relations = defineRelations({ counters, events, logs, ratios, scoped });

const MYSQL_URL = process.env.MYSQL_URL;

const NAMES = [
	'better_drizzle_precision_events',
	'better_drizzle_precision_scoped',
	'better_drizzle_precision_logs',
	'better_drizzle_precision_ratios',
	'better_drizzle_precision_counters',
];

const LOSSY = ['at', 'stamp', 'ratio', 'price', 'size', 'total'] as const;
const TOKEN_AT = new Date('2024-01-01T00:00:00.123Z');

describe.skipIf(!MYSQL_URL)('cursor precision (MySQL)', () => {
	let connection: mysql.Connection;
	const queries: string[] = [];

	const createClient = () =>
		better(
			drizzle({
				client: connection,
				logger: { logQuery: (query) => queries.push(query) },
				relations,
			}),
		);
	let db: ReturnType<typeof createClient>;
	const delegate = () => db.events as unknown as CursorDelegate;

	beforeAll(async () => {
		connection = await mysql.createConnection({
			multipleStatements: true,
			timezone: 'Z',
			uri: MYSQL_URL,
		});
		await connection.query(`
			set time_zone = '+00:00';
			drop table if exists ${NAMES.join(', ')};
			create table better_drizzle_precision_events (
				id int primary key,
				at datetime(6),
				stamp timestamp(5) null,
				ratio float,
				price decimal(30, 10),
				size bigint,
				total bigint unsigned,
				at_ms datetime(3),
				at_second datetime,
				at_text datetime(6),
				cost decimal,
				key better_drizzle_precision_events_at (at)
			);
			create table better_drizzle_precision_scoped (
				id int primary key, at datetime(6) not null, region varchar(8) not null
			);
			create table better_drizzle_precision_logs (
				at datetime(6) not null, id int not null, primary key (at, id)
			);
			create table better_drizzle_precision_ratios (id float primary key);
			create table better_drizzle_precision_counters (
				id bigint primary key, name varchar(8) not null
			);
		`);
		db = createClient();
	});

	beforeEach(async () => {
		// Inside millisecond .123, id order and time order disagree.
		await connection.query(`
			${NAMES.map((name) => `delete from ${name};`).join('\n')}
			insert into better_drizzle_precision_events (id, at, stamp, ratio, price, size, total) values
				(1, '2024-01-01 00:00:00.123999', '2024-01-01 00:00:00.12399', 0.1234569, 9007199254740993, 9007199254740993, 18446744073709551615),
				(2, '2024-01-01 00:00:00.123456', '2024-01-01 00:00:00.12345', 0.1234567, 9007199254740992, 9007199254740992, 18446744073709551614),
				(3, '2024-01-01 00:00:00.123456', '2024-01-01 00:00:00.12345', 0.1234567, 9007199254740992, 9007199254740992, 18446744073709551614),
				(4, '2024-01-01 00:00:00.123001', '2024-01-01 00:00:00.12301', 0.1234565, 9007199254740991.5, 9007199254740991, 18446744073709551613),
				(5, '2024-01-01 00:00:00.124', '2024-01-01 00:00:00.124', 16777216, 0.1, 9223372036854775807, 9007199254740993),
				(6, '2024-01-01 00:00:00.122999', '2024-01-01 00:00:00.12299', 16777214, 12345678901234567890.1234567891, 9223372036854775806, 9007199254740992),
				(7, null, null, null, null, null, null),
				(8, null, null, null, null, null, null),
				(9, '1969-12-31 23:59:59.9995', '1999-12-31 23:59:59.9995', -0.1234567, -9007199254740993, -9223372036854775808, 0),
				(10, '1969-12-31 23:59:59.9991', '1999-12-31 23:59:59.9991', -0.1234569, -9007199254740993.25, -9223372036854775807, 1),
				(11, '2024-01-01 00:00:00.1235', '2024-01-01 00:00:00.1235', 0, 12345678901234567890.1234567890, 0, 2);
			update better_drizzle_precision_events set
				at_ms = '2024-01-01 00:00:00.123', at_second = '2024-01-01', at_text = at, cost = id;
			insert into better_drizzle_precision_scoped values
				(1, '2024-01-01 00:00:00.1237', 'eu'),
				(2, '2024-01-01 00:00:00.1235', 'us'),
				(3, '2024-01-01 00:00:00.1233', 'eu');
			insert into better_drizzle_precision_counters values
				(1, 'a'), (9007199254740992, 'c'), (9007199254740993, 'd');
		`);
		queries.length = 0;
	});

	afterAll(async () => {
		await connection?.query(`drop table if exists ${NAMES.join(', ')}`);
		await connection?.end();
	});

	test.each(LOSSY)('cursor() visits every row once by %s', async (field) => {
		for (const limit of [1, 3])
			for (const order of [
				'asc',
				'desc',
				{ direction: 'asc', nulls: 'last' },
				{ direction: 'desc', nulls: 'first' },
			])
				await expectFullWalk(delegate(), [{ [field]: order }], limit);
	});

	test.each(LOSSY)('findMany({ cursor }) walks by %s', async (field) => {
		await expectFindManyWalk(delegate(), field, 'asc');
		await expectFindManyWalk(delegate(), field, 'desc');
	});

	test('a deleted or updated cursor row falls back to the token value', async () => {
		const page = async () =>
			idsOf(
				(
					await db.events.cursor({
						after: { at: TOKEN_AT, id: 2 },
						limit: 10,
						orderBy: { at: 'asc' },
					})
				).data,
			);
		await connection.query(
			"update better_drizzle_precision_events set at = '2030-01-01' where id = 2",
		);
		expect(await page()).toEqual([4, 3, 11, 1, 5, 2]);
		await connection.query(
			'delete from better_drizzle_precision_events where id = 2',
		);
		expect(await page()).toEqual([4, 3, 11, 1, 5]);
	});

	test('prepared cursors compare against the stored value', async () => {
		for (const field of ['at', 'stamp', 'ratio', 'price'] as const)
			for (const direction of ['asc', 'desc'] as const) {
				const orderBy = { [field]: direction };
				const args = {
					limit: 2,
					orderBy,
					where: { id: { notIn: [7, 8] } },
				};
				const first = db.events.cursor(args);
				const after = db.events
					.cursor({ ...args, after: param('token') })
					.prepare();
				const before = db.events
					.cursor({ ...args, before: param('token') })
					.prepare();
				const expected = idsOf(
					await db.events.findMany({
						orderBy: [orderBy, { id: 'asc' }],
						where: args.where,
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
			.prepare();
		await expect(
			page.execute({ token: { id: 2, size: 9007199254740992 } }),
		).rejects.toMatchObject({ code: 'INVALID_ARGS' });
	});

	test('columns that are exact in JavaScript keep the plain comparison', async () => {
		for (const [field, value] of [
			['atMs', TOKEN_AT],
			['atSecond', TOKEN_AT],
			['atText', '2024-01-01 00:00:00.123456'],
			['cost', 1],
			['size', 5],
		] as const)
			await db.events.cursor({
				after: { id: 1, [field]: value },
				limit: 1,
				orderBy: { [field]: 'asc' },
			});
		expect(queries.length).toBeGreaterThan(0);
		expect(queries.join('\n')).not.toContain('coalesce');
	});

	test('a forged cursor cannot probe a row of another scope', async () => {
		const eu = better(drizzle({ client: connection, relations }), {
			plugins: [regionPlugin()],
		}).$inRegion('eu');
		// Row 2 is `us` at .1235: comparing with it would hide row 3 (.1233).
		const { data } = await eu.scoped.cursor({
			after: { at: TOKEN_AT, id: 2 },
			limit: 5,
			orderBy: { at: 'asc' },
		});
		expect(idsOf(data)).toEqual([3, 1]);
	});

	test('a lossy primary key is rejected before any query runs', async () => {
		for (const [call, suggestion] of [
			[() => db.logs.cursor({ limit: 1 }), 'fsp: 3'],
			[() => db.ratios.cursor({ limit: 1 }), 'double'],
			[
				() =>
					db.counters.cursor({
						after: { id: 9007199254740992 },
						limit: 1,
					}),
				"mode: 'bigint'",
			],
		] as const) {
			const error = await Promise.resolve(call()).catch((error) => error);
			expect(error).toMatchObject({ code: 'INVALID_ARGS' });
			expect(error.message).toContain(suggestion);
		}
		expect(queries).toHaveLength(0);
	});
});
