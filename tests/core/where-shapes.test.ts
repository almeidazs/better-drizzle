import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { defineRelations, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import { better, BetterDrizzleErrorCode, param } from '../../src';
import { createTestContext, type TestContext } from './setup';

let ctx: TestContext;

beforeEach(() => {
	ctx = createTestContext();
});

afterEach(() => {
	ctx.close();
});

const ids = (rows: { id: number }[]) => rows.map((row) => row.id).sort();

const bob = () => ctx.seed.users.find((user) => user.name === 'Bob')!;

const postsBy = (userId: number) =>
	ctx.seed.posts
		.filter((post) => post.userId === userId)
		.map((post) => post.id)
		.sort();

const invalidArgs = (message: string, details: Record<string, unknown>) => ({
	code: BetterDrizzleErrorCode.InvalidArgs,
	details,
	message,
	operation: 'where',
});

describe('AND and OR given one object', () => {
	test('AND with one object filters like AND with one element', async () => {
		const rows = await ctx.better.users.findMany({
			where: { AND: { name: 'Bob' } },
		});

		expect(ids(rows)).toEqual([bob().id]);
	});

	test('AND with one object combines with sibling filters', async () => {
		const rows = await ctx.better.users.findMany({
			where: { AND: { name: 'Bob' }, id: { not: bob().id } },
		});

		expect(rows).toEqual([]);
	});

	test('OR with one object filters like OR with one element', async () => {
		const rows = await ctx.better.users.findMany({
			where: { OR: { name: 'Bob' } } as never,
		});

		expect(ids(rows)).toEqual([bob().id]);
	});

	test('count narrows with AND given one object', async () => {
		expect(
			await ctx.better.users.count({ where: { AND: { name: 'Bob' } } }),
		).toBe(1);
	});
});

describe('OR branches', () => {
	test('OR: [] matches no rows', async () => {
		expect(await ctx.better.users.findMany({ where: { OR: [] } })).toEqual(
			[],
		);
		expect(await ctx.better.users.count({ where: { OR: [] } })).toBe(0);
	});

	test('deleteMany with OR: [] deletes nothing', async () => {
		const result = await ctx.better.users.deleteMany({ where: { OR: [] } });

		expect(result.count).toBe(0);
		expect(await ctx.better.users.count()).toBe(ctx.seed.users.length);
	});

	test('an OR branch without conditions matches every row', async () => {
		const rows = await ctx.better.users.findMany({
			where: { OR: [{}, { name: 'Bob' }] },
		});

		expect(rows).toHaveLength(ctx.seed.users.length);
	});

	test('undefined OR entries are skipped', async () => {
		const rows = await ctx.better.users.findMany({
			where: { OR: [undefined, { name: 'Bob' }] } as never,
		});

		expect(ids(rows)).toEqual([bob().id]);
	});

	test('NOT inside OR still applies', async () => {
		const rows = await ctx.better.users.findMany({
			where: { OR: [{ NOT: { name: 'Bob' } }] },
		});

		expect(rows).toHaveLength(ctx.seed.users.length - 1);
	});
});

describe('to-one relation shorthands', () => {
	test('a where object without is/isNot filters like is', async () => {
		const shorthand = await ctx.better.posts.findMany({
			where: { author: { name: 'Bob' } } as never,
		});
		const explicit = await ctx.better.posts.findMany({
			where: { author: { is: { name: 'Bob' } } },
		});

		expect(ids(shorthand)).toEqual(postsBy(bob().id));
		expect(ids(shorthand)).toEqual(ids(explicit));
	});

	test('count narrows with the to-one shorthand', async () => {
		expect(
			await ctx.better.posts.count({
				where: { author: { name: 'Bob' } } as never,
			}),
		).toBe(postsBy(bob().id).length);
	});

	test('the shorthand works inside a nested relation filter', async () => {
		const rows = await ctx.better.users.findMany({
			where: {
				posts: { some: { author: { name: 'Bob' } } as never },
			},
		});

		expect(ids(rows)).toEqual([bob().id]);
	});

	test('relation: null means no related row', async () => {
		expect(
			await ctx.better.posts.findMany({
				where: { author: null } as never,
			}),
		).toEqual([]);
	});

	test('relation: null matches a row without the related record', async () => {
		ctx.sqlite.exec('PRAGMA foreign_keys = OFF');
		ctx.sqlite.exec('UPDATE test_posts SET user_id = 999 WHERE id = 1');

		const rows = await ctx.better.posts.findMany({
			where: { author: null } as never,
		});

		expect(ids(rows)).toEqual([1]);
	});

	test('is and isNot keep working', async () => {
		const isNot = await ctx.better.posts.findMany({
			where: { author: { isNot: { name: 'Bob' } } },
		});

		expect(isNot).toHaveLength(
			ctx.seed.posts.length - postsBy(bob().id).length,
		);
	});
});

describe('unknown where keys', () => {
	test('a key that is not a column or relation throws INVALID_ARGS', async () => {
		await expect(
			Promise.resolve(
				ctx.better.users.findMany({ where: { nmae: 'Bob' } as never }),
			),
		).rejects.toMatchObject({
			...invalidArgs(
				'Unknown field "nmae" in where for table "test_users".',
				{ field: 'nmae' },
			),
			table: 'test_users',
		});
	});

	test('count and deleteMany reject an unknown key', async () => {
		await expect(
			Promise.resolve(
				ctx.better.users.count({ where: { nmae: 'Bob' } as never }),
			),
		).rejects.toMatchObject({ code: BetterDrizzleErrorCode.InvalidArgs });
		await expect(
			Promise.resolve(
				ctx.better.users.deleteMany({
					where: { nmae: 'Bob' } as never,
				}),
			),
		).rejects.toMatchObject({ code: BetterDrizzleErrorCode.InvalidArgs });
		expect(await ctx.better.users.count()).toBe(ctx.seed.users.length);
	});

	test('an unknown key inside AND, OR, NOT, and relation filters throws', async () => {
		for (const where of [
			{ AND: [{ nmae: 'Bob' }] },
			{ OR: [{ nmae: 'Bob' }] },
			{ NOT: { nmae: 'Bob' } },
			{ OR: [{}, { nmae: 'Bob' }] },
			{ posts: { some: { titel: 'x' } } },
		])
			await expect(
				Promise.resolve(
					ctx.better.users.findMany({ where: where as never }),
				),
			).rejects.toMatchObject({
				code: BetterDrizzleErrorCode.InvalidArgs,
			});
	});

	test('an unknown key whose value is undefined is skipped', async () => {
		const rows = await ctx.better.users.findMany({
			where: { name: 'Bob', nmae: undefined } as never,
		});

		expect(ids(rows)).toEqual([bob().id]);
	});

	test('a raw sql where still works', async () => {
		const rows = await ctx.better.users.findMany({
			where: sql`${ctx.schema.users.name} = 'Bob'`,
		});

		expect(ids(rows)).toEqual([bob().id]);
	});
});

describe('unknown filter operators', () => {
	test('an unknown operator on a scalar column throws', async () => {
		await expect(
			Promise.resolve(
				ctx.better.users.findMany({
					where: { name: { search: 'x' } } as never,
				}),
			),
		).rejects.toMatchObject(
			invalidArgs('Unknown filter operator "search" for field "name".', {
				field: 'name',
				operator: 'search',
			}),
		);
	});

	test('an unknown operator next to a known one throws', async () => {
		await expect(
			Promise.resolve(
				ctx.better.users.findMany({
					where: { age: { gt: 1, gte_: 2 } } as never,
				}),
			),
		).rejects.toMatchObject(
			invalidArgs('Unknown filter operator "gte_" for field "age".', {
				field: 'age',
				operator: 'gte_',
			}),
		);
	});

	test('an unknown operator inside not throws', async () => {
		await expect(
			Promise.resolve(
				ctx.better.users.findMany({
					where: { name: { not: { search: 'x' } } } as never,
				}),
			),
		).rejects.toMatchObject({ code: BetterDrizzleErrorCode.InvalidArgs });
	});

	test('the error names the where key, not the database column', async () => {
		await expect(
			Promise.resolve(
				ctx.better.posts.findMany({
					where: { userId: { search: 1 } } as never,
				}),
			),
		).rejects.toMatchObject({ details: { field: 'userId' } });
	});

	test('an unknown relation filter operator throws', async () => {
		await expect(
			Promise.resolve(
				ctx.better.users.findMany({
					where: { posts: { any: { title: 'x' } } } as never,
				}),
			),
		).rejects.toMatchObject(
			invalidArgs('Unknown filter operator "any" for field "posts".', {
				field: 'posts',
				operator: 'any',
			}),
		);
		await expect(
			Promise.resolve(
				ctx.better.posts.findMany({
					where: {
						author: { is: { name: 'Bob' }, name: 'Bob' },
					} as never,
				}),
			),
		).rejects.toMatchObject({
			details: { field: 'author', operator: 'name' },
		});
	});

	test('a to-many relation filter must be an object', async () => {
		await expect(
			Promise.resolve(
				ctx.better.users.findMany({ where: { posts: null } as never }),
			),
		).rejects.toMatchObject({
			code: BetterDrizzleErrorCode.InvalidArgs,
			details: { relation: 'posts' },
		});
	});

	test('undefined operators and known operators keep working', async () => {
		const rows = await ctx.better.users.findMany({
			where: {
				age: { gte: 0, search: undefined } as never,
				name: { in: ['Bob'], mode: 'insensitive' },
			},
		});

		expect(ids(rows)).toEqual([bob().id]);
	});

	test('a param placeholder is not an operator object', async () => {
		const prepared = ctx.better.users
			.findMany({ where: { AND: [{ name: param('name') }] } })
			.prepare('where-shapes.param');

		expect(ids(await prepared.execute({ name: 'Bob' }))).toEqual([
			bob().id,
		]);
	});
});

describe('filter operands', () => {
	test.each([
		['in', { in: 'Bob' }],
		['notIn', { notIn: 'Bob' }],
		['contains', { contains: 5 }],
		['startsWith', { startsWith: null }],
		['endsWith', { endsWith: ['b'] }],
		['mode', { mode: 'insensitve', equals: 'bob' }],
	])(
		'an invalid %s operand throws instead of filtering nothing',
		async (operator, filter) => {
			await expect(
				Promise.resolve(
					ctx.better.users.findMany({
						where: { name: filter } as never,
					}),
				),
			).rejects.toMatchObject(
				invalidArgs(
					`Invalid value for filter operator "${operator}" on field "name".`,
					{ field: 'name', operator },
				),
			);
		},
	);

	test('undefined operands are skipped instead of compared to NULL', async () => {
		const rows = await ctx.better.users.findMany({
			where: { name: { equals: undefined, not: undefined } },
		});

		expect(rows).toHaveLength(ctx.seed.users.length);
	});

	test('an empty filter object filters nothing', async () => {
		const rows = await ctx.better.users.findMany({
			where: { name: {} } as never,
		});

		expect(rows).toHaveLength(ctx.seed.users.length);
	});

	test('mode default and equals null keep working', async () => {
		expect(
			ids(
				await ctx.better.users.findMany({
					where: { name: { equals: 'Bob', mode: 'default' } },
				}),
			),
		).toEqual([bob().id]);
		expect(
			await ctx.better.users.findMany({
				where: { name: { equals: null } } as never,
			}),
		).toEqual([]);
	});
});

describe('relation filter values', () => {
	test('an empty to-one filter means a related row exists', async () => {
		const rows = await ctx.better.posts.findMany({
			where: { author: {} } as never,
		});

		expect(rows).toHaveLength(ctx.seed.posts.length);
	});

	test('a sql fragment is not a relation filter', async () => {
		for (const where of [{ author: sql`1 = 1` }, { posts: sql`1 = 1` }])
			await expect(
				Promise.resolve(
					ctx.better['author' in where ? 'posts' : 'users'].findMany({
						where: where as never,
					}),
				),
			).rejects.toMatchObject({
				code: BetterDrizzleErrorCode.InvalidArgs,
			});
	});

	test('null OR entries are skipped', async () => {
		const rows = await ctx.better.users.findMany({
			where: { OR: [null, { name: 'Bob' }] } as never,
		});

		expect(ids(rows)).toEqual([bob().id]);
	});
});

describe('object values by column type', () => {
	const events = sqliteTable('events', {
		id: integer('id').primaryKey(),
		at: integer('at', { mode: 'timestamp' }).notNull(),
		payload: text('payload', { mode: 'json' }).$type<{ kind: string }>(),
	});
	const setup = () => {
		const sqlite = new Database(':memory:');
		sqlite.run(
			'CREATE TABLE events (id integer primary key, at integer not null, payload text)',
		);
		sqlite.run(
			`INSERT INTO events VALUES (1, 1700000000, '{"kind":"a"}'), (2, 1800000000, '{"kind":"b"}')`,
		);
		const db = better(
			drizzle({ client: sqlite, relations: defineRelations({ events }) }),
		);
		return { db, sqlite };
	};

	test('a date column rejects an operator-like object', async () => {
		const { db, sqlite } = setup();

		await expect(
			Promise.resolve(
				db.events.findMany({ where: { at: { after: 1 } } as never }),
			),
		).rejects.toMatchObject(
			invalidArgs('Unknown filter operator "after" for field "at".', {
				field: 'at',
				operator: 'after',
			}),
		);
		expect(
			ids(
				await db.events.findMany({
					where: { at: { gte: new Date(1750000000 * 1000) } },
				}),
			),
		).toEqual([2]);
		sqlite.close();
	});

	test('a json column still compares a whole document', async () => {
		const { db, sqlite } = setup();

		expect(
			ids(
				await db.events.findMany({
					where: { payload: { kind: 'b' } } as never,
				}),
			),
		).toEqual([2]);
		sqlite.close();
	});
});
