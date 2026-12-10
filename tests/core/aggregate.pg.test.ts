import { describe, expect, test } from 'bun:test';

import { defineRelations, sql } from 'drizzle-orm';
import { drizzle as nodePostgres } from 'drizzle-orm/node-postgres';
import {
	bigint,
	boolean,
	doublePrecision,
	integer,
	numeric,
	pgTable,
	text,
	timestamp,
	uuid,
} from 'drizzle-orm/pg-core';
import { drizzle as postgresJs } from 'drizzle-orm/postgres-js';
import { Pool } from 'pg';
import postgres from 'postgres';

import { better, param } from '../../src';
import { runAggregateScenarios } from './aggregate/scenarios';

const customers = pgTable('agg_customers', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const orders = pgTable('agg_orders', {
	id: integer('id').primaryKey(),
	customerId: integer('customer_id').notNull(),
	country: text('country').notNull(),
	status: text('status', { enum: ['paid', 'pending'] }).notNull(),
	total: numeric('total', { precision: 10, scale: 2 }).notNull(),
	quantity: integer('quantity').notNull(),
	weight: doublePrecision('weight'),
	views: bigint('views', { mode: 'bigint' }).notNull(),
	createdAt: timestamp('created_at', {
		mode: 'date',
		precision: 3,
	}).notNull(),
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

const DATABASE_URL = process.env.DATABASE_URL;

const reset = async (db: ReturnType<typeof better<typeof relations>>) => {
	await db.$executeRaw(sql`drop table if exists agg_orders, agg_customers`);
	await db.$executeRaw(
		sql`create table agg_customers (id integer primary key, name text not null)`,
	);
	await db.$executeRaw(sql`create table agg_orders (
		id integer primary key,
		customer_id integer not null,
		country text not null,
		status text not null,
		total numeric(10, 2) not null,
		quantity integer not null,
		weight double precision,
		views bigint not null,
		created_at timestamp(3) not null,
		note text,
		paid boolean not null
	)`);
};

runAggregateScenarios(
	'node-postgres',
	async () => {
		const pool = new Pool({ connectionString: DATABASE_URL });
		const db = better(nodePostgres({ client: pool, relations }));
		return {
			close: () => pool.end(),
			db: db as never,
			reset: () => reset(db),
		};
	},
	Boolean(DATABASE_URL),
);

describe.skipIf(!DATABASE_URL)('PostgreSQL aggregate types', () => {
	test('aggregates UUID extrema and binds aggregate lists', async () => {
		const events = pgTable('aggregate_uuid_events', {
			id: uuid('id'),
			bucket: text('bucket').notNull(),
			at: timestamp('at', { mode: 'date' }),
		});
		const pool = new Pool({ connectionString: DATABASE_URL, max: 1 });
		try {
			const db = better(
				nodePostgres({
					client: pool,
					relations: defineRelations({ events }),
				}),
			);
			const low = '00000000-0000-0000-0000-000000000002';
			const high = '00000000-0000-0000-0000-000000000010';
			const at = new Date('2025-01-01T00:00:00.000Z');
			await pool.query(`CREATE TEMP TABLE aggregate_uuid_events (id uuid, bucket text, at timestamp);
			INSERT INTO aggregate_uuid_events VALUES ('${high}', 'a', '2025-01-01'), ('${low}', 'a', NULL), (NULL, 'b', NULL)`);
			expect(
				await db.events.aggregate({
					min: { id: true },
					max: { id: true },
					take: 3,
				}),
			).toEqual({ min: { id: low }, max: { id: high } });
			const statement = db.events
				.groupBy({
					by: 'bucket',
					having: {
						at: { max: { in: param('dates') } },
						id: { min: low },
					},
					orderBy: { max: { id: 'asc' } },
				})
				.prepare();
			expect(await statement.execute({ dates: [at] })).toEqual([
				{ bucket: 'a' },
			]);
			expect(await statement.execute({ dates: [] })).toEqual([]);
		} finally {
			await pool.end();
		}
	});
});

runAggregateScenarios(
	'postgres-js',
	async () => {
		const client = postgres(DATABASE_URL as string, { onnotice: () => {} });
		const db = better(postgresJs({ client, relations }));
		return {
			close: () => client.end(),
			db: db as never,
			reset: () => reset(db),
		};
	},
	Boolean(DATABASE_URL),
);
