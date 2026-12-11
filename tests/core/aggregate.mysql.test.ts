import { defineRelations, sql } from 'drizzle-orm';
import {
	bigint,
	boolean,
	datetime,
	decimal,
	double,
	int,
	mysqlTable,
	text,
	varchar,
} from 'drizzle-orm/mysql-core';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';

import { better, param } from '../../src';
import { runAggregateScenarios } from './aggregate/scenarios';

const customers = mysqlTable('agg_customers', {
	id: int('id').primaryKey(),
	name: varchar('name', { length: 64 }).notNull(),
});

const orders = mysqlTable('agg_orders', {
	id: int('id').primaryKey(),
	customerId: int('customer_id').notNull(),
	country: varchar('country', { length: 8 }).notNull(),
	status: varchar('status', {
		enum: ['paid', 'pending'],
		length: 16,
	}).notNull(),
	total: decimal('total', { precision: 10, scale: 2 }).notNull(),
	quantity: int('quantity').notNull(),
	weight: double('weight'),
	views: bigint('views', { mode: 'bigint' }).notNull(),
	createdAt: datetime('created_at', { fsp: 3, mode: 'date' }).notNull(),
	note: text('note'),
	paid: boolean('paid').notNull(),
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

const MYSQL_URL = process.env.MYSQL_URL;

describe.skipIf(!MYSQL_URL)('wide DECIMAL aggregates (mysql2)', () => {
	test('compares 65-digit sums to fractional bounds without rounding', async () => {
		const figures = mysqlTable('agg_wide_figures', {
			bucket: int('bucket'),
			amount: decimal('amount', { precision: 65, scale: 0 }),
		});
		const client = await mysql.createConnection(MYSQL_URL as string);
		try {
			await client.query(
				'CREATE TEMPORARY TABLE agg_wide_figures (bucket INT, amount DECIMAL(65, 0))',
			);
			const positive = '9'.repeat(65);
			const negative = `-${positive}`;
			await client.query(
				'INSERT INTO agg_wide_figures VALUES (1, ?), (2, ?), (3, NULL)',
				[positive, negative],
			);
			const db = better(
				drizzle({
					client,
					mode: 'default',
					relations: defineRelations({ figures }),
				}),
			);
			expect(
				await db.figures.groupBy({
					by: 'bucket',
					having: {
						amount: {
							sum: { in: [`${positive}.1`, `${negative}.1`] },
						},
					},
				}),
			).toEqual([]);
			const query = db.figures
				.groupBy({
					by: 'bucket',
					having: { amount: { sum: { lt: param('ceiling') } } },
					orderBy: { bucket: 'asc' },
				})
				.prepare();
			expect(await query.execute({ ceiling: `${positive}.1` })).toEqual([
				{ bucket: 1 },
				{ bucket: 2 },
			]);
			expect(await query.execute({ ceiling: `${negative}.1` })).toEqual(
				[],
			);
		} finally {
			await client.end();
		}
	});
});

runAggregateScenarios(
	'mysql2',
	async () => {
		const client = mysql.createPool(MYSQL_URL as string);
		const db = better(drizzle({ client, mode: 'default', relations }));
		return {
			close: () => client.end(),
			db: db as never,
			reset: async () => {
				await db.$executeRaw(
					sql`drop table if exists agg_orders, agg_customers`,
				);
				await db.$executeRaw(
					sql`create table agg_customers (id int primary key, name varchar(64) not null)`,
				);
				await db.$executeRaw(sql`create table agg_orders (
					id int primary key,
					customer_id int not null,
					country varchar(8) not null,
					status varchar(16) not null,
					total decimal(10, 2) not null,
					quantity int not null,
					weight double,
					views bigint not null,
					created_at datetime(3) not null,
					note text,
					paid boolean not null
				)`);
			},
		};
	},
	Boolean(MYSQL_URL),
);
import { describe, expect, test } from 'bun:test';
