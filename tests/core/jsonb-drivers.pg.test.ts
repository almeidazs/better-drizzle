import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test';

import { PGlite } from '@electric-sql/pglite';
import { defineRelations, sql } from 'drizzle-orm';
import { drizzle as nodePostgres } from 'drizzle-orm/node-postgres';
import { integer, jsonb, pgTable } from 'drizzle-orm/pg-core';
import { drizzle as pglite } from 'drizzle-orm/pglite';
import { drizzle as postgresJs } from 'drizzle-orm/postgres-js';
import { Pool } from 'pg';
import postgres from 'postgres';

import { better, param } from '../../src';

type Metadata = Record<string, unknown> | null;

const events = pgTable('better_drizzle_jsonb_drivers', {
	id: integer('id').primaryKey(),
	metadata: jsonb('metadata').$type<Metadata>(),
});
const relations = defineRelations({ events });
const DATABASE_URL = process.env.DATABASE_URL;

const seed = {
	flag: true,
	profile: { age: 41, name: 'Ada', tags: ['math'] },
};

const drivers = [
	{
		name: 'node-postgres',
		skip: !DATABASE_URL,
		connect: () => {
			const pool = new Pool({ connectionString: DATABASE_URL });
			return {
				close: () => pool.end(),
				db: better(nodePostgres({ client: pool, relations })),
			};
		},
	},
	{
		name: 'postgres-js',
		skip: !DATABASE_URL,
		connect: () => {
			const client = postgres(DATABASE_URL!, { onnotice: () => {} });
			return {
				close: () => client.end(),
				db: better(postgresJs({ client, relations })),
			};
		},
	},
	{
		name: 'pglite',
		skip: false,
		connect: () => {
			const client = new PGlite();
			return {
				close: () => client.close(),
				db: better(pglite({ client, relations })),
			};
		},
	},
] as const;

for (const driver of drivers)
	describe.skipIf(driver.skip)(`JSONB parameters (${driver.name})`, () => {
		let connection: ReturnType<(typeof driver)['connect']>;
		const db = () => connection.db;
		const stored = async (id: number) =>
			(await db().events.findUnique({ where: { id } }))?.metadata;

		beforeAll(async () => {
			connection = driver.connect();
			await db().$executeRaw(
				sql`create table if not exists better_drizzle_jsonb_drivers (id integer primary key, metadata jsonb)`,
			);
		});

		beforeEach(async () => {
			await db().$executeRaw(
				sql`delete from better_drizzle_jsonb_drivers`,
			);
			await db().events.createMany({
				data: [
					{ id: 1, metadata: seed },
					{
						id: 2,
						metadata: {
							flag: false,
							profile: { age: 19, name: 'Bob' },
						},
					},
				],
			});
		});

		afterAll(async () => {
			await db()?.$executeRaw(
				sql`drop table if exists better_drizzle_jsonb_drivers`,
			);
			await connection?.close();
		});

		test('path mutations store every JSON value type as JSON, not as encoded strings', async () => {
			await db().events.update({
				where: { id: 1 },
				data: {
					metadata: {
						'profile.active': false,
						'profile.age': 42,
						'profile.nickname': null,
						'profile.status': { label: 'verified', level: 2 },
						'profile.tags': ['math', 'engines'],
						'profile.name': 'Ada Lovelace',
					},
				},
			});

			expect(await stored(1)).toEqual({
				flag: true,
				profile: {
					active: false,
					age: 42,
					name: 'Ada Lovelace',
					nickname: null,
					status: { label: 'verified', level: 2 },
					tags: ['math', 'engines'],
				},
			});
		});

		test('path mutations through updateMany, updateEach, upsert, and upsertMany', async () => {
			await db().events.updateMany({
				where: { id: 2 },
				data: { metadata: { 'profile.name': 'Robert' } },
			});
			await db().events.updateEach({
				by: events.id,
				data: [{ age: 50, id: 1 }],
				update: {
					metadata: (row) => ({ 'profile.age': row.age as number }),
				},
			});
			await db().events.upsert({
				where: { id: 1 },
				create: { id: 1, metadata: seed },
				update: { metadata: { 'profile.tags': ['upserted'] } },
			});
			await db().events.upsertMany({
				data: [{ id: 2, metadata: seed }],
				target: 'id',
				update: { metadata: { 'profile.city': 'Recife' } },
			});

			expect(await stored(1)).toEqual({
				flag: true,
				profile: { age: 50, name: 'Ada', tags: ['upserted'] },
			});
			expect(await stored(2)).toEqual({
				flag: false,
				profile: { age: 19, city: 'Recife', name: 'Robert' },
			});
		});

		test('prepared path filters bind string, number, and list params', async () => {
			const byName = db()
				.events.findMany({
					where: {
						metadata: { json: { 'profile.name': param('name') } },
					},
				})
				.prepare();
			const byAge = db()
				.events.findMany({
					where: {
						metadata: { json: { 'profile.age': param('age') } },
					},
				})
				.prepare();
			const byNames = db()
				.events.findMany({
					orderBy: { id: 'asc' },
					where: {
						metadata: {
							json: { 'profile.name': { in: param('names') } },
						},
					},
				})
				.prepare();

			expect(
				(await byName.execute({ name: 'Ada' })).map((row) => row.id),
			).toEqual([1]);
			expect(
				(await byAge.execute({ age: 19 })).map((row) => row.id),
			).toEqual([2]);
			expect(
				(await byNames.execute({ names: ['Ada', 'Bob'] })).map(
					(row) => row.id,
				),
			).toEqual([1, 2]);
		});

		test('whole-document writes and literal path filters round-trip', async () => {
			await db().events.update({
				where: { id: 2 },
				data: {
					metadata: { list: [1, 'two', null], nested: { ok: true } },
				},
			});

			expect(await stored(2)).toEqual({
				list: [1, 'two', null],
				nested: { ok: true },
			});
			expect(
				(
					await db().events.findMany({
						where: {
							metadata: {
								'profile.name': 'Ada',
								'profile.age': 41,
							},
						},
					})
				).map((row) => row.id),
			).toEqual([1]);
		});
	});
