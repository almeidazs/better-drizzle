import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import { defineRelations } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import {
	integer,
	numeric,
	real,
	sqliteTable,
	text,
} from 'drizzle-orm/sqlite-core';

import { better, param } from '../../src';
import { runAggregateScenarios } from './aggregate/scenarios';

const customers = sqliteTable('agg_customers', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const orders = sqliteTable('agg_orders', {
	id: integer('id').primaryKey(),
	customerId: integer('customer_id').notNull(),
	country: text('country').notNull(),
	status: text('status', { enum: ['paid', 'pending'] }).notNull(),
	total: numeric('total').notNull(),
	quantity: integer('quantity').notNull(),
	weight: real('weight'),
	views: numeric('views', { mode: 'bigint' }).notNull(),
	createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
	note: text('note'),
	paid: integer('paid', { mode: 'boolean' }).notNull(),
});

const relations = defineRelations({ customers, orders }, (r) => ({
	customers: { orders: r.many.orders() },
	orders: {
		customer: r.one.customers({
			from: r.orders.customerId,
			to: r.customers.id,
		}),
	},
}));

const DDL = `
	CREATE TABLE agg_customers (id INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL);
	CREATE TABLE agg_orders (
		id INTEGER PRIMARY KEY NOT NULL,
		customer_id INTEGER NOT NULL,
		country TEXT NOT NULL,
		status TEXT NOT NULL,
		total NUMERIC NOT NULL,
		quantity INTEGER NOT NULL,
		weight REAL,
		views NUMERIC NOT NULL,
		created_at INTEGER NOT NULL,
		note TEXT,
		paid INTEGER NOT NULL
	);
`;

const open = (options: Parameters<typeof better>[1] = {}) => {
	const sqlite = new Database(':memory:');
	sqlite.exec(DDL);
	return {
		db: better(drizzle({ client: sqlite, relations }), options),
		sqlite,
	};
};

runAggregateScenarios('sqlite', async () => {
	const { db, sqlite } = open();
	return {
		close: () => sqlite.close(),
		db: db as never,
		reset: async () => {},
	};
});

describe('aggregate and groupBy hooks (sqlite)', () => {
	test('run beforeQuery and afterQuery with the aggregate action', async () => {
		const seen: string[] = [];
		const { db, sqlite } = open({
			hooks: {
				afterQuery: (context) => {
					seen.push(`after:${context.action}`);
				},
				beforeQuery: (context) => {
					seen.push(`before:${context.action}`);
				},
			},
		});

		await db.orders.aggregate({ count: true });
		await db.orders.groupBy({ by: ['country'], count: true });
		await db.orders.count({ select: { all: true } });

		expect(seen).toEqual([
			'before:aggregate',
			'after:aggregate',
			'before:groupBy',
			'after:groupBy',
			'before:count',
			'after:count',
		]);
		sqlite.close();
	});
});

describe('groupBy reserved field names (sqlite)', () => {
	test('rejects grouping by a field named after an operator', async () => {
		const stats = sqliteTable('agg_stats', {
			all: integer('all'),
			id: integer('id').primaryKey(),
			sum: integer('sum').notNull(),
		});
		const sqlite = new Database(':memory:');
		sqlite.exec(
			'CREATE TABLE agg_stats (id INTEGER PRIMARY KEY NOT NULL, sum INTEGER NOT NULL, "all" INTEGER)',
		);
		const db = better(
			drizzle({ client: sqlite, relations: defineRelations({ stats }) }),
		);

		const error = await Promise.resolve(
			db.stats.groupBy({
				// @ts-expect-error `sum` is reserved in groupBy results.
				by: ['sum'],
			}),
		).catch((reason: unknown) => reason);

		expect(error).toMatchObject({ code: 'INVALID_ARGS' });
		expect(
			await db.stats.aggregate({ sum: { sum: true }, count: true }),
		).toEqual({ count: 0, sum: { sum: null } });
		sqlite.exec('INSERT INTO agg_stats (id, sum) VALUES (1, 2)');
		expect(await db.stats.count({ select: { all: true } })).toEqual({
			all: 1,
		});
		sqlite.close();
	});
});

describe('aggregate edge cases (sqlite)', () => {
	test('projects columns whose keys overlap Drizzle subquery properties', async () => {
		const records = sqliteTable('agg_subquery_keys', {
			_: integer('quantity'),
			getSQL: integer('score'),
		});
		const sqlite = new Database(':memory:');
		try {
			sqlite.exec(
				'CREATE TABLE agg_subquery_keys (quantity INTEGER, score INTEGER); INSERT INTO agg_subquery_keys VALUES (2, 3)',
			);
			const db = better(
				drizzle({
					client: sqlite,
					relations: defineRelations({ records }),
				}),
			);
			expect(
				await db.records.aggregate({
					sum: { _: true, getSQL: true },
					take: 1,
				}),
			).toEqual({ sum: { _: 2, getSQL: 3 } });
		} finally {
			sqlite.close();
		}
	});

	const seed = () => {
		const { db, sqlite } = open();
		sqlite.exec(`
			INSERT INTO agg_orders VALUES
				(1, 1, 'BR', 'paid', 12.5, 2, NULL, 9007199254740993, 100, NULL, 1),
				(2, 1, 'US', 'paid', 4, 2, NULL, 1, 200, NULL, 1)
		`);
		return { db, sqlite };
	};

	test('compares numeric aggregates with exact string and bigint operands', async () => {
		const { db, sqlite } = seed();
		try {
			expect(
				await db.orders.groupBy({
					by: 'country',
					having: { total: { sum: { in: ['12.5'] } } },
				}),
			).toEqual([{ country: 'BR' }]);
			const prepared = db.orders
				.groupBy({
					by: 'country',
					having: { views: { min: { gt: param('minimum') } } },
				})
				.prepare();
			expect(
				await prepared.execute({ minimum: 9007199254740992n }),
			).toEqual([{ country: 'BR' }]);
		} finally {
			sqlite.close();
		}
	});

	test('rejects invalid numeric bounds instead of matching zero sums', async () => {
		const { db, sqlite } = seed();
		try {
			sqlite.exec('UPDATE agg_orders SET total = 0');
			await expect(
				Promise.resolve(
					db.orders.groupBy({
						by: 'country',
						having: { total: { sum: 'typo' } },
					}),
				),
			).rejects.toMatchObject({ code: 'INVALID_ARGS' });
			const prepared = db.orders
				.groupBy({
					by: 'country',
					having: { total: { sum: param('total') } },
				})
				.prepare();
			await expect(
				prepared.execute({ total: 'typo' }),
			).rejects.toMatchObject({
				code: 'INVALID_ARGS',
			});
		} finally {
			sqlite.close();
		}
	});

	test('preserves 64-bit integer aggregate results beyond JS safe integers', async () => {
		const { db, sqlite } = seed();
		try {
			expect(
				await db.orders.aggregate({
					max: { views: true },
					sum: { views: true },
				}),
			).toEqual({
				max: { views: 9007199254740993n },
				sum: { views: 9007199254740994n },
			});
		} finally {
			sqlite.close();
		}
	});

	test('supports offset without limit for rows and groups, including prepared offsets', async () => {
		const { db, sqlite } = seed();
		try {
			expect(
				await db.orders.aggregate({
					count: true,
					orderBy: { country: 'asc' },
					skip: 1,
				}),
			).toEqual({ count: 1 });
			const prepared = db.orders
				.groupBy({
					by: 'country',
					orderBy: { country: 'asc' },
					skip: param('offset'),
				})
				.prepare();
			expect(await prepared.execute({ offset: 1 })).toEqual([
				{ country: 'US' },
			]);
			await expect(
				prepared.execute({ offset: -1 }),
			).rejects.toMatchObject({
				code: 'INVALID_ARGS',
			});
		} finally {
			sqlite.close();
		}
	});

	test('rejects invalid group sort directions and unknown inherited column names', async () => {
		const { db, sqlite } = seed();
		try {
			await expect(
				Promise.resolve(
					db.orders.groupBy({
						by: 'country',
						orderBy: { country: 'sideways' },
					} as never),
				),
			).rejects.toMatchObject({ code: 'INVALID_ARGS' });
			await expect(
				Promise.resolve(
					db.orders.count({
						select: { constructor: true },
					} as never),
				),
			).rejects.toMatchObject({ code: 'INVALID_ARGS' });
		} finally {
			sqlite.close();
		}
	});
});
