import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { defineRelations, sql } from 'drizzle-orm';
import { drizzle as nodePostgres } from 'drizzle-orm/node-postgres';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle as postgresJs } from 'drizzle-orm/postgres-js';
import { Pool } from 'pg';
import postgres from 'postgres';

import { better } from '../../src';

const notes = pgTable('better_drizzle_raw_drivers', {
	id: integer('id').primaryKey(),
	body: text('body').notNull(),
});
const relations = defineRelations({ notes });
const DATABASE_URL = process.env.DATABASE_URL;

const drivers = [
	{
		name: 'node-postgres',
		connect: () => {
			const pool = new Pool({ connectionString: DATABASE_URL });
			return {
				close: () => pool.end(),
				db: better(nodePostgres({ client: pool, relations }), {
					raw: { allowUnsafe: true },
				}),
			};
		},
	},
	{
		name: 'postgres-js',
		connect: () => {
			const client = postgres(DATABASE_URL!, { onnotice: () => {} });
			return {
				close: () => client.end(),
				db: better(postgresJs({ client, relations }), {
					raw: { allowUnsafe: true },
				}),
			};
		},
	},
] as const;

for (const driver of drivers)
	describe.skipIf(!DATABASE_URL)(`raw reads (${driver.name})`, () => {
		let connection: ReturnType<(typeof driver)['connect']>;
		const db = () => connection.db;

		beforeAll(async () => {
			connection = driver.connect();
			await db().$executeRaw(
				sql`drop table if exists better_drizzle_raw_drivers`,
			);
			await db().$executeRaw(
				sql`create table better_drizzle_raw_drivers (id integer primary key, body text not null)`,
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
