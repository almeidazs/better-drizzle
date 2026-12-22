import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import { defineRelations } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import { BetterDrizzleTransactionRollbackError, better } from '../../src';

const users = sqliteTable('libsql_users', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const posts = sqliteTable('libsql_posts', {
	authorId: integer('author_id').references(() => users.id),
	id: integer('id').primaryKey(),
});

const relations = defineRelations({ posts, users }, (r) => ({
	posts: {
		author: r.one.users({ from: r.posts.authorId, to: r.users.id }),
	},
	users: {
		posts: r.many.posts(),
	},
}));

const withClient = async (
	run: (ctx: {
		client: ReturnType<typeof better<typeof relations>>;
		names: () => Promise<string[]>;
		raw: ReturnType<typeof drizzle<typeof relations>>;
	}) => Promise<void>,
	options?: Parameters<typeof better<typeof relations>>[1],
) => {
	const directory = mkdtempSync(join(tmpdir(), 'better-drizzle-libsql-'));
	const url = `file:${join(directory, 'test.db')}`;
	const libsql = createClient({ url });
	// Reads what other connections see, so only committed rows.
	const observer = createClient({ url });
	try {
		await libsql.executeMultiple(`
			create table libsql_users (id integer primary key, name text not null);
			create table libsql_posts (
				id integer primary key,
				author_id integer references libsql_users (id)
			);
		`);
		const raw = drizzle({ client: libsql, relations });
		await run({
			client: better(raw, options),
			names: async () => {
				const { rows } = await observer.execute(
					'select name from libsql_users order by id',
				);
				return rows.map((row) => String(row.name));
			},
			raw,
		});
	} finally {
		observer.close();
		libsql.close();
		rmSync(directory, { force: true, recursive: true });
	}
};

describe('transactions (libsql)', () => {
	test('commit persists the writes and runs the commit hooks', async () => {
		const calls: string[] = [];
		await withClient(
			async ({ client, names }) => {
				const result = await client.transaction(async (tx) => {
					tx.afterCommit(() => {
						calls.push('afterCommit');
					});
					tx.afterRollback(() => {
						calls.push('afterRollback');
					});
					await tx.users.create({ data: { id: 1, name: 'Alice' } });
					expect(await tx.users.count()).toBe(1);
					expect(await names()).toEqual([]);
					return 'done';
				});

				expect(result).toBe('done');
				expect(await names()).toEqual(['Alice']);
				expect(calls).toEqual([
					'before',
					'afterTransactionCommit',
					'afterCommit',
				]);
			},
			{
				hooks: {
					afterTransactionCommit() {
						calls.push('afterTransactionCommit');
					},
					beforeTransaction() {
						calls.push('before');
					},
				},
			},
		);
	});

	test('a throwing callback rolls back and rethrows its error', async () => {
		const calls: string[] = [];
		await withClient(
			async ({ client, names }) => {
				const failure = new Error('stop');
				const error = await client
					.transaction(async (tx) => {
						tx.afterCommit(() => {
							calls.push('afterCommit');
						});
						tx.afterRollback(() => {
							calls.push('afterRollback');
						});
						await tx.users.create({
							data: { id: 1, name: 'Alice' },
						});
						throw failure;
					})
					.catch((error) => error);

				expect(error).toBe(failure);
				expect(await names()).toEqual([]);
				expect(calls).toEqual([
					'error',
					'afterTransactionRollback',
					'afterRollback',
				]);
			},
			{
				hooks: {
					afterTransactionRollback() {
						calls.push('afterTransactionRollback');
					},
					onTransactionError() {
						calls.push('error');
					},
				},
			},
		);
	});

	test('rollback() discards the writes', async () => {
		await withClient(async ({ client, names }) => {
			const error = await client
				.transaction(async (tx) => {
					await tx.users.create({ data: { id: 1, name: 'Alice' } });
					tx.rollback('not needed');
				})
				.catch((error) => error);

			expect(error).toBeInstanceOf(BetterDrizzleTransactionRollbackError);
			expect(error.reason).toBe('not needed');
			expect(await names()).toEqual([]);
		});
	});

	test('a callback that only reads resolves', async () => {
		await withClient(async ({ client }) => {
			await client.users.create({ data: { id: 1, name: 'Alice' } });

			expect(await client.transaction((tx) => tx.users.count())).toBe(1);
		});
	});

	test('nested transactions roll back to their savepoint', async () => {
		await withClient(async ({ client, names }) => {
			await client.transaction(async (tx) => {
				await tx.users.create({ data: { id: 1, name: 'Alice' } });
				const error = await tx
					.transaction(async (nested) => {
						await nested.users.create({
							data: { id: 2, name: 'Bob' },
						});
						nested.rollback('nested');
					})
					.catch((error) => error);
				expect(error).toBeInstanceOf(
					BetterDrizzleTransactionRollbackError,
				);
				await tx.transaction(async (nested) => {
					await nested.users.create({
						data: { id: 3, name: 'Carol' },
					});
				});
			});

			expect(await names()).toEqual(['Alice', 'Carol']);
		});
	});

	test('a failed parent discards a released nested transaction', async () => {
		await withClient(async ({ client, names }) => {
			await client
				.transaction(async (tx) => {
					await tx.transaction(async (nested) => {
						await nested.users.create({
							data: { id: 1, name: 'Alice' },
						});
					});
					throw new Error('stop');
				})
				.catch(() => {});

			expect(await names()).toEqual([]);
		});
	});

	test('the parent waits for a nested transaction that is still running', async () => {
		await withClient(async ({ client, names }) => {
			await client.transaction(async (tx) => {
				void tx.transaction(async (nested) => {
					await Bun.sleep(5);
					await nested.users.create({
						data: { id: 1, name: 'Alice' },
					});
				});
			});

			expect(await names()).toEqual(['Alice']);
		});
	});

	test('concurrent root transactions queue, also from afterCommit', async () => {
		await withClient(async ({ client, names, raw }) => {
			const other = better(raw);
			await Promise.all([
				client.transaction(async (tx) => {
					tx.afterCommit(() =>
						client.transaction((next) =>
							next.users.create({ data: { id: 3, name: 'C' } }),
						),
					);
					await tx.users.create({ data: { id: 1, name: 'A' } });
					await Bun.sleep(5);
				}),
				other.transaction((tx) =>
					tx.users.create({ data: { id: 2, name: 'B' } }),
				),
			]);

			expect(await names()).toEqual(['A', 'B', 'C']);
		});
	});

	test('retries run in a new transaction', async () => {
		await withClient(async ({ client, names }) => {
			let attempts = 0;
			await client.transaction(
				async (tx) => {
					attempts += 1;
					await tx.users.create({ data: { id: 1, name: 'Alice' } });
					if (attempts === 1) throw new Error('deadlock');
				},
				{ retries: { attempts: 2 } },
			);

			expect(attempts).toBe(2);
			expect(await names()).toEqual(['Alice']);
		});
	});

	test('a timeout rolls back', async () => {
		await withClient(async ({ client, names }) => {
			await expect(
				client.transaction(
					async (tx) => {
						await tx.users.create({
							data: { id: 1, name: 'Alice' },
						});
						await Bun.sleep(20);
					},
					{ timeoutMs: 5 },
				),
			).rejects.toMatchObject({ code: 'TRANSACTION_TIMEOUT' });

			expect(await names()).toEqual([]);
		});
	});

	test('unsupported options still reject before the callback', async () => {
		await withClient(
			async ({ client }) => {
				let called = false;
				await expect(
					client.transaction(
						() => {
							called = true;
						},
						{ readOnly: true },
					),
				).rejects.toMatchObject({
					code: 'TRANSACTION_UNSUPPORTED_OPTION',
				});
				expect(called).toBe(false);
				await client.transaction((tx) => tx.users.count());
			},
			{ transaction: { unsupportedOptions: 'throw' } },
		);
	});

	test('a failed relation write leaves no parent row', async () => {
		await withClient(async ({ client, names }) => {
			await expect(
				client.users.create({
					data: {
						id: 1,
						name: 'Alice',
						posts: { connect: { id: 99 } },
					},
				}),
			).rejects.toThrow();

			expect(await names()).toEqual([]);
		});
	});
});
