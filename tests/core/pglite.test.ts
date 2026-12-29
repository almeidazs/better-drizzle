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
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';

import {
	BetterDrizzleTransactionRollbackError,
	better,
	isUniqueViolation,
} from '../../src';

const users = pgTable('users', {
	id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
	email: text('email').notNull().unique(),
	name: text('name').notNull(),
	score: integer('score').notNull().default(0),
	tags: text('tags').array().notNull().default([]),
});
const posts = pgTable('posts', {
	id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
	authorId: integer('author_id')
		.notNull()
		.references(() => users.id),
	title: text('title').notNull(),
});
const relations = defineRelations({ posts, users }, (r) => ({
	posts: {
		author: r.one.users({ from: r.posts.authorId, to: r.users.id }),
	},
	users: { posts: r.many.posts() },
}));

const ada = { email: 'ada@example.com', name: 'Ada', tags: ['math'] };
const bob = { email: 'bob@example.com', name: 'Bob', tags: ['ops', 'sql'] };

const queries: string[] = [];
const createClient = (client: PGlite) =>
	better(
		drizzle({
			client,
			logger: { logQuery: (query) => queries.push(query) },
			relations,
		}),
	);

describe('PGlite', () => {
	let pglite: PGlite;
	let db: ReturnType<typeof createClient>;
	const names = async () =>
		(await db.users.findMany({ orderBy: { id: 'asc' } })).map(
			(user) => user.name,
		);

	beforeAll(async () => {
		pglite = new PGlite();
		await pglite.exec(`
			create table users (
				id integer primary key generated always as identity,
				email text not null unique,
				name text not null,
				score integer not null default 0,
				tags text[] not null default '{}'
			);
			create table posts (
				id integer primary key generated always as identity,
				author_id integer not null references users(id),
				title text not null
			);
		`);
		db = createClient(pglite);
	});

	beforeEach(async () => {
		await pglite.exec('truncate posts, users restart identity');
		queries.length = 0;
	});

	afterAll(async () => {
		await pglite?.close();
	});

	describe('transactions', () => {
		test('commit keeps the writes and runs afterCommit', async () => {
			let committed = false;

			await db.transaction(async (tx) => {
				await tx.users.create({ data: ada });
				tx.afterCommit(() => {
					committed = true;
				});
			});

			expect(committed).toBe(true);
			expect(await names()).toEqual(['Ada']);
		});

		test('a thrown error rolls back', async () => {
			const failure = new Error('stop');

			await expect(
				db.transaction(async (tx) => {
					await tx.users.create({ data: ada });
					throw failure;
				}),
			).rejects.toBe(failure);
			expect(await names()).toEqual([]);
		});

		test('tx.rollback() rolls back and runs afterRollback', async () => {
			let rolledBack = false;

			await expect(
				db.transaction(async (tx) => {
					await tx.users.create({ data: ada });
					tx.afterRollback(() => {
						rolledBack = true;
					});
					tx.rollback();
				}),
			).rejects.toBeInstanceOf(BetterDrizzleTransactionRollbackError);
			expect(rolledBack).toBe(true);
			expect(await names()).toEqual([]);
		});

		test('nested savepoints roll back only their own level', async () => {
			await db.transaction(async (tx) => {
				await tx.users.create({ data: ada });
				await tx.transaction(async (inner) => {
					await inner.users.create({ data: bob });
					await expect(
						inner.transaction(async (deepest) => {
							await deepest.users.deleteMany({
								where: { id: { gt: 0 } },
							});
							deepest.rollback();
						}),
					).rejects.toBeInstanceOf(
						BetterDrizzleTransactionRollbackError,
					);
				});
			});

			expect(await names()).toEqual(['Ada', 'Bob']);
		});

		test('a failed statement in a savepoint leaves the outer transaction usable', async () => {
			await db.transaction(async (tx) => {
				await tx.users.create({ data: ada });
				const error = await tx
					.transaction(async (inner) => {
						await inner.users.create({ data: ada });
					})
					.catch((reason: unknown) => reason);
				expect(isUniqueViolation(error)).toBe(true);
				await tx.users.create({ data: bob });
			});

			expect(await names()).toEqual(['Ada', 'Bob']);
		});

		test('readOnly and isolationLevel reach the database', async () => {
			await expect(
				db.transaction(
					async (tx) => {
						await tx.users.create({ data: ada });
					},
					{ isolationLevel: 'serializable', readOnly: true },
				),
			).rejects.toThrow();
			expect(await names()).toEqual([]);
		});

		test('reads and relation writes stay on the transaction', async () => {
			await db.transaction(async (tx) => {
				const user = await tx.users.create({ data: ada });
				await tx.posts.create({
					data: {
						author: { connect: { id: user!.id } },
						title: 'Engines',
					},
				});

				const page = await tx.users.paginate({
					include: { posts: true },
					perPage: 10,
				});

				expect(page.data[0]?.posts).toHaveLength(1);
				expect(await tx.users.exists({ where: ada })).toBe(true);
				expect(await tx.$raw(sql`select name from users`)).toEqual([
					{ name: 'Ada' },
				]);
			});
		});
	});

	describe('RETURNING writes', () => {
		test('create, update, upsert, and delete return the rows', async () => {
			expect(await db.users.create({ data: ada })).toEqual({
				...ada,
				id: 1,
				score: 0,
			});
			expect(
				await db.users.update({
					data: { score: 5 },
					select: { score: true },
					where: { id: 1 },
				}),
			).toEqual({ score: 5 });
			expect(
				await db.users.upsert({
					create: ada,
					select: { name: true },
					update: { name: 'Ada Lovelace' },
					where: { email: ada.email },
				}),
			).toEqual({ name: 'Ada Lovelace' });
			expect(await db.users.delete({ where: { id: 1 } })).toMatchObject({
				id: 1,
				name: 'Ada Lovelace',
			});
			expect(await names()).toEqual([]);
		});

		test('batch writes count rows and return selected columns', async () => {
			expect(
				(await db.users.createMany({ data: [ada, bob] })).count,
			).toBe(2);
			expect(
				(
					await db.users.createMany({
						data: [ada],
						skipDuplicates: true,
					})
				).count,
			).toBe(0);
			expect(
				(
					await db.users.upsertMany({
						data: [{ ...ada, score: 7 }],
						select: { id: true, score: true },
						target: 'email',
						update: ['score'],
					})
				).data,
			).toEqual([{ id: 1, score: 7 }]);
			expect(
				(
					await db.users.updateEach({
						by: users.id,
						data: [
							{ id: 1, score: 1 },
							{ id: 2, score: 2 },
						],
						select: { score: true },
						update: { score: (row) => row.score as number },
					})
				).data,
			).toHaveLength(2);
			expect(
				(
					await db.users.updateMany({
						data: { score: 3 },
						where: { id: { gt: 0 } },
					})
				).count,
			).toBe(2);
			expect(
				(await db.users.deleteMany({ where: { id: { gt: 0 } } })).count,
			).toBe(2);
		});

		test('$executeRaw reports the affected rows', async () => {
			await db.users.createMany({ data: [ada, bob] });

			expect(
				await db.$executeRaw(sql`update users set score = 1`),
			).toEqual({ rowsAffected: 2 });
		});
	});

	describe('arrays', () => {
		beforeEach(async () => {
			await db.users.createMany({ data: [ada, bob] });
		});

		test('filters by array contents', async () => {
			const rows = await db.users.findMany({
				where: {
					tags: { hasSome: ['sql', 'go'], length: { gte: 2 } },
				},
			});

			expect(rows.map((user) => user.name)).toEqual(['Bob']);
		});

		test('mutates arrays in place', async () => {
			await db.users.update({
				data: { tags: { append: ['engines'] } },
				where: { id: 1 },
			});
			await db.users.update({
				data: { tags: { remove: 'ops' } },
				where: { id: 2 },
			});

			expect(
				await db.users.findMany({
					orderBy: { id: 'asc' },
					select: { tags: true },
				}),
			).toEqual([{ tags: ['math', 'engines'] }, { tags: ['sql'] }]);
		});
	});

	// PGlite has one connection, so these check that PostgreSQL accepts each
	// clause. Blocking and skipping between two connections cannot happen here.
	describe('row locks', () => {
		beforeEach(async () => {
			await db.users.create({ data: ada });
		});

		test.each([
			['update', 'for update'],
			['share', 'for share'],
			['noKeyUpdate', 'for no key update'],
			['keyShare', 'for key share'],
			[{ mode: 'update', noWait: true }, 'for update nowait'],
			[{ mode: 'update', skipLocked: true }, 'for update skip locked'],
			[{ mode: 'update', tables: ['users'] }, 'for update of "users"'],
		] as const)('lock %j', async (lock, clause) => {
			await db.transaction(async (tx) => {
				const rows = await tx.users.findMany({ lock });

				expect(rows.map((user) => user.name)).toEqual(['Ada']);
			});

			expect(queries.join('\n')).toContain(clause);
		});
	});
});
