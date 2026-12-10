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

import { better } from '../../src';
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
			id: integer('id').primaryKey(),
			sum: integer('sum').notNull(),
		});
		const sqlite = new Database(':memory:');
		sqlite.exec(
			'CREATE TABLE agg_stats (id INTEGER PRIMARY KEY NOT NULL, sum INTEGER NOT NULL)',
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
		sqlite.close();
	});
});
