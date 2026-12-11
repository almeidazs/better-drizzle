import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';

import { better } from 'better-drizzle';
import { defineRelations } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import {
	merge,
	recommended,
	rules,
	safe,
	strict,
} from '../../src/plugins/rules';
import { tenant } from '../../src/plugins/tenant';
import { createTestContext } from '../core/setup';

const accounts = sqliteTable('rule_accounts', {
	id: integer('id').primaryKey(),
	tenantId: text('tenant_id').notNull(),
	password: text('password').notNull(),
	name: text('name').notNull(),
});
const notes = sqliteTable('rule_notes', {
	id: integer('id').primaryKey(),
	accountId: integer('account_id').notNull(),
	tenantId: text('tenant_id').notNull(),
	secret: text('secret').notNull(),
});
const ruleRelations = defineRelations({ accounts, notes }, (r) => ({
	accounts: { notes: r.many.notes() },
	notes: {
		account: r.one.accounts({ from: r.notes.accountId, to: r.accounts.id }),
	},
}));

const createScopedRulesContext = (
	pluginOptions: Parameters<typeof rules>[0],
) => {
	const sqlite = new Database(':memory:');
	sqlite.exec(
		'CREATE TABLE rule_accounts (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, password TEXT NOT NULL, name TEXT NOT NULL); CREATE TABLE rule_notes (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, tenant_id TEXT NOT NULL, secret TEXT NOT NULL);',
	);
	sqlite.exec(
		"INSERT INTO rule_accounts VALUES (1, 'tenant-a', 'hash', 'Ada'); INSERT INTO rule_notes VALUES (1, 1, 'tenant-a', 'private');",
	);
	const client = better(
		drizzle({ client: sqlite, relations: ruleRelations }),
		{
			plugins: [tenant({ columns: 'tenantId' }), rules(pluginOptions)],
		},
	);
	return { client, close: () => sqlite.close() };
};

const createRulesContext = (pluginOptions: Parameters<typeof rules>[0]) => {
	const base = createTestContext();
	const client = better(base.raw, {
		plugins: [rules(pluginOptions)],
		raw: {
			allowUnsafe: true,
		},
	});

	return {
		...base,
		client,
	};
};

describe('better-drizzle/rules', () => {
	test('boolean rules normalize true to error', async () => {
		const ctx = createRulesContext({
			noRawUnsafe: true,
		});

		await expect(
			ctx.client.$rawUnsafe('select id from test_users'),
		).rejects.toThrow('rawUnsafe is not allowed.');

		ctx.close();
	});

	test('warn rules report without throwing', async () => {
		const violations: string[] = [];
		const ctx = createRulesContext({
			noRawUnsafe: 'warn',
			reporter: {
				warn(violation) {
					violations.push(violation.rule);
				},
			},
		});

		await expect(
			ctx.client.$rawUnsafe<{ id: number }>('select id from test_users'),
		).resolves.toEqual([
			{ id: 1 },
			{ id: 2 },
			{ id: 3 },
			{ id: 4 },
			{ id: 5 },
		]);
		expect(violations).toEqual(['noRawUnsafe']);

		ctx.close();
	});

	test('guards destructive writes without where', async () => {
		const ctx = createRulesContext({
			noUpdateManyWithoutWhere: true,
		});

		await expect(
			ctx.client.users.updateMany({
				data: { active: false },
			}),
		).rejects.toThrow('updateMany requires a where clause.');

		ctx.close();
	});

	test('treats empty where as violation when configured', async () => {
		const ctx = createRulesContext({
			noEmptyWhere: {
				level: 'error',
				operations: ['update'],
				treatEmptyAndOrAsEmpty: true,
				treatUndefinedAsEmpty: true,
			},
		});

		await expect(
			ctx.client.users.update({
				data: { active: false },
				where: {},
			}),
		).rejects.toThrow('The where clause is empty.');

		ctx.close();
	});

	test('enforces maxLimit and orderBy for pagination', async () => {
		const ctx = createRulesContext({
			maxLimit: {
				level: 'error',
				value: 1,
			},
			requireOrderByForPagination: true,
		});

		await expect(
			Promise.resolve(
				ctx.client.users.findMany({
					limit: 2,
				}),
			),
		).rejects.toThrow('The requested limit 2 exceeds the maximum 1.');

		await expect(
			Promise.resolve(
				ctx.client.users.paginate({
					limit: 1,
				}),
			),
		).rejects.toThrow('paginate requires orderBy.');

		ctx.close();
	});

	test('checks cursor lock prerequisites', async () => {
		const ctx = createRulesContext({
			requireLimitForSkipLocked: true,
			requireOrderByForSkipLocked: true,
			noInvalidLockCombination: true,
			requireTransactionForLock: true,
		});

		await expect(
			Promise.resolve(
				ctx.client.users.findMany({
					lock: {
						mode: 'forUpdate',
						skipLocked: true,
					},
					orderBy: {
						id: 'asc',
					},
				}),
			),
		).rejects.toThrow('Row locks require an active transaction.');

		await expect(
			Promise.resolve(
				ctx.client.transaction((tx) =>
					tx.users.findMany({
						lock: {
							mode: 'forUpdate',
							noWait: true,
							skipLocked: true,
						},
						orderBy: {
							id: 'asc',
						},
					}),
				),
			),
		).rejects.toThrow('skipLocked and noWait cannot be used together.');

		await expect(
			Promise.resolve(
				ctx.client.transaction((tx) =>
					tx.users.findMany({
						lock: {
							mode: 'forUpdate',
							skipLocked: true,
						},
					}),
				),
			),
		).rejects.toThrow('skipLocked requires orderBy.');

		ctx.close();
	});

	test('enforces include limits', async () => {
		const ctx = createRulesContext({
			maxIncludeDepth: {
				level: 'error',
				value: 1,
			},
			maxIncludeRelations: {
				level: 'error',
				value: 1,
			},
		});

		await expect(
			Promise.resolve(
				ctx.client.users.findMany({
					include: {
						posts: {
							with: {
								comments: true,
							},
						},
					},
				}),
			),
		).rejects.toThrow('include depth 2 exceeds the maximum 1.');

		await expect(
			Promise.resolve(
				ctx.client.posts.findMany({
					include: {
						author: true,
						comments: true,
					},
				}),
			),
		).rejects.toThrow('include relation count 2 exceeds the maximum 1.');

		ctx.close();
	});

	test('requires a query comment', async () => {
		const ctx = createRulesContext({
			requireQueryComment: { level: 'error', minLength: 5 },
		});

		await expect(
			Promise.resolve(ctx.client.posts.findMany()),
		).rejects.toThrow('Queries require a comment.');
		await expect(
			Promise.resolve(ctx.client.posts.findMany({ comment: 'ab' })),
		).rejects.toThrow('Queries require a comment.');
		await expect(
			Promise.resolve(
				ctx.client.posts.findMany({ comment: 'posts.list' }),
			),
		).resolves.toBeDefined();

		ctx.close();
	});

	test('the client comment default satisfies requireQueryComment', async () => {
		const base = createTestContext();
		const client = better(base.raw, {
			comment: 'app=test',
			plugins: [rules({ requireQueryComment: 'error' })],
		});

		await expect(
			Promise.resolve(client.posts.findMany()),
		).resolves.toBeDefined();

		base.close();
	});

	test('validates raw comment and timeout', async () => {
		const ctx = createRulesContext({
			requireRawComment: {
				level: 'error',
				minLength: 5,
			},
			requireRawTimeout: {
				level: 'error',
				maxTimeoutMs: 10,
			},
		});

		await expect(
			ctx.client.$rawUnsafe('select id from test_users', [], {
				timeoutMs: 5,
			}),
		).rejects.toThrow('Raw queries require a comment.');

		await expect(
			ctx.client.$rawUnsafe('select id from test_users', [], {
				comment: 'valid-comment',
				timeoutMs: 20,
			}),
		).rejects.toThrow('Raw timeout 20ms exceeds the maximum 10ms.');

		ctx.close();
	});

	test('blocks raw mutations outside transactions when configured', async () => {
		const ctx = createRulesContext({
			noRawMutation: true,
			noRawWithoutTransaction: {
				level: 'error',
				onlyMutations: true,
			},
		});

		await expect(
			ctx.client.$rawUnsafe('update test_users set active = 1'),
		).rejects.toThrow('Raw mutation queries are not allowed.');

		ctx.close();
	});

	test('raw rules also cover $executeRaw', async () => {
		const ctx = createRulesContext({ noRawMutation: true });

		await expect(
			ctx.client.$executeRaw`update test_users set active = 1`,
		).rejects.toThrow('Raw mutation queries are not allowed.');

		ctx.close();
	});

	test('detects mutations after comments, in CTEs, and after allowed statements', async () => {
		const ctx = createRulesContext({
			noRawMutation: { allow: ['create extension'] },
		});
		for (const query of [
			'-- comment\nUPDATE test_users SET active = 0',
			'WITH changed AS (DELETE FROM test_users RETURNING id) SELECT id FROM changed',
			'SELECT id FROM test_users; DELETE FROM test_users',
			'CREATE extensionsomething test_users',
		]) {
			await expect(ctx.client.$rawUnsafe(query)).rejects.toThrow(
				'Raw mutation queries are not allowed.',
			);
		}
		await expect(
			ctx.client.$rawUnsafe(
				"SELECT 'DELETE FROM test_users' AS statement",
			),
		).resolves.toEqual([{ statement: 'DELETE FROM test_users' }]);
		await expect(
			ctx.client.$rawUnsafe('/* DELETE */ SELECT id FROM test_users'),
		).resolves.toHaveLength(5);
		ctx.close();
	});

	test('uses tenant scope and rejects empty write filters and batch overrides', async () => {
		const ctx = createScopedRulesContext({
			requireTenantContext: true,
			requireTenantOnUpdate: true,
			requireTenantOnDelete: true,
			noTenantColumnOverride: true,
			noSensitiveSelect: false,
		});
		const scoped = ctx.client.$tenant({ tenantId: 'tenant-a' });
		await expect(
			Promise.resolve(scoped.accounts.findMany({ select: { id: true } })),
		).resolves.toEqual([{ id: 1 }]);
		const spoofed = scoped.$withContext({ tenantId: 'tenant-b' });
		await expect(
			spoofed.accounts.createMany({
				data: [
					{
						id: 2,
						name: 'B',
						password: 'hash',
						tenantId: 'tenant-b',
					},
				],
			}),
		).rejects.toThrow('Overriding tenantId is not allowed.');
		await expect(
			scoped.accounts.updateMany({
				data: { name: 'Changed' },
				where: {},
			}),
		).rejects.toThrow('Update operations require tenant scoping.');
		await expect(scoped.accounts.deleteMany({ where: {} })).rejects.toThrow(
			'Delete operations require tenant scoping.',
		);
		await expect(
			scoped.accounts.createMany({
				data: [
					{
						id: 2,
						name: 'B',
						password: 'hash',
						tenantId: 'tenant-b',
					},
				],
			}),
		).rejects.toThrow('Overriding tenantId is not allowed.');
		ctx.close();
	});

	test('checks default, nested, filter, sort and cursor access to sensitive fields', async () => {
		const ctx = createScopedRulesContext({ noSensitiveSelect: true });
		const scoped = ctx.client.$tenant({ tenantId: 'tenant-a' });
		for (const query of [
			{},
			{ select: { password: true } },
			{ select: { id: true }, where: { password: 'hash' } },
			{ select: { id: true }, orderBy: { password: 'asc' } },
			{ select: { id: true }, cursor: { password: 'hash' } },
			{ select: { id: true }, include: { notes: true } },
			{
				select: { id: true },
				where: { notes: { some: { secret: 'private' } } },
			},
			{
				select: { id: true },
				include: { notes: { select: { secret: true } } },
			},
		]) {
			await expect(
				Promise.resolve(scoped.accounts.findMany(query as never)),
			).rejects.toThrow('sensitive field');
		}
		await expect(
			Promise.resolve(
				scoped.accounts.findMany({ select: { id: true, name: true } }),
			),
		).resolves.toEqual([{ id: 1, name: 'Ada' }]);
		await expect(
			Promise.resolve(
				scoped.accounts.findMany({
					select: { id: true },
					where: { notes: { some: { id: 1 } } },
				}),
			),
		).resolves.toEqual([{ id: 1 }]);
		ctx.close();
	});

	test('requires a reason for implicit sensitive access with opt-in', async () => {
		const ctx = createScopedRulesContext({
			noSensitiveSelect: { allowWithSensitive: true },
			requireExplicitSensitiveAccessReason: true,
		});
		const scoped = ctx.client.$tenant({ tenantId: 'tenant-a' });
		await expect(
			Promise.resolve(
				scoped.accounts.findMany({ withSensitive: true } as never),
			),
		).rejects.toThrow('Sensitive access requires an explicit reason.');
		ctx.close();
	});

	test('requires tenant context and protects tenant overrides', async () => {
		const ctx = createRulesContext({
			requireTenantContext: true,
			noTenantColumnOverride: true,
		});

		await expect(
			Promise.resolve(
				ctx.client.users.findMany({
					where: {
						id: 1,
					},
				}),
			),
		).rejects.toThrow('Tenant context "tenantId" is required.');

		const scoped = ctx.client.$withContext({
			tenantId: 'tenant-a',
		});

		await expect(
			scoped.users.create({
				data: {
					active: true,
					age: 99,
					email: 'tenant@example.com',
					id: 99,
					name: 'Tenant',
					tenantId: 'tenant-b',
				} as never,
			}),
		).rejects.toThrow('Overriding tenantId is not allowed.');

		ctx.close();
	});

	test('merge applies extends in order, then rules, skipping falsy entries', () => {
		const merged = merge({
			extends: [
				safe(),
				false,
				null,
				undefined,
				{ noRawMutation: 'warn' },
			],
			rules: { maxLimit: { value: 200 } },
		});

		expect(merged.noRawUnsafe).toBe('error');
		expect(merged.noRawMutation).toBe('warn');
		expect(merged.maxLimit).toEqual({ value: 200 });
		expect(merge({ extends: { noRawUnsafe: true } })).toEqual({
			noRawUnsafe: true,
		});
	});

	test('unsupported rules are silent no-ops', async () => {
		const ctx = createRulesContext({
			noDynamicPreparedShape: true,
			noPreparedNameConflict: true,
			requireUniqueWhereForConnect: true,
		});

		await expect(
			Promise.resolve(
				ctx.client.users.findMany({
					where: {
						id: 1,
					},
				}),
			),
		).resolves.toEqual([
			{
				active: true,
				age: 25,
				email: 'alice@example.com',
				id: 1,
				name: 'Alice',
			},
		]);

		ctx.close();
	});
});

describe('better-drizzle/rules aggregate and groupBy', () => {
	const groupArgs = {
		by: ['active'],
		count: true,
	} as const;

	test('requireWhereForAggregate flags aggregate and groupBy without where', async () => {
		const ctx = createRulesContext({ requireWhereForAggregate: true });

		await expect(
			Promise.resolve(ctx.client.users.aggregate({ count: true })),
		).rejects.toThrow('aggregate requires a where clause.');
		await expect(
			Promise.resolve(ctx.client.users.groupBy(groupArgs)),
		).rejects.toThrow('groupBy requires a where clause.');
		await expect(
			Promise.resolve(
				ctx.client.users.aggregate({
					count: true,
					where: { active: true },
				}),
			),
		).resolves.toEqual({ count: 3 });
		await expect(
			Promise.resolve(
				ctx.client.users.groupBy({ ...groupArgs, where: { age: 25 } }),
			),
		).resolves.toBeDefined();
		await expect(
			Promise.resolve(ctx.client.users.findMany()),
		).resolves.toHaveLength(5);

		ctx.close();
	});

	test('requireWhereForAggregate only reports a missing where, and warn does not throw', async () => {
		const violations: { path?: readonly string[]; rule: string }[] = [];
		const ctx = createRulesContext({
			onViolation: (violation) => {
				violations.push({ path: violation.path, rule: violation.rule });
			},
			requireWhereForAggregate: 'warn',
		});

		await expect(
			Promise.resolve(
				ctx.client.users.aggregate({ count: true, where: {} }),
			),
		).resolves.toEqual({ count: 5 });
		expect(violations).toEqual([]);
		await expect(
			Promise.resolve(ctx.client.users.aggregate({ count: true })),
		).resolves.toEqual({ count: 5 });
		expect(violations).toEqual([
			{ path: ['where'], rule: 'requireWhereForAggregate' },
		]);

		ctx.close();
	});

	test('requireWhereForAggregate respects model scopes', async () => {
		const ctx = createRulesContext({
			requireWhereForAggregate: { ignoreModels: ['posts'] },
		});

		await expect(
			Promise.resolve(ctx.client.posts.aggregate({ count: true })),
		).resolves.toBeDefined();
		await expect(
			Promise.resolve(ctx.client.users.aggregate({ count: true })),
		).rejects.toThrow('aggregate requires a where clause.');

		const only = createRulesContext({
			requireWhereForAggregate: { models: ['posts'] },
		});

		await expect(
			Promise.resolve(only.client.users.aggregate({ count: true })),
		).resolves.toEqual({ count: 5 });
		await expect(
			Promise.resolve(only.client.posts.aggregate({ count: true })),
		).rejects.toThrow('aggregate requires a where clause.');

		ctx.close();
		only.close();
	});

	test('requireLimitForGroupBy requires take on groupBy only', async () => {
		const ctx = createRulesContext({ requireLimitForGroupBy: true });

		await expect(
			Promise.resolve(ctx.client.users.groupBy(groupArgs)),
		).rejects.toThrow('groupBy requires an explicit take.');
		await expect(
			Promise.resolve(
				ctx.client.users.groupBy({
					...groupArgs,
					orderBy: { active: 'asc' },
					take: 10,
				}),
			),
		).resolves.toHaveLength(2);
		await expect(
			Promise.resolve(ctx.client.users.aggregate({ count: true })),
		).resolves.toEqual({ count: 5 });
		await expect(
			Promise.resolve(ctx.client.users.findMany()),
		).resolves.toHaveLength(5);

		const scoped = createRulesContext({
			requireLimitForGroupBy: { ignoreModels: ['users'] },
		});

		await expect(
			Promise.resolve(scoped.client.users.groupBy(groupArgs)),
		).resolves.toHaveLength(2);
		await expect(
			Promise.resolve(
				scoped.client.posts.groupBy({ by: ['published'], count: true }),
			),
		).rejects.toThrow('groupBy requires an explicit take.');

		ctx.close();
		scoped.close();
	});

	test('maxGroupByLimit rejects a take above the value', async () => {
		const ctx = createRulesContext({
			maxGroupByLimit: { value: 1 },
		});
		const grouped = (take: number) =>
			Promise.resolve(
				ctx.client.users.groupBy({
					...groupArgs,
					orderBy: { active: 'asc' },
					take,
				}),
			);

		await expect(grouped(2)).rejects.toThrow(
			'The requested groupBy take 2 exceeds the maximum 1.',
		);
		await expect(grouped(1)).resolves.toHaveLength(1);
		await expect(
			Promise.resolve(ctx.client.users.groupBy(groupArgs)),
		).resolves.toHaveLength(2);
		await expect(
			Promise.resolve(ctx.client.users.findMany({ limit: 5 })),
		).resolves.toHaveLength(5);

		const scoped = createRulesContext({
			maxGroupByLimit: { ignoreModels: ['users'], value: 1 },
		});

		await expect(
			Promise.resolve(
				scoped.client.users.groupBy({
					...groupArgs,
					orderBy: { active: 'asc' },
					take: 2,
				}),
			),
		).resolves.toHaveLength(2);

		ctx.close();
		scoped.close();
	});

	test('requireOrderByForGroupByLimit reports take or skip without orderBy', async () => {
		const ctx = createRulesContext({
			requireOrderByForGroupByLimit: true,
		});

		await expect(
			Promise.resolve(
				ctx.client.users.groupBy({ ...groupArgs, take: 1 }),
			),
		).rejects.toThrow('groupBy with take or skip requires orderBy.');
		await expect(
			Promise.resolve(
				ctx.client.users.groupBy({ ...groupArgs, skip: 1 }),
			),
		).rejects.toThrow('groupBy with take or skip requires orderBy.');
		await expect(
			Promise.resolve(
				ctx.client.users.groupBy({
					...groupArgs,
					orderBy: [],
					take: 1,
				}),
			),
		).rejects.toThrow('groupBy with take or skip requires orderBy.');
		await expect(
			Promise.resolve(
				ctx.client.users.groupBy({
					...groupArgs,
					orderBy: { active: 'asc' },
					skip: 1,
					take: 1,
				}),
			),
		).resolves.toHaveLength(1);
		await expect(
			Promise.resolve(ctx.client.users.groupBy(groupArgs)),
		).resolves.toHaveLength(2);

		ctx.close();
	});

	test('requireOrderByForGroupByLimit warn reports before the runtime error', async () => {
		const violations: string[] = [];
		const ctx = createRulesContext({
			reporter: { warn: (violation) => violations.push(violation.rule) },
			requireOrderByForGroupByLimit: 'warn',
		});

		await expect(
			Promise.resolve(
				ctx.client.users.groupBy({ ...groupArgs, take: 1 }),
			),
		).rejects.toThrow('groupBy with take or skip requires orderBy');
		expect(violations).toEqual(['requireOrderByForGroupByLimit']);

		ctx.close();
	});

	test('requireOrderByForGroupByLimit respects model scopes', async () => {
		const violations: string[] = [];
		const scoped = createRulesContext({
			onViolation: (violation) => {
				violations.push(`${violation.model}:${violation.rule}`);
			},
			requireOrderByForGroupByLimit: { models: ['posts'] },
			throwOnError: false,
		});

		await Promise.resolve(
			scoped.client.users.groupBy({ ...groupArgs, take: 1 }),
		).catch(() => undefined);
		await Promise.resolve(
			scoped.client.posts.groupBy({
				by: ['published'],
				count: true,
				take: 1,
			}),
		).catch(() => undefined);
		expect(violations).toEqual(['posts:requireOrderByForGroupByLimit']);

		scoped.close();
	});

	test('maxLimit and requireExplicitLimit apply to groupBy only when listed', async () => {
		const orderBy = { active: 'asc' } as const;
		const defaults = createRulesContext({
			maxLimit: { value: 1 },
			requireExplicitLimit: true,
		});

		await expect(
			Promise.resolve(
				defaults.client.users.groupBy({
					...groupArgs,
					orderBy,
					take: 2,
				}),
			),
		).resolves.toHaveLength(2);
		await expect(
			Promise.resolve(defaults.client.users.groupBy(groupArgs)),
		).resolves.toHaveLength(2);

		const listed = createRulesContext({
			maxLimit: { applyTo: ['groupBy'], value: 1 },
			requireExplicitLimit: { operations: ['groupBy'] },
		});

		await expect(
			Promise.resolve(
				listed.client.users.groupBy({ ...groupArgs, orderBy, take: 2 }),
			),
		).rejects.toThrow('The requested limit 2 exceeds the maximum 1.');
		await expect(
			Promise.resolve(listed.client.users.groupBy(groupArgs)),
		).rejects.toThrow('This operation requires an explicit limit.');
		await expect(
			Promise.resolve(
				listed.client.users.groupBy({ ...groupArgs, orderBy, take: 1 }),
			),
		).resolves.toHaveLength(1);
		await expect(
			Promise.resolve(listed.client.users.findMany({ take: 3 })),
		).resolves.toHaveLength(3);

		defaults.close();
		listed.close();
	});

	test('requireOrderByForLimit also covers groupBy take', async () => {
		const ctx = createRulesContext({ requireOrderByForLimit: true });

		await expect(
			Promise.resolve(
				ctx.client.users.groupBy({ ...groupArgs, take: 1 }),
			),
		).rejects.toThrow('Using limit without orderBy is not allowed.');

		ctx.close();
	});

	test('presets set the aggregate rules', async () => {
		expect(safe().maxGroupByLimit).toEqual({ level: 'warn', value: 1000 });
		expect(safe().requireOrderByForGroupByLimit).toBe('error');
		expect(safe().requireWhereForAggregate).toBeUndefined();
		expect(safe().requireLimitForGroupBy).toBeUndefined();
		expect(recommended().requireOrderByForGroupByLimit).toBe('error');
		expect(recommended().requireWhereForAggregate).toBeUndefined();
		expect(strict().requireWhereForAggregate).toBe('warn');
		expect(strict().requireLimitForGroupBy).toBe('warn');
		expect(strict().maxGroupByLimit).toEqual({
			level: 'error',
			value: 1000,
		});
		expect(strict().requireOrderByForGroupByLimit).toBe('error');

		const aggregateRules = [
			'maxGroupByLimit',
			'requireLimitForGroupBy',
			'requireOrderByForGroupByLimit',
			'requireWhereForAggregate',
		];
		const collect = (preset: Parameters<typeof rules>[0]) => {
			const seen: string[] = [];
			const ctx = createRulesContext({
				...preset,
				onViolation: (violation) => {
					if (aggregateRules.includes(violation.rule))
						seen.push(violation.rule);
				},
				requireTenantContext: false,
				throwOnError: false,
			});
			return { ctx, seen };
		};

		const base = collect(safe());
		await Promise.resolve(
			base.ctx.client.users.groupBy({ ...groupArgs, take: 5000 }),
		).catch(() => undefined);
		expect(base.seen).toEqual([
			'maxGroupByLimit',
			'requireOrderByForGroupByLimit',
		]);
		base.ctx.close();

		const strictRun = collect(strict());
		await Promise.resolve(
			strictRun.ctx.client.users.groupBy(groupArgs),
		).catch(() => undefined);
		expect(strictRun.seen).toEqual([
			'requireWhereForAggregate',
			'requireLimitForGroupBy',
		]);
		strictRun.ctx.close();

		const throwing = createRulesContext(safe());
		await expect(
			Promise.resolve(
				throwing.client.users.groupBy({ ...groupArgs, take: 1 }),
			),
		).rejects.toThrow('groupBy with take or skip requires orderBy.');
		await expect(
			Promise.resolve(throwing.client.users.aggregate({ count: true })),
		).resolves.toEqual({ count: 5 });
		throwing.close();
	});

	test('noSensitiveSelect covers aggregate operators, by, having and orderBy', async () => {
		const ctx = createScopedRulesContext({ noSensitiveSelect: true });
		const scoped = ctx.client.$tenant({ tenantId: 'tenant-a' });

		for (const query of [
			{ max: { password: true } },
			{ min: { secret: true } },
			{ count: { password: 'distinct' } },
			{ avg: { token: true } },
			{ count: true, where: { password: 'hash' } },
		]) {
			await expect(
				Promise.resolve(scoped.accounts.aggregate(query as never)),
			).rejects.toThrow('sensitive field');
		}
		for (const query of [
			{ by: ['password'], count: true },
			{ by: 'password', count: true },
			{ by: ['name', 'password'], count: true },
			{ by: ['name'], min: { password: true } },
			{ by: ['name'], having: { password: { min: { gt: 'a' } } } },
			{ by: ['name'], having: { password: 'hash' } },
			{
				by: ['name'],
				orderBy: { max: { password: 'asc' } },
				take: 1,
			},
		]) {
			await expect(
				Promise.resolve(scoped.accounts.groupBy(query as never)),
			).rejects.toThrow('sensitive field');
		}

		await expect(
			Promise.resolve(
				scoped.accounts.groupBy({
					by: ['name'],
					count: true,
					having: { count: { gte: 1 } },
					max: { id: true },
					orderBy: { name: 'asc' },
				}),
			),
		).resolves.toEqual([{ count: 1, max: { id: 1 }, name: 'Ada' }]);
		await expect(
			Promise.resolve(
				scoped.accounts.aggregate({ count: true, max: { id: true } }),
			),
		).resolves.toEqual({ count: 1, max: { id: 1 } });

		ctx.close();
	});

	test('sensitive aggregate access honors withSensitive and the reason rule', async () => {
		const ctx = createScopedRulesContext({
			noSensitiveSelect: { allowWithSensitive: true },
			requireExplicitSensitiveAccessReason: true,
		});
		const scoped = ctx.client.$tenant({ tenantId: 'tenant-a' });

		await expect(
			Promise.resolve(
				scoped.accounts.aggregate({
					max: { password: true },
					withSensitive: true,
				} as never),
			),
		).rejects.toThrow('Sensitive access requires an explicit reason.');
		await expect(
			Promise.resolve(
				scoped.accounts.aggregate({
					max: { password: true },
					reason: 'audit',
					withSensitive: true,
				} as never),
			),
		).resolves.toEqual({ max: { password: 'hash' } });

		ctx.close();
	});
});
