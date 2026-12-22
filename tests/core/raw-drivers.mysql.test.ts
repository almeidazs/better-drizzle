import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { defineRelations, sql } from 'drizzle-orm';
import { int, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';

import { better } from '../../src';

const notes = mysqlTable('better_drizzle_raw_drivers', {
	id: int('id').primaryKey(),
	body: varchar('body', { length: 255 }).notNull(),
});
const relations = defineRelations({ notes });
const MYSQL_URL = process.env.MYSQL_URL;

const clients = [
	{
		name: 'connection',
		connect: async () => {
			const client = await mysql.createConnection(MYSQL_URL!);
			return {
				close: () => client.end(),
				db: better(drizzle({ client, mode: 'default', relations }), {
					raw: { allowUnsafe: true },
				}),
			};
		},
	},
	{
		name: 'pool',
		connect: async () => {
			const client = mysql.createPool(MYSQL_URL!);
			return {
				close: () => client.end(),
				db: better(drizzle({ client, mode: 'default', relations }), {
					raw: { allowUnsafe: true },
				}),
			};
		},
	},
] as const;

for (const kind of clients)
	describe.skipIf(!MYSQL_URL)(`raw reads (mysql2 ${kind.name})`, () => {
		let connection: Awaited<ReturnType<(typeof kind)['connect']>>;
		const db = () => connection.db;

		beforeAll(async () => {
			connection = await kind.connect();
			await db().$executeRaw(
				sql`drop table if exists better_drizzle_raw_drivers`,
			);
			await db().$executeRaw(
				sql`create table better_drizzle_raw_drivers (id int primary key, body varchar(255) not null)`,
			);
			await db().notes.createMany({
				data: [
					{ body: 'first', id: 1 },
					{ body: 'second', id: 2 },
				],
			});
		});

		afterAll(async () => {
			await db()?.$executeRaw(
				sql`drop table if exists better_drizzle_raw_drivers`,
			);
			await connection?.close();
		});

		test('$raw returns the rows', async () => {
			const rows = await db().$raw<{ body: string; id: number }>`
				select id, body from better_drizzle_raw_drivers order by id
			`;

			expect(Array.isArray(rows)).toBe(true);
			expect(rows.map((row) => row.body)).toEqual(['first', 'second']);
		});

		test('$raw maps each row', async () => {
			const bodies = await db().$raw(
				sql`select body from better_drizzle_raw_drivers order by id`,
				{ map: (row: { body: string }) => row.body.toUpperCase() },
			);

			expect(bodies).toEqual(['FIRST', 'SECOND']);
		});

		test('$raw returns an empty array when nothing matches', async () => {
			expect(
				await db()
					.$raw`select id from better_drizzle_raw_drivers where id = ${99}`,
			).toEqual([]);
		});

		test('$rawUnsafe returns the rows', async () => {
			const rows = await db().$rawUnsafe<{ id: number }>(
				'select id from better_drizzle_raw_drivers where id = ?',
				[2],
			);

			expect(rows.map((row) => row.id)).toEqual([2]);
		});

		test('$executeRaw returns the affected row count', async () => {
			const updated = await db().$executeRaw`
				update better_drizzle_raw_drivers set body = 'changed' where id in (${1}, ${2})
			`;
			const missed = await db().$executeRaw`
				delete from better_drizzle_raw_drivers where id = ${99}
			`;

			expect(updated).toEqual({ rowsAffected: 2 });
			expect(missed).toEqual({ rowsAffected: 0 });
		});
	});
