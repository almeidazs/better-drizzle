import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import { defineRelations } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import { better } from '../../src';
import { softDelete } from '../../src/plugins/soft-delete';

const records = sqliteTable('soft_delete_records', {
	deletedAt: integer('deleted_at', { mode: 'timestamp' }),
	deletedById: text('deleted_by_id'),
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const basicRecords = sqliteTable('soft_delete_basic_records', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const textRecords = sqliteTable('soft_delete_text_records', {
	deletedAt: text('deleted_at'),
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const schema = { basicRecords, records, textRecords };

const createContext = () => {
	const sqlite = new Database(':memory:');

	sqlite.exec(`
		CREATE TABLE soft_delete_records (
			id INTEGER PRIMARY KEY NOT NULL,
			name TEXT NOT NULL,
			deleted_at INTEGER,
			deleted_by_id TEXT
		);
		CREATE TABLE soft_delete_basic_records (
			id INTEGER PRIMARY KEY NOT NULL,
			name TEXT NOT NULL
		);
		CREATE TABLE soft_delete_text_records (
			id INTEGER PRIMARY KEY NOT NULL,
			name TEXT NOT NULL,
			deleted_at TEXT
		);
		INSERT INTO soft_delete_records (id, name, deleted_at, deleted_by_id)
		VALUES
			(1, 'Alice', NULL, NULL),
			(2, 'Bob', 1710000000, 'seed-user');
		INSERT INTO soft_delete_text_records (id, name, deleted_at)
		VALUES (1, 'Text timestamp', NULL);
	`);

	return {
		db: drizzle({
			client: sqlite,
			relations: defineRelations(schema),
		}),
		close() {
			sqlite.close();
		},
	};
};

describe('better-drizzle/soft-delete', () => {
	test('filters deleted rows by default and supports visibility overrides', async () => {
		const ctx = createContext();
		const client = better(ctx.db, {
			plugins: [softDelete()],
		});

		const visible = await client.records.findMany({
			orderBy: { id: 'asc' },
		});
		const allRows = await client.records.findMany({
			deleted: 'with',
			orderBy: { id: 'asc' },
		});
		const onlyDeleted = await client.records.findMany({
			deleted: 'only',
			orderBy: { id: 'asc' },
		});

		expect(visible).toHaveLength(1);
		expect(allRows).toHaveLength(2);
		expect(onlyDeleted).toHaveLength(1);
		expect(onlyDeleted[0]?.id).toBe(2);
		ctx.close();
	});

	test('applies visibility rules to count and exists', async () => {
		const ctx = createContext();
		const client = better(ctx.db, {
			plugins: [softDelete()],
		});

		const visibleCount = await client.records.count();
		const totalCount = await client.records.count({ deleted: 'with' });
		const deletedExists = await client.records.exists({
			deleted: 'only',
			where: { id: 2 },
		});

		expect(visibleCount).toBe(1);
		expect(totalCount).toBe(2);
		expect(deletedExists).toBe(true);
		ctx.close();
	});

	test('applies visibility rules to aggregate, groupBy, and count({ select })', async () => {
		const ctx = createContext();
		const client = better(ctx.db, {
			plugins: [softDelete()],
		});

		expect(await client.records.aggregate({ count: true })).toEqual({
			count: 1,
		});
		expect(
			await client.records.aggregate({ count: true, deleted: 'with' }),
		).toEqual({ count: 2 });
		expect(
			await client.records.aggregate({
				deleted: 'only',
				max: { name: true },
				orderBy: { id: 'asc' },
				take: 5,
			}),
		).toEqual({ max: { name: 'Bob' } });
		expect(
			await client.records.groupBy({
				by: ['name'],
				count: true,
				orderBy: { name: 'asc' },
			}),
		).toEqual([{ count: 1, name: 'Alice' }]);
		expect(
			await client.records.groupBy({
				by: ['name'],
				deleted: 'with',
				orderBy: { name: 'asc' },
			}),
		).toEqual([{ name: 'Alice' }, { name: 'Bob' }]);
		expect(
			await client.records.count({
				select: { all: true, deletedAt: true },
			}),
		).toEqual({ all: 1, deletedAt: 0 });
		ctx.close();
	});

	test('soft deletes by default and records deletedBy when available', async () => {
		const ctx = createContext();
		const client = better(ctx.db, {
			plugins: [softDelete()],
		});

		const deleted = await client.records.delete({
			deletedBy: 'admin-user',
			where: { id: 1 },
		});
		const afterDelete = await client.records.findMany({
			deleted: 'only',
			orderBy: { id: 'asc' },
		});

		expect(deleted?.deletedAt).toBeInstanceOf(Date);
		expect(deleted?.deletedById).toBe('admin-user');
		expect(afterDelete).toHaveLength(2);
		expect(afterDelete.map((row) => row.id)).toEqual([1, 2]);
		ctx.close();
	});

	test('serializes soft deletes for text timestamp columns', async () => {
		const ctx = createContext();
		const client = better(ctx.db, {
			plugins: [softDelete()],
		});

		const deleted = await client.textRecords.delete({
			where: { id: 1 },
		});

		expect(deleted?.deletedAt).toMatch(
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
		);
		ctx.close();
	});

	test('supports hard delete mode', async () => {
		const ctx = createContext();
		const client = better(ctx.db, {
			plugins: [softDelete()],
		});

		await client.records.delete({
			mode: 'hard',
			where: { id: 1 },
		});

		const allRows = await client.records.findMany({
			deleted: 'with',
			orderBy: { id: 'asc' },
		});

		expect(allRows).toHaveLength(1);
		expect(allRows[0]?.id).toBe(2);
		ctx.close();
	});

	test('restore and restoreById clear soft delete fields', async () => {
		const ctx = createContext();
		const client = better(ctx.db, {
			plugins: [softDelete()],
		});

		const restored = await client.records.restore({
			where: { id: 2 },
		});

		expect(restored?.deletedAt ?? null).toBeNull();
		expect(restored?.deletedById ?? null).toBeNull();

		await client.records.delete({
			deletedBy: 'admin-user',
			where: { id: 1 },
		});
		const restoredById = await client.records.restoreById(1);

		expect(restoredById?.deletedAt ?? null).toBeNull();
		expect(restoredById?.deletedById ?? null).toBeNull();
		ctx.close();
	});

	test('skips models without the configured soft delete column', async () => {
		const ctx = createContext();
		const client = better(ctx.db, {
			plugins: [softDelete()],
		});

		const created = await client.basicRecords.create({
			data: { id: 1, name: 'Plain' },
		});

		expect(created?.name).toBe('Plain');
		ctx.close();
	});

	test('supports custom columns and default visibility mode', async () => {
		const customRecords = sqliteTable('soft_delete_custom_records', {
			deleted_by: text('deleted_by'),
			deleted_on: integer('deleted_on', { mode: 'timestamp' }),
			id: integer('id').primaryKey(),
			name: text('name').notNull(),
		});
		const customSchema = { customRecords };
		const sqlite = new Database(':memory:');

		sqlite.exec(`
			CREATE TABLE soft_delete_custom_records (
				id INTEGER PRIMARY KEY NOT NULL,
				name TEXT NOT NULL,
				deleted_on INTEGER,
				deleted_by TEXT
			);
			INSERT INTO soft_delete_custom_records (id, name, deleted_on, deleted_by)
			VALUES
				(1, 'Visible', NULL, NULL),
				(2, 'Archived', 1710000000, 'seed-user');
		`);

		const db = drizzle({
			client: sqlite,
			relations: defineRelations(customSchema),
		});
		const client = better(db, {
			plugins: [
				softDelete({
					column: 'deleted_on',
					deletedByColumn: 'deleted_by',
					defaults: {
						mode: 'hard',
						visibility: 'with',
					},
				}),
			],
		});

		const allRows = await client.customRecords.findMany({
			orderBy: { id: 'asc' },
		});

		expect(allRows).toHaveLength(2);

		await client.customRecords.delete({
			deletedBy: 'admin-user',
			where: { id: 1 },
		});

		const afterDelete = await client.customRecords.findMany({
			deleted: 'with',
			orderBy: { id: 'asc' },
		});

		expect(afterDelete).toHaveLength(1);
		expect(afterDelete[0]?.id).toBe(2);
		sqlite.close();
	});

	test('hides deleted rows from every read helper', async () => {
		const ctx = createContext();
		const client = better(ctx.db, { plugins: [softDelete()] });

		expect(
			await client.records.findUnique({ where: { id: 2 } }),
		).toBeNull();
		expect(await client.records.findOne({ where: { id: 2 } })).toBeNull();
		expect(
			await client.records.findUnique({
				deleted: 'with',
				where: { id: 2 },
			}),
		).toMatchObject({ id: 2 });
		expect(
			await client.records.findUnique({ where: { id: 1 } }),
		).toMatchObject({ id: 1 });
		expect(
			await Promise.resolve(
				client.records.findUnique({ where: { id: undefined } }),
			).catch((error) => error.code),
		).toBe('UNIQUE_WHERE_REQUIRED');

		const page = await client.records.paginate({ limit: 10 });
		expect(page.data.map((row) => row.id)).toEqual([1]);
		expect(page.pagination.total).toBe(1);
		const onlyDeleted = await client.records.paginate({
			deleted: 'only',
			limit: 10,
		});
		expect(onlyDeleted.pagination.total).toBe(1);
		expect(onlyDeleted.data[0]?.id).toBe(2);

		const cursor = await client.records.cursor({ limit: 10 });
		expect(cursor.data.map((row) => row.id)).toEqual([1]);
		ctx.close();
	});

	test('updates skip deleted rows unless asked', async () => {
		const ctx = createContext();
		const client = better(ctx.db, { plugins: [softDelete()] });

		expect(
			await client.records.update({
				data: { name: 'Ghost' },
				where: { id: 2 },
			}),
		).toBeNull();
		expect(
			await client.records.updateMany({
				data: { name: 'Renamed' },
				where: { id: { in: [1, 2] } },
			}),
		).toMatchObject({ count: 1 });
		expect(
			await client.records.updateMany({
				data: { name: 'Everyone' },
				deleted: 'with',
				where: { id: { in: [1, 2] } },
			}),
		).toMatchObject({ count: 2 });
		ctx.close();
	});

	test('delete soft deletes only one row when where matches several', async () => {
		const ctx = createContext();
		const client = better(ctx.db, { plugins: [softDelete()] });
		await client.records.create({ data: { id: 3, name: 'Alice' } });

		const deleted = await client.records.delete({
			where: { name: 'Alice' },
		});

		expect(deleted?.deletedAt).toBeInstanceOf(Date);
		expect(await client.records.count({ where: { name: 'Alice' } })).toBe(
			1,
		);
		ctx.close();
	});

	test('deleteMany forwards the scalar projection to its soft update', async () => {
		const ctx = createContext();
		const client = better(ctx.db, { plugins: [softDelete()] });
		const result = await client.records.deleteMany({
			select: { id: true, deletedAt: true },
			where: { id: { in: [1, 2] } },
		});
		expect(result.count).toBe(1);
		expect(result.data).toEqual([{ id: 1, deletedAt: expect.any(Date) }]);
		ctx.close();
	});

	test('deleteMany soft deletes live rows only', async () => {
		const ctx = createContext();
		const client = better(ctx.db, { plugins: [softDelete()] });
		const before = await client.records.findUnique({
			deleted: 'only',
			where: { id: 2 },
		});

		expect(
			await client.records.deleteMany({
				deletedBy: 'admin',
				where: { id: { in: [1, 2] } },
			}),
		).toMatchObject({ count: 1 });

		const rows = await client.records.findMany({
			deleted: 'with',
			orderBy: { id: 'asc' },
		});
		expect(rows).toHaveLength(2);
		expect(rows.every((row) => row.deletedAt !== null)).toBe(true);
		expect(rows[0]?.deletedById).toBe('admin');
		// the already deleted row keeps its original timestamp and author
		expect(rows[1]?.deletedAt).toEqual(before?.deletedAt ?? null);
		expect(rows[1]?.deletedById).toBe('seed-user');
		ctx.close();
	});

	test('hard deletes purge soft-deleted rows', async () => {
		const ctx = createContext();
		const client = better(ctx.db, { plugins: [softDelete()] });

		expect(
			await client.records.delete({ mode: 'hard', where: { id: 2 } }),
		).toMatchObject({ id: 2 });
		expect(
			await client.records.deleteMany({
				deleted: 'only',
				mode: 'hard',
				where: { id: { in: [1, 2] } },
			}),
		).toMatchObject({ count: 0 });
		expect(
			await client.records.deleteMany({
				mode: 'hard',
				where: { id: { in: [1, 2] } },
			}),
		).toMatchObject({ count: 1 });
		expect(await client.records.count({ deleted: 'with' })).toBe(0);
		ctx.close();
	});

	test('writes with an empty where stay no-ops', async () => {
		const ctx = createContext();
		const client = better(ctx.db, { plugins: [softDelete()] });

		expect(await client.records.deleteMany({})).toMatchObject({ count: 0 });
		expect(
			await client.records.deleteMany({ where: { id: undefined } }),
		).toMatchObject({ count: 0 });
		expect(
			await client.records.updateMany({ data: { name: 'All' } }),
		).toMatchObject({ count: 0 });
		expect(await client.records.delete({ where: {} })).toBeNull();
		expect(await client.records.count({ deleted: 'only' })).toBe(1);
		ctx.close();
	});
});
