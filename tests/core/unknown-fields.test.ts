import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { BetterDrizzleErrorCode } from '../../src';
import { createTestContext, type TestContext } from './setup';

let ctx: TestContext;

beforeEach(() => {
	ctx = createTestContext();
});

afterEach(() => {
	ctx.close();
});

const newUser = (id: number) => ({
	active: true,
	age: 40,
	email: `user${id}@example.com`,
	id,
	name: `User ${id}`,
});

const unknownField = (
	operation: string,
	field: string,
	details: Record<string, unknown> = { field },
) => ({
	code: BetterDrizzleErrorCode.InvalidArgs,
	details,
	message: `Unknown field "${field}" in ${operation} data for table "test_users".`,
	operation,
	table: 'test_users',
});

const countUsers = () =>
	(
		ctx.sqlite.query('SELECT count(*) AS count FROM test_users').get() as {
			count: number;
		}
	).count;

const userRow = (id: number) =>
	ctx.sqlite.query('SELECT * FROM test_users WHERE id = ?').get(id);

describe('unknown data fields', () => {
	test('create rejects a key that is not a column or relation', async () => {
		const before = countUsers();

		await expect(
			Promise.resolve(
				ctx.better.users.create({
					data: { ...newUser(900), notAColumn: 1 } as never,
				}),
			),
		).rejects.toMatchObject(unknownField('create', 'notAColumn'));
		expect(countUsers()).toBe(before);
	});

	test('create rejects a misspelled column instead of dropping it', async () => {
		const { name: _name, ...rest } = newUser(901);

		await expect(
			Promise.resolve(
				ctx.better.users.create({
					data: { ...rest, nmae: 'Typo' } as never,
				}),
			),
		).rejects.toMatchObject(unknownField('create', 'nmae'));
	});

	test('create skips an unknown key whose value is undefined', async () => {
		const created = await ctx.better.users.create({
			data: { ...newUser(902), notAColumn: undefined } as never,
		});

		expect(created).toEqual(newUser(902));
	});

	test('create still accepts relation writes', async () => {
		const post = ctx.seed.posts[0]!;
		const created = await ctx.better.users.create({
			data: { ...newUser(903), posts: { connect: { id: post.id } } },
			include: { posts: true },
		});

		expect(created?.posts.map((entry) => entry.id)).toEqual([post.id]);
	});

	test('update rejects an unknown key with INVALID_ARGS, not a SQL error', async () => {
		const user = ctx.seed.users[0]!;

		await expect(
			Promise.resolve(
				ctx.better.users.update({
					data: { notAColumn: 1 } as never,
					where: { id: user.id },
				}),
			),
		).rejects.toMatchObject(unknownField('update', 'notAColumn'));
	});

	test('update rejects an unknown key next to valid columns and writes nothing', async () => {
		const user = ctx.seed.users[0]!;
		const before = userRow(user.id);

		await expect(
			Promise.resolve(
				ctx.better.users.update({
					data: { name: 'Changed', notAColumn: 1 } as never,
					where: { id: user.id },
				}),
			),
		).rejects.toMatchObject(unknownField('update', 'notAColumn'));
		expect(userRow(user.id)).toEqual(before);
	});

	test('update rejects an unknown key next to a relation write', async () => {
		const user = ctx.seed.users[0]!;

		await expect(
			Promise.resolve(
				ctx.better.users.update({
					data: {
						notAColumn: 1,
						posts: { set: [] },
					} as never,
					where: { id: user.id },
				}),
			),
		).rejects.toMatchObject(unknownField('update', 'notAColumn'));
	});

	test('update skips an unknown key whose value is undefined', async () => {
		const user = ctx.seed.users[0]!;
		const updated = await ctx.better.users.update({
			data: { name: 'Renamed', notAColumn: undefined } as never,
			where: { id: user.id },
		});

		expect(updated?.name).toBe('Renamed');
	});

	test('updateMany rejects an unknown key and writes nothing', async () => {
		const before = ctx.sqlite.query('SELECT * FROM test_users').all();

		await expect(
			Promise.resolve(
				ctx.better.users.updateMany({
					data: { age: 99, notAColumn: 1 } as never,
				}),
			),
		).rejects.toMatchObject(unknownField('updateMany', 'notAColumn'));
		expect(ctx.sqlite.query('SELECT * FROM test_users').all()).toEqual(
			before,
		);
	});

	test('updateMany rejects a relation key', async () => {
		await expect(
			Promise.resolve(
				ctx.better.users.updateMany({
					data: { posts: { set: [] } } as never,
				}),
			),
		).rejects.toMatchObject(unknownField('updateMany', 'posts'));
	});

	test('createMany rejects an unknown key and names the row index', async () => {
		const before = countUsers();

		await expect(
			Promise.resolve(
				ctx.better.users.createMany({
					data: [
						newUser(910),
						{ ...newUser(911), notAColumn: 1 },
					] as never,
				}),
			),
		).rejects.toMatchObject(
			unknownField('createMany', 'notAColumn', {
				field: 'notAColumn',
				index: 1,
			}),
		);
		expect(countUsers()).toBe(before);
	});

	test('createMany reports the index in the full input when batching', async () => {
		const before = countUsers();
		const data = [newUser(920), newUser(921), newUser(922), newUser(923)];
		(data[3] as Record<string, unknown>).notAColumn = 1;

		await expect(
			Promise.resolve(
				ctx.better.users.createMany({
					batchSize: 2,
					data: data as never,
				}),
			),
		).rejects.toMatchObject(
			unknownField('createMany', 'notAColumn', {
				field: 'notAColumn',
				index: 3,
			}),
		);
		// Validation runs before the first batch, so no chunk is written.
		expect(countUsers()).toBe(before);
	});

	test('createMany rejects a relation key', async () => {
		await expect(
			Promise.resolve(
				ctx.better.users.createMany({
					data: [
						{ ...newUser(930), posts: { connect: { id: 1 } } },
					] as never,
				}),
			),
		).rejects.toMatchObject(
			unknownField('createMany', 'posts', {
				field: 'posts',
				index: 0,
			}),
		);
	});

	test('createMany still inserts rows with undefined unknown keys', async () => {
		const result = await ctx.better.users.createMany({
			batchSize: 1,
			data: [
				{ ...newUser(940), notAColumn: undefined },
				newUser(941),
			] as never,
		});

		expect(result.count).toBe(2);
	});

	test('upsert rejects an unknown key in create', async () => {
		const before = countUsers();

		await expect(
			Promise.resolve(
				ctx.better.users.upsert({
					create: { ...newUser(950), notAColumn: 1 } as never,
					update: { name: 'Updated' },
					where: { id: 950 },
				}),
			),
		).rejects.toMatchObject(unknownField('upsert', 'notAColumn'));
		expect(countUsers()).toBe(before);
	});

	test('upsert rejects an unknown key in update', async () => {
		const user = ctx.seed.users[0]!;
		const before = userRow(user.id);

		await expect(
			Promise.resolve(
				ctx.better.users.upsert({
					create: newUser(user.id),
					update: { notAColumn: 1 } as never,
					where: { id: user.id },
				}),
			),
		).rejects.toMatchObject(unknownField('upsert', 'notAColumn'));
		expect(userRow(user.id)).toEqual(before);
	});

	test('upsertMany rejects an unknown key in a data row', async () => {
		const before = countUsers();

		await expect(
			Promise.resolve(
				ctx.better.users.upsertMany({
					data: [
						newUser(960),
						{ ...newUser(961), notAColumn: 1 },
					] as never,
					target: 'id',
					update: ['name'],
				}),
			),
		).rejects.toMatchObject(
			unknownField('upsertMany', 'notAColumn', {
				field: 'notAColumn',
				index: 1,
			}),
		);
		expect(countUsers()).toBe(before);
	});
});
