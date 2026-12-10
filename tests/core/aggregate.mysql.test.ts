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

import { better } from '../../src';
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
