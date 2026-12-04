import { describe, expect, test } from 'bun:test';

import { better } from 'better-drizzle';
import { defineRelations, sql } from 'drizzle-orm';
import {
	bigint,
	boolean,
	integer,
	numeric,
	pgTable,
	text,
} from 'drizzle-orm/pg-core';
import { z } from 'zod';

import { zod as betterZod } from '../../src/plugins/zod';
import { createZodSchemasRegistry } from '../../src/plugins/zod/shared/registry';
import { createTestContext } from '../core/setup';

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;

type Expect<T extends true> = T;

const createZodContext = () => {
	const base = createTestContext();
	const client = better(base.raw, {
		plugins: [
			betterZod({
				behavior: {
					coerce: true,
					unknownKeys: 'strip',
				},
				schemas: {
					users: {
						create: {
							extend: {
								password: z.string().min(8),
							},
							omit: ['id'],
						},
						fields: {
							email: (schema) =>
								(schema as z.ZodString)
									.email()
									.transform((value) => value.toLowerCase()),
							name: (schema) => (schema as z.ZodString).min(2),
						},
						select: {
							omit: ['email'],
						},
						update: {
							omit: ['id'],
							partial: true,
						},
					},
				},
				validate: {
					count: true,
					create: true,
					createMany: true,
					cursor: true,
					delete: true,
					deleteMany: true,
					exists: true,
					findFirst: true,
					findMany: true,
					findOne: true,
					findUnique: true,
					paginate: true,
					query: true,
					result: true,
					update: true,
					updateEach: true,
					updateMany: true,
					upsert: true,
					upsertMany: true,
				},
			}),
		],
	});

	return {
		...base,
		client,
	};
};

describe('better-drizzle/zod - PostgreSQL array update schemas', () => {
	test('accepts exclusive non-empty mutation envelopes', () => {
		const users = pgTable('zod_array_mutation_users', {
			id: integer().primaryKey(),
			tags: text().array(),
		});
		const registry = createZodSchemasRegistry(
			defineRelations({ users }),
			{},
		);
		const schema = registry.get('users')?.schemas.update;
		const upsertMany = registry.getUpsertManyArgsSchema('users');

		expect(schema?.safeParse({ tags: ['a'] }).success).toBe(true);
		expect(schema?.safeParse({ tags: { append: 'a' } }).success).toBe(true);
		expect(
			schema?.safeParse({ tags: { prepend: ['a', 'b'] } }).success,
		).toBe(true);
		expect(
			schema?.safeParse({ tags: { remove: ['a', 'b'] } }).success,
		).toBe(true);
		expect(
			schema?.safeParse({ tags: { replace: { from: 'a', to: 'b' } } })
				.success,
		).toBe(true);
		expect(
			schema?.safeParse({
				tags: { replace: [{ from: 'a', to: 'b' }] },
			}).success,
		).toBe(true);
		expect(schema?.safeParse({ tags: { addUnique: 'a' } }).success).toBe(
			true,
		);

		expect(schema?.safeParse({ tags: { append: [] } }).success).toBe(false);
		expect(schema?.safeParse({ tags: { append: null } }).success).toBe(
			false,
		);
		expect(
			schema?.safeParse({ tags: { append: 'a', remove: 'b' } }).success,
		).toBe(false);
		expect(schema?.safeParse({ tags: { replace: [] } }).success).toBe(
			false,
		);
		expect(
			schema?.safeParse({ tags: { replace: { from: null, to: 'a' } } })
				.success,
		).toBe(false);
		expect(
			upsertMany.safeParse({
				data: [{ id: 1, tags: ['a'] }],
				target: 'id',
				update: () => ({ tags: { addUnique: 'b' } }),
			}).success,
		).toBe(true);
		const where = registry.get('users')?.schemas.where;
		expect(
			where?.safeParse({ tags: { some: { contains: 'a' } } }).success,
		).toBe(true);
		expect(where?.safeParse({ tags: { every: {} } }).success).toBe(false);
		expect(
			where?.safeParse({ tags: { some: { mode: 'insensitive' } } })
				.success,
		).toBe(false);
		expect(where?.safeParse({ tags: { none: 'a' } }).success).toBe(false);
	});
});

describe('better-drizzle/zod - scalar atomic update schemas', () => {
	test('accepts numeric and boolean envelopes and rejects invalid operands', () => {
		const accounts = pgTable('zod_atomic_accounts', {
			active: boolean('active').notNull(),
			balance: integer('balance').notNull(),
			id: integer('id').primaryKey(),
		});
		const schema = createZodSchemasRegistry(
			defineRelations({ accounts }),
			{},
		).get('accounts')?.schemas.update;

		expect(
			schema?.safeParse({
				active: { toggle: true },
				balance: { increment: 2, multiply: 3 },
			}).success,
		).toBe(true);
		expect(schema?.safeParse({ balance: {} }).success).toBe(false);
		expect(schema?.safeParse({ balance: { max: 3 } }).success).toBe(true);
		expect(schema?.safeParse({ balance: { min: 3 } }).success).toBe(true);
		expect(schema?.safeParse({ balance: { max: 3, min: 1 } }).success).toBe(
			false,
		);
		expect(
			schema?.safeParse({ balance: { increment: 1, max: 3 } }).success,
		).toBe(false);
		expect(schema?.safeParse({ balance: { divide: 0 } }).success).toBe(
			false,
		);
		expect(schema?.safeParse({ active: { toggle: false } }).success).toBe(
			false,
		);
	});
});

describe('better-drizzle/zod - PostgreSQL bigint schemas', () => {
	test('accepts native bigint values without coercion', () => {
		const counters = pgTable('zod_bigint_counters', {
			id: integer('id').primaryKey(),
			value: bigint('value', { mode: 'bigint' }).notNull(),
		});
		const schema = createZodSchemasRegistry(
			defineRelations({ counters }),
			{},
		).get('counters')?.schemas.create;
		expect(schema?.safeParse({ id: 1, value: 2n }).success).toBe(true);
		expect(schema?.safeParse({ id: 1, value: '2' }).success).toBe(false);
	});
});

describe('better-drizzle/zod - strict relation orderBy schemas', () => {
	test('keeps a real count scalar column in one-relation sort maps', () => {
		const authors = pgTable('zod_count_sort_authors', {
			id: integer().primaryKey(),
			count: integer(),
		});
		const books = pgTable('zod_count_sort_books', {
			id: integer().primaryKey(),
			authorId: integer(),
		});
		const relations = defineRelations({ authors, books }, (r) => ({
			books: {
				author: r.one.authors({
					from: r.books.authorId,
					to: r.authors.id,
				}),
			},
		}));
		const orderBy = createZodSchemasRegistry(relations, {}).get('books')!
			.schemas.orderBy;
		expect(orderBy.safeParse({ author: { count: 'asc' } }).success).toBe(
			true,
		);
		expect(
			orderBy.safeParse({
				author: { count: { direction: 'desc', nulls: 'last' } },
			}).success,
		).toBe(true);
	});

	test('accepts many-to-many counts and keeps strict unknown keys', () => {
		const users = pgTable('zod_order_users', {
			id: integer().primaryKey(),
			name: text().notNull(),
		});
		const groups = pgTable('zod_order_groups', {
			id: integer().primaryKey(),
			name: text().notNull(),
		});
		const members = pgTable('zod_order_members', {
			groupId: integer().notNull(),
			userId: integer().notNull(),
		});
		const registry = createZodSchemasRegistry(
			defineRelations({ groups, members, users }, (r) => ({
				groups: {
					users: r.many.users({
						from: r.groups.id.through(r.members.groupId),
						to: r.users.id.through(r.members.userId),
					}),
				},
				members: {
					user: r.one.users({
						from: r.members.userId,
						to: r.users.id,
					}),
				},
				users: {
					groups: r.many.groups(),
				},
			})),
			{ behavior: { unknownKeys: 'strict' } },
		);
		const orderBy = (table: string) =>
			registry.get(table)?.schemas.orderBy as z.ZodTypeAny;
		const query = registry.getQueryArgsSchema('groups');

		expect(
			orderBy('users').safeParse([
				{ groups: { count: 'desc' } },
				{ id: 'asc' },
			]).success,
		).toBe(true);
		expect(
			orderBy('members').safeParse({
				user: { name: { direction: 'asc', nulls: 'first' } },
			}).success,
		).toBe(true);
		expect(
			query.safeParse({
				include: {
					users: { orderBy: { groups: { count: 'asc' } } },
				},
				orderBy: { users: { count: 'desc' } },
			}).success,
		).toBe(true);

		expect(
			orderBy('users').safeParse({
				groups: { count: 'desc', name: 'asc' },
			}).success,
		).toBe(false);
		expect(
			orderBy('members').safeParse({
				user: { name: 'asc', bogus: 'asc' },
			}).success,
		).toBe(false);
		expect(
			orderBy('members').safeParse({ user: { count: 'asc' } }).success,
		).toBe(false);
		expect(
			query.safeParse({
				include: { users: { orderBy: { groups: { name: 'asc' } } } },
			}).success,
		).toBe(false);
	});

	const orderRelations = () => {
		const authors = pgTable('zod_sort_authors', {
			id: integer().primaryKey(),
			name: text().notNull(),
		});
		const books = pgTable('zod_sort_books', {
			authorId: integer().notNull(),
			id: integer().primaryKey(),
		});
		return defineRelations({ authors, books }, (r) => ({
			books: {
				author: r.one.authors({
					from: r.books.authorId,
					to: r.authors.id,
				}),
			},
		}));
	};
	const lazyAuthorSort = (
		registry: ReturnType<typeof createZodSchemasRegistry>,
	) =>
		(
			registry.get('books')!.schemas.orderBy.options[0].shape
				.author as z.ZodOptional<z.ZodLazy<z.ZodTypeAny>>
		).unwrap();

	test('builds a one relation sort schema once', () => {
		const author = lazyAuthorSort(
			createZodSchemasRegistry(orderRelations(), {}),
		);
		expect(author._def.getter()).toBe(author._def.getter());
	});

	test('names the table when a relation sort target is missing', () => {
		const { authors: _authors, ...relations } = orderRelations();
		const registry = createZodSchemasRegistry(
			relations as unknown as ReturnType<typeof orderRelations>,
			{},
		);
		expect(() => lazyAuthorSort(registry)._def.getter()).toThrow(
			'Missing zod schema entry for table "authors".',
		);
	});
});

describe('better-drizzle/zod - typing', () => {
	test('exposes typed $zod schemas on delegates', () => {
		const ctx = createZodContext();

		type Schemas = typeof ctx.client.users.$zod;
		type _keys = Expect<
			Equal<
				keyof Schemas,
				| 'create'
				| 'orderBy'
				| 'pagination'
				| 'query'
				| 'select'
				| 'update'
				| 'upsert'
				| 'where'
			>
		>;

		const parsed = ctx.client.users.$zod.query.parse({
			include: {
				posts: {
					where: {
						published: true,
					},
				},
			},
			where: {
				name: {
					contains: 'Ali',
					mode: 'insensitive',
				},
			},
		});

		expect(parsed.include?.posts).toBeDefined();
		ctx.close();
	});
});

describe('better-drizzle/zod - generated schemas', () => {
	test('create schema applies omit, extend, transform and strip', () => {
		const ctx = createZodContext();

		const parsed = ctx.client.users.$zod.create.parse({
			active: 'true',
			age: '20',
			email: 'UPPER@EXAMPLE.COM',
			id: 999,
			name: 'Gina',
			password: 'supersecret',
		});

		expect(parsed).toEqual({
			active: true,
			age: 20,
			email: 'upper@example.com',
			name: 'Gina',
			password: 'supersecret',
		});
		expect('id' in parsed).toBe(false);
		ctx.close();
	});

	test('update schema is partial and respects field overrides', () => {
		const ctx = createZodContext();

		expect(
			ctx.client.users.$zod.update.parse({
				name: 'Valid Name',
			}),
		).toEqual({
			name: 'Valid Name',
		});

		expect(() =>
			ctx.client.users.$zod.update.parse({
				name: 'A',
			}),
		).toThrow();

		ctx.close();
	});

	test('select schema respects configured omit', () => {
		const ctx = createZodContext();

		const parsed = ctx.client.users.$zod.select.parse({
			active: true,
			age: 20,
			id: 1,
			name: 'Alice',
		});

		expect(parsed).toEqual({
			active: true,
			age: 20,
			id: 1,
			name: 'Alice',
		});
		expect('email' in parsed).toBe(false);
		ctx.close();
	});

	test('where schema supports scalar and relation operators', () => {
		const ctx = createZodContext();

		const parsed = ctx.client.users.$zod.where.parse({
			AND: [{ active: true }],
			OR: [{ age: { gte: 18 } }],
			posts: {
				some: {
					published: true,
				},
			},
		});

		expect(parsed.posts?.some?.published).toBe(true);
		expect(parsed.OR).toHaveLength(1);
		ctx.close();
	});

	test('where schema accepts single AND/OR objects and to-one shorthands', () => {
		const ctx = createZodContext();
		const where = ctx.client.posts.$zod.where;

		expect(
			where.parse({
				AND: { published: true },
				OR: { score: { gte: 1 } },
			}),
		).toEqual({ AND: { published: true }, OR: { score: { gte: 1 } } });
		expect(where.parse({ author: { name: 'Alice' } })).toEqual({
			author: { name: 'Alice' },
		});
		expect(where.parse({ author: { is: { name: 'Alice' } } })).toEqual({
			author: { is: { name: 'Alice' } },
		});
		expect(where.parse({ author: { isNot: null } })).toEqual({
			author: { isNot: null },
		});
		expect(where.parse({ author: null })).toEqual({ author: null });
		ctx.close();
	});

	test('orderBy schema accepts object and array forms', () => {
		const ctx = createZodContext();

		expect(
			ctx.client.users.$zod.orderBy.parse({
				id: 'asc',
				name: 'desc',
			}),
		).toEqual({
			id: 'asc',
			name: 'desc',
		});

		expect(
			ctx.client.users.$zod.orderBy.parse([
				{ id: 'asc' },
				{ name: 'desc' },
			]),
		).toHaveLength(2);

		expect(
			ctx.client.users.$zod.orderBy.parse({
				id: { direction: 'desc', nulls: 'last' },
			}),
		).toEqual({ id: { direction: 'desc', nulls: 'last' } });
		expect(
			ctx.client.users.$zod.orderBy.parse([
				{ id: { direction: 'asc', nulls: 'first' } },
				{ name: 'desc' },
			]),
		).toHaveLength(2);

		expect(() =>
			ctx.client.users.$zod.orderBy.parse({
				id: { direction: 'sideways' },
			}),
		).toThrow();
		expect(() =>
			ctx.client.users.$zod.orderBy.parse({
				id: { direction: 'asc', nulls: 'middle' },
			}),
		).toThrow();
		expect(() =>
			ctx.client.users.$zod.orderBy.parse({ id: { nulls: 'last' } }),
		).toThrow();
		ctx.close();
	});

	test('orderBy schema accepts relation sorts', async () => {
		const ctx = createZodContext();

		expect(
			ctx.client.posts.$zod.orderBy.parse([
				{ author: { name: 'desc' } },
				{ id: 'asc' },
			]),
		).toEqual([{ author: { name: 'desc' } }, { id: 'asc' }]);
		expect(
			ctx.client.comments.$zod.orderBy.parse({
				post: {
					author: { age: { direction: 'desc', nulls: 'last' } },
				},
			}),
		).toEqual({
			post: { author: { age: { direction: 'desc', nulls: 'last' } } },
		});
		expect(
			ctx.client.users.$zod.orderBy.parse({ posts: { count: 'desc' } }),
		).toEqual({ posts: { count: 'desc' } });

		const posts = await ctx.client.posts.findMany({
			orderBy: [{ author: { name: 'desc' } }, { id: 'asc' }],
			select: { id: true },
		});
		expect(posts.map((post) => post.id)).toEqual([6, 5, 3, 4, 1, 2]);

		const users = await ctx.client.users.findMany({
			orderBy: [{ posts: { count: 'asc' } }, { id: 'asc' }],
			select: { id: true },
		});
		expect(users.map((user) => user.id)).toEqual([5, 3, 4, 1, 2]);
		ctx.close();
	});

	test('orderBy schema rejects invalid relation sorts', () => {
		const ctx = createZodContext();
		const posts = ctx.client.posts.$zod.orderBy;
		const users = ctx.client.users.$zod.orderBy;

		expect(users.safeParse({ posts: { title: 'asc' } }).success).toBe(
			false,
		);
		expect(users.safeParse({ posts: 'desc' }).success).toBe(false);
		expect(users.safeParse({ posts: { count: 'sideways' } }).success).toBe(
			false,
		);
		expect(posts.safeParse({ author: { count: 'asc' } }).success).toBe(
			false,
		);
		expect(posts.safeParse({ author: 'asc' }).success).toBe(false);
		expect(posts.safeParse({ author: [{ name: 'asc' }] }).success).toBe(
			false,
		);
		expect(
			posts.safeParse({ author: { name: { direction: 'up' } } }).success,
		).toBe(false);
		ctx.close();
	});

	test('pagination schema accepts limit and query fields', () => {
		const ctx = createZodContext();

		const parsed = ctx.client.users.$zod.pagination.parse({
			include: {
				posts: true,
			},
			limit: 2,
			orderBy: {
				id: 'asc',
			},
			where: {
				active: true,
			},
		});

		expect(parsed.limit).toBe(2);
		expect(parsed.include?.posts).toBe(true);
		ctx.close();
	});

	test('query schema supports nested relation query args', () => {
		const ctx = createZodContext();

		const parsed = ctx.client.users.$zod.query.parse({
			include: {
				posts: {
					orderBy: [{ id: 'asc' }],
					select: {
						id: true,
						title: true,
					},
					where: {
						comments: {
							some: {
								likes: {
									gte: 3,
								},
							},
						},
					},
				},
			},
			orderBy: {
				name: 'asc',
			},
		});

		expect(parsed.include?.posts).toBeDefined();
		ctx.close();
	});

	test('upsert schema validates create update and where parts together', () => {
		const ctx = createZodContext();

		const parsed = ctx.client.users.$zod.upsert.parse({
			create: {
				active: true,
				age: 24,
				email: 'upsert@example.com',
				name: 'Hank',
				password: 'supersecret',
			},
			update: {
				name: 'Hank Updated',
			},
			where: {
				email: 'upsert@example.com',
			},
		});

		expect(parsed.update.name).toBe('Hank Updated');
		expect(parsed.create.email).toBe('upsert@example.com');
		ctx.close();
	});
});

describe('better-drizzle/zod - create validation', () => {
	test('validates and coerces create payloads', async () => {
		const ctx = createZodContext();

		const created = await ctx.client.users.create({
			data: {
				active: 'true' as never,
				age: '41' as never,
				email: 'NEW@EXAMPLE.COM',
				id: 6,
				name: 'Frank',
				password: 'supersecret' as never,
			},
		});

		expect(created).toMatchObject({
			active: true,
			age: 41,
			name: 'Frank',
		});
		ctx.close();
	});

	test('rejects invalid create payloads by default', async () => {
		const ctx = createZodContext();

		await expect(
			ctx.client.users.create({
				data: {
					active: true,
					age: 18,
					email: 'invalid-email',
					id: 6,
					name: 'A',
					password: 'supersecret' as never,
				},
			}),
		).rejects.toThrow('Zod validation failed for create payload');

		ctx.close();
	});

	test('supports validate false to bypass create validation', async () => {
		const ctx = createZodContext();

		const created = await ctx.client.users.create({
			data: {
				active: true,
				age: 19,
				email: 'not-an-email',
				id: 6,
				name: 'A',
			},
			validate: false,
		});

		expect(created?.email).toBe('not-an-email');
		expect(created?.name).toBe('A');
		ctx.close();
	});

	test('validates createMany payload arrays', async () => {
		const ctx = createZodContext();

		const result = await ctx.client.users.createMany({
			data: [
				{
					active: 'true' as never,
					age: '21' as never,
					email: 'batch1@example.com',
					id: 101,
					name: 'Batch One',
					password: 'supersecret' as never,
				},
				{
					active: false,
					age: 22,
					email: 'batch2@example.com',
					id: 102,
					name: 'Batch Two',
					password: 'supersecret' as never,
				},
			],
		});

		expect(result.count).toBe(2);
		expect(result.data?.[0]).toMatchObject({
			age: 21,
			email: 'batch1@example.com',
		});
		ctx.close();
	});

	test('rejects invalid createMany rows', async () => {
		const ctx = createZodContext();

		await expect(
			ctx.client.users.createMany({
				data: [
					{
						active: true,
						age: 20,
						email: 'ok@example.com',
						id: 111,
						name: 'Okay',
						password: 'supersecret' as never,
					},
					{
						active: true,
						age: 21,
						email: 'bad-email',
						id: 112,
						name: 'A',
						password: 'supersecret' as never,
					},
				],
			}),
		).rejects.toThrow('Zod validation failed for createMany payload');

		ctx.close();
	});
});

describe('better-drizzle/zod - update validation', () => {
	test('validates updates with partial create rules', async () => {
		const ctx = createZodContext();

		await expect(
			ctx.client.users.update({
				data: {
					name: 'A',
				},
				where: {
					id: 1,
				},
			}),
		).rejects.toThrow('Zod validation failed for update payload');

		const updated = await ctx.client.users.update({
			data: {
				name: 'Alice Updated',
			},
			where: {
				id: 1,
			},
		});

		expect(updated?.name).toBe('Alice Updated');
		ctx.close();
	});

	test('validates updateMany payloads', async () => {
		const ctx = createZodContext();

		await expect(
			ctx.client.users.updateMany({
				data: {
					name: 'A',
				},
				where: {
					active: true,
				},
			}),
		).rejects.toThrow('Zod validation failed for updateMany payload');

		const updated = await ctx.client.users.updateMany({
			data: {
				name: 'Group Updated',
			},
			where: {
				active: false,
			},
		});

		expect(updated.count).toBe(2);
		ctx.close();
	});

	test('validates updateEach payload rows', async () => {
		const ctx = createZodContext();

		await expect(
			ctx.client.users.updateEach({
				by: ctx.schema.users.email,
				data: [{ email: 'alice@example.com', name: 'A' }],
				update: {
					name: (row) => row.name,
				},
			}),
		).rejects.toThrow('Zod validation failed for updateEach payload');

		const updated = await ctx.client.users.updateEach({
			by: ctx.schema.users.email,
			data: [{ email: 'alice@example.com', name: 'Alice One' }],
			update: {
				name: (row) => row.name,
			},
		});

		expect(updated.count).toBe(1);
		ctx.close();
	});

	test('preserves relation commands after stripping unknown keys', async () => {
		const ctx = createZodContext();

		const updated = await ctx.client.users.update({
			data: {
				posts: { connect: { id: 3 } },
			},
			include: { posts: true },
			where: { id: 5 },
		});

		expect(updated?.posts.map((post) => post.id)).toEqual([3]);
		ctx.close();
	});
});

describe('better-drizzle/zod - upsert validation', () => {
	test('validates upsert create update and where', async () => {
		const ctx = createZodContext();

		await expect(
			ctx.client.users.upsert({
				create: {
					active: true,
					age: 40,
					email: 'invalid-email',
					id: 300,
					name: 'New User',
					password: 'supersecret' as never,
				},
				update: { name: 'Upsert Updated' },
				where: { name: 'New User' },
			}),
		).rejects.toThrow('Zod validation failed for upsert payload');

		const result = await ctx.client.users.upsert({
			create: {
				active: true,
				age: 40,
				email: 'upsert@example.com',
				id: 300,
				name: 'New User',
				password: 'supersecret' as never,
			},
			update: { name: 'Upsert Updated' },
			where: { name: 'New User' },
		});

		expect(result?.email).toBe('upsert@example.com');
		ctx.close();
	});

	test('validates upsertMany data and update payloads', async () => {
		const ctx = createZodContext();

		await expect(
			ctx.client.users.upsertMany({
				data: [
					{
						active: true,
						age: 26,
						email: 'alice@example.com',
						id: 1,
						name: 'A',
						password: 'supersecret' as never,
					},
				],
				target: 'email',
				update: {
					name: 'Alice Batch',
				},
			}),
		).rejects.toThrow('Zod validation failed for upsertMany payload');

		const result = await ctx.client.users.upsertMany({
			data: [
				{
					active: false,
					age: 26,
					email: 'alice@example.com',
					id: 1,
					name: 'Alice Batch',
					password: 'supersecret' as never,
				},
				{
					active: true,
					age: 22,
					email: 'batch-new@example.com',
					id: 300,
					name: 'Batch New',
					password: 'supersecret' as never,
				},
			],
			target: 'email',
			update: {
				active: false,
				name: 'Updated',
			},
		});

		expect(result.count).toBe(2);
		ctx.close();
	});
});

describe('better-drizzle/zod - query arg validation', () => {
	test('validates findMany query args', async () => {
		const ctx = createZodContext();

		await expect(
			Promise.resolve(
				ctx.client.users.findMany({
					orderBy: {
						name: 'sideways',
					} as never,
				}),
			),
		).rejects.toThrow('Zod validation failed for query args');

		const rows = await ctx.client.users.findMany({
			include: {
				posts: {
					where: {
						published: true,
					},
				},
			},
			orderBy: {
				id: 'asc',
			},
			where: {
				posts: {
					some: {
						published: true,
					},
				},
			},
		});

		expect(rows.length).toBeGreaterThan(0);
		ctx.close();
	});

	test('validates findFirst and findOne query args', async () => {
		const ctx = createZodContext();

		await expect(
			Promise.resolve(
				ctx.client.users.findFirst({
					orderBy: 'bad' as never,
				}),
			),
		).rejects.toThrow('Zod validation failed for query args');

		await expect(
			Promise.resolve(
				ctx.client.users.findOne({
					where: 'bad' as never,
				}),
			),
		).rejects.toThrow('Zod validation failed for query args');

		ctx.close();
	});

	test('validates findUnique query args', async () => {
		const ctx = createZodContext();

		await expect(
			Promise.resolve(
				ctx.client.users.findUnique({
					where: 'bad' as never,
				}),
			),
		).rejects.toThrow('Zod validation failed for query args');

		ctx.close();
	});

	test('validates paginate query args', async () => {
		const ctx = createZodContext();

		await expect(
			Promise.resolve(
				ctx.client.users.paginate({
					limit: '2' as never,
				}),
			),
		).rejects.toThrow('Zod validation failed for paginate args');

		const page = await ctx.client.users.paginate({
			limit: 2,
			orderBy: {
				id: 'asc',
			},
			where: {
				active: true,
			},
		});

		expect(page.pagination.type).toBe('offset');
		expect(page.data.length).toBe(2);
		ctx.close();
	});

	test('validates cursor query args', async () => {
		const ctx = createZodContext();

		await expect(
			Promise.resolve(
				ctx.client.users.cursor({
					after: 1 as never,
					limit: 2,
					orderBy: [{ id: 'asc' }],
				}),
			),
		).rejects.toThrow('Zod validation failed for cursor args');

		await expect(
			Promise.resolve(
				ctx.client.users.cursor({
					after: 'eyJpZCI6Mn0' as never,
					limit: 2,
					orderBy: [{ id: 'asc' }],
				}),
			),
		).rejects.toThrow('Zod validation failed for cursor args');

		expect(
			(
				await ctx.client.users.cursor({
					before: null,
					limit: 2,
					orderBy: [{ id: 'asc' }],
				})
			).data.length,
		).toBe(2);

		const page = await ctx.client.users.cursor({
			after: { id: 2 },
			limit: 2,
			orderBy: [{ id: 'asc' }],
		});

		expect(page.pagination.type).toBe('cursor');
		expect(page.data.length).toBe(2);
		ctx.close();
	});

	test('cursor args reject relation sorts, even when stripping unknown keys', async () => {
		const ctx = createZodContext();

		await expect(
			Promise.resolve(
				ctx.client.posts.cursor({
					limit: 2,
					orderBy: [{ author: { name: 'asc' } }, { id: 'asc' }],
				}),
			),
		).rejects.toThrow('Zod validation failed for cursor args');
		await expect(
			Promise.resolve(
				ctx.client.users.cursor({
					limit: 2,
					orderBy: { posts: { count: 'desc' } },
				}),
			),
		).rejects.toThrow('Zod validation failed for cursor args');

		const page = await ctx.client.users.cursor({
			include: { posts: { orderBy: { author: { name: 'asc' } } } },
			limit: 2,
			orderBy: { id: 'asc' },
		});
		expect(page.data.length).toBe(2);
		ctx.close();
	});

	test('validates count and exists args', async () => {
		const ctx = createZodContext();

		await expect(
			Promise.resolve(
				ctx.client.users.count({
					cursor: 'nope' as never,
				}),
			),
		).rejects.toThrow('Zod validation failed for count args');

		await expect(
			Promise.resolve(
				ctx.client.users.exists({
					cursor: 'nope' as never,
				}),
			),
		).rejects.toThrow('Zod validation failed for exists args');

		expect(
			await ctx.client.users.count({
				where: { active: true },
			}),
		).toBe(3);
		expect(
			await ctx.client.users.exists({
				where: { active: false },
			}),
		).toBe(true);
		ctx.close();
	});
});

describe('better-drizzle/zod - delete validation', () => {
	test('validates delete args', async () => {
		const ctx = createZodContext();

		await expect(
			ctx.client.users.delete({
				where: 'bad' as never,
			}),
		).rejects.toThrow('Zod validation failed for delete args');

		const deleted = await ctx.client.users.delete({
			where: {
				id: 5,
			},
		});

		expect(deleted?.id).toBe(5);
		ctx.close();
	});

	test('validates deleteMany args', async () => {
		const ctx = createZodContext();

		await expect(
			ctx.client.users.deleteMany({
				where: 'bad' as never,
			}),
		).rejects.toThrow('Zod validation failed for deleteMany args');

		await ctx.raw.run(sql`PRAGMA foreign_keys = OFF`);
		await ctx.raw.run(sql`DELETE FROM test_comments`);
		await ctx.raw.run(sql`DELETE FROM test_posts`);
		await ctx.raw.run(sql`PRAGMA foreign_keys = ON`);

		const deleted = await ctx.client.users.deleteMany({
			select: { id: true },
			where: {
				active: false,
			},
		});

		expect(deleted.count).toBe(2);
		expect(deleted.data).toEqual([{ id: 3 }, { id: 5 }]);
		ctx.close();
	});
});

describe('better-drizzle/zod - result validation', () => {
	test('validates createMany result shape', async () => {
		const ctx = createZodContext();

		const result = await ctx.client.users.createMany({
			data: [
				{
					active: true,
					age: 21,
					email: 'result1@example.com',
					id: 201,
					name: 'Result One',
					password: 'supersecret' as never,
				},
				{
					active: false,
					age: 22,
					email: 'result2@example.com',
					id: 202,
					name: 'Result Two',
					password: 'supersecret' as never,
				},
			],
			select: {
				id: true,
				name: true,
			},
		});

		expect(result).toEqual({
			count: 2,
			data: [
				{ id: 6, name: 'Result One' },
				{ id: 7, name: 'Result Two' },
			],
		});
		ctx.close();
	});

	test('validates query result shape for select', async () => {
		const ctx = createZodContext();

		const result = await ctx.client.users.findMany({
			orderBy: {
				id: 'asc',
			},
			select: {
				id: true,
				name: true,
			},
			take: 2,
		});

		expect(result).toEqual([
			{ id: 1, name: 'Alice' },
			{ id: 2, name: 'Bob' },
		]);
		ctx.close();
	});

	test('validates query result shape for include', async () => {
		const ctx = createZodContext();

		const result = await ctx.client.users.findFirst({
			include: {
				posts: {
					select: {
						id: true,
						title: true,
					},
				},
			},
			where: {
				id: 1,
			},
		});

		expect(result).not.toBeNull();
		expect(Array.isArray((result as { posts: unknown[] }).posts)).toBe(
			true,
		);
		ctx.close();
	});

	test('supports validate false on query to bypass arg validation', async () => {
		const ctx = createZodContext();

		const result = await ctx.client.users.findMany({
			orderBy: {
				name: 'sideways',
			} as never,
			validate: false,
		});

		expect(Array.isArray(result)).toBe(true);
		ctx.close();
	});
});

describe('drizzle-orm 1.x numeric modes', () => {
	const prices = pgTable('prices', {
		amount: numeric('amount', { mode: 'number' }).notNull(),
		id: integer('id').primaryKey(),
		precise: numeric('precise').notNull(),
	});
	const schemas = () =>
		createZodSchemasRegistry(defineRelations({ prices }), {}).get('prices')
			?.schemas;

	test('default numeric mode stays a string', () => {
		const select = schemas()?.select;
		const issues = (value: unknown) =>
			select
				?.safeParse(value)
				.error?.issues.map((issue) => issue.path[0]) ?? [];
		expect(issues({ amount: 1, id: 1, precise: '1.50' })).toEqual([]);
		expect(issues({ amount: 1, id: 1, precise: 1.5 })).toEqual(['precise']);
	});

	// numeric({ mode: 'number' }) has dataType 'number' in drizzle-orm 1.x and
	// returns a JS number.
	test('numeric in number mode accepts numbers', () => {
		const create = schemas()?.create;
		expect(
			create?.safeParse({ amount: 1.5, id: 1, precise: '1' }).success,
		).toBe(true);
	});
});
