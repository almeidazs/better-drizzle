// Type-level assertions; checked by `bunx tsc --noEmit`, never executed.
import type { Database } from 'bun:sqlite';

import { better, param } from 'better-drizzle';
import { defineRelations } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import {
	integer,
	numeric,
	real,
	sqliteTable,
	text,
} from 'drizzle-orm/sqlite-core';

const orders = sqliteTable('orders', {
	id: integer('id').primaryKey(),
	country: text('country').notNull(),
	total: numeric('total').notNull(),
	quantity: integer('quantity').notNull(),
	weight: real('weight'),
	views: numeric('views', { mode: 'bigint' }).notNull(),
	createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
	paid: integer('paid', { mode: 'boolean' }).notNull(),
});

declare const client: Database;
const db = better(drizzle({ client, relations: defineRelations({ orders }) }));

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;
const assert = <T extends true>(_value?: T) => undefined;

const stats = await db.orders.aggregate({
	avg: { quantity: true, total: true, views: true },
	count: true,
	max: { createdAt: true, country: true },
	min: { quantity: true },
	sum: { quantity: true, total: true, views: true },
});
assert<Equal<typeof stats.count, number>>();
assert<Equal<typeof stats.sum.quantity, number | null>>();
assert<Equal<typeof stats.sum.total, string | null>>();
assert<Equal<typeof stats.sum.views, bigint | null>>();
assert<Equal<typeof stats.avg.quantity, number | null>>();
assert<Equal<typeof stats.avg.total, string | null>>();
assert<Equal<typeof stats.avg.views, string | null>>();
assert<Equal<typeof stats.max.createdAt, Date | null>>();
assert<Equal<typeof stats.max.country, string | null>>();
assert<Equal<typeof stats.min.quantity, number | null>>();

const counts = await db.orders.aggregate({
	count: { all: true, country: 'distinct', weight: true },
});
assert<
	Equal<typeof counts.count, { all: number; country: number; weight: number }>
>();

// @ts-expect-error sum applies to numeric fields only.
void db.orders.aggregate({ sum: { country: true } });
// @ts-expect-error min applies to numeric, date, and text fields only.
void db.orders.aggregate({ min: { paid: true } });

const groups = await db.orders.groupBy({
	by: ['country'],
	count: true,
	having: { quantity: { sum: { gt: 10 } } },
	orderBy: { sum: { quantity: 'desc' } },
	sum: { quantity: true },
	take: param('take'),
});
assert<Equal<(typeof groups)[number]['country'], string>>();
assert<Equal<(typeof groups)[number]['count'], number>>();
assert<Equal<(typeof groups)[number]['sum']['quantity'], number | null>>();

const single = await db.orders.groupBy({ by: 'country' });
assert<Equal<(typeof single)[number]['country'], string>>();

// @ts-expect-error by takes table fields.
void db.orders.groupBy({ by: ['missing'] });

const perField = await db.orders.count({ select: { all: true, weight: true } });
assert<Equal<typeof perField, { all: number; weight: number }>>();
const total = await db.orders.count({ where: { paid: true } });
assert<Equal<typeof total, number>>();
