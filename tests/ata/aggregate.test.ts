import { describe, expect, test } from 'bun:test';

import { defineRelations, getTableColumns } from 'drizzle-orm';
import {
	bigint,
	boolean,
	integer,
	numeric,
	pgTable,
	serial,
	text,
	timestamp,
	varchar,
} from 'drizzle-orm/pg-core';

import { better } from '../../src';
import { ata } from '../../src/plugins/ata';
import {
	createAggregateArgsSchema,
	createCountArgsSchema,
	createGroupByArgsSchema,
} from '../../src/plugins/ata/shared/aggregate';
import { createExistsArgsSchema } from '../../src/plugins/ata/shared/query';
import { createAtaSchemasRegistry } from '../../src/plugins/ata/shared/registry';
import { createTestContext } from '../core/setup';

// `aggregate`, `groupBy`, and `count({ select })` arguments, as JSON Schema.
// An operator lists only the columns it can read, so the cases that matter are
// the refusals: an operator on a column it cannot read, a column that is not
// on the table, a `by` that names nothing or names an operator.

const sales = pgTable('ata_aggregate_sales', {
	// A real column spelled like an operator: it cannot be grouped by.
	count: integer('count'),
	flags: text('flags').array(),
	id: serial('id').primaryKey(),
	paidAt: timestamp('paid_at'),
	qty: integer('qty').notNull(),
	region: varchar('region', { length: 40 }).notNull(),
	total: numeric('total').notNull(),
	volume: bigint('volume', { mode: 'bigint' }),
	paid: boolean('paid').notNull(),
});

const columns = getTableColumns(sales);
const relations: string[] = [];
const registry = createAtaSchemasRegistry(defineRelations({ sales }));

const aggregate = (args: unknown) =>
	registry.getAggregateArgs('sales').validate(args).valid;
const groupBy = (args: unknown) =>
	registry.getGroupByArgs('sales').validate(args).valid;
const count = (args: unknown) =>
	registry.getCountArgs('sales').validate(args).valid;

describe('aggregate args', () => {
	test('an empty argument object', () => {
		expect(aggregate({})).toBe(true);
	});

	test('sum and avg take numeric columns only', () => {
		expect(
			aggregate({
				avg: { qty: true, total: true },
				sum: { count: true, qty: true, total: true, volume: true },
			}),
		).toBe(true);
		for (const column of ['region', 'paidAt', 'flags', 'paid', 'nope']) {
			expect(aggregate({ sum: { [column]: true } })).toBe(false);
			expect(aggregate({ avg: { [column]: true } })).toBe(false);
		}
	});

	test('min and max take numeric, date, and text columns', () => {
		expect(
			aggregate({
				max: { paidAt: true, qty: true, region: true, total: true },
				min: { paidAt: true, region: true, volume: true },
			}),
		).toBe(true);
		for (const column of ['flags', 'paid', 'nope']) {
			expect(aggregate({ min: { [column]: true } })).toBe(false);
			expect(aggregate({ max: { [column]: true } })).toBe(false);
		}
	});

	test('an operator selection holds booleans', () => {
		expect(aggregate({ sum: { qty: false } })).toBe(true);
		expect(aggregate({ sum: { qty: 1 } })).toBe(false);
		expect(aggregate({ sum: true })).toBe(false);
	});

	test('count takes true, all, columns, and distinct', () => {
		expect(aggregate({ count: true })).toBe(true);
		expect(
			aggregate({
				count: { all: true, flags: true, region: 'distinct' },
			}),
		).toBe(true);
		expect(aggregate({ count: { region: 'all' } })).toBe(false);
		expect(aggregate({ count: { all: 'distinct' } })).toBe(false);
		expect(aggregate({ count: { nope: true } })).toBe(false);
		expect(aggregate({ count: 3 })).toBe(false);
	});

	test('the read arguments that narrow the rows', () => {
		expect(
			aggregate({
				count: true,
				cursor: { id: 1 },
				orderBy: [{ id: 'asc' }],
				skip: 1,
				take: 2,
				where: { qty: { gt: 1 } },
			}),
		).toBe(true);
		expect(aggregate({ orderBy: { id: 'up' } })).toBe(false);
		expect(aggregate({ where: { nope: 1 } })).toBe(false);
		expect(aggregate({ cursor: { nope: 1 } })).toBe(false);
		expect(aggregate({ skip: -1 })).toBe(false);
		expect(aggregate({ take: 1.5 })).toBe(false);
	});

	test('arguments that are not the operation"s are refused', () => {
		expect(aggregate({ select: { id: true } })).toBe(false);
		expect(aggregate({ by: 'region' })).toBe(false);
		expect(aggregate({ having: { count: 1 } })).toBe(false);
		expect(aggregate({ nope: true })).toBe(false);
	});

	test('meta, comment, and validate', () => {
		expect(
			aggregate({
				comment: 'report',
				meta: { source: 'test' },
				validate: true,
			}),
		).toBe(true);
		expect(aggregate({ comment: 7 })).toBe(false);
		expect(aggregate({ validate: 'yes' })).toBe(false);
	});

	test('it is a plain JSON Schema, reachable from the model', () => {
		const entry = registry.get('sales');
		expect(entry?.schemas.aggregate.schema).toEqual(
			createAggregateArgsSchema(columns, relations, undefined),
		);
		expect(entry?.schemas.groupBy.schema).toEqual(
			createGroupByArgsSchema(columns, relations),
		);
	});
});

describe('groupBy args', () => {
	test('by takes one column or a list of them', () => {
		expect(groupBy({ by: 'region' })).toBe(true);
		expect(groupBy({ by: ['region', 'qty'] })).toBe(true);
		expect(groupBy({ by: 'paidAt' })).toBe(true);
	});

	test('by is required, non-empty, and names grouped columns', () => {
		expect(groupBy({})).toBe(false);
		expect(groupBy({ by: [] })).toBe(false);
		expect(groupBy({ by: 'nope' })).toBe(false);
		expect(groupBy({ by: ['region', 'nope'] })).toBe(false);
		expect(groupBy({ by: 7 })).toBe(false);
	});

	test('by refuses a column named like an operator', () => {
		expect(groupBy({ by: 'count' })).toBe(false);
		expect(groupBy({ by: ['region', 'count'] })).toBe(false);
		for (const name of ['sum', 'avg', 'min', 'max'])
			expect(groupBy({ by: name })).toBe(false);
	});

	test('it takes the same operators as aggregate', () => {
		expect(
			groupBy({
				avg: { total: true },
				by: 'region',
				count: { all: true, paidAt: 'distinct' },
				max: { paidAt: true },
				min: { region: true },
				sum: { qty: true },
			}),
		).toBe(true);
		expect(groupBy({ by: 'region', sum: { region: true } })).toBe(false);
		expect(groupBy({ by: 'region', max: { flags: true } })).toBe(false);
		expect(groupBy({ by: 'region', count: { nope: true } })).toBe(false);
	});

	test('where, take, and skip; take and skip count groups', () => {
		expect(
			groupBy({
				by: 'region',
				skip: 0,
				take: 5,
				where: { qty: { gte: 1 } },
			}),
		).toBe(true);
		expect(groupBy({ by: 'region', take: -1 })).toBe(false);
		expect(groupBy({ by: 'region', skip: -1 })).toBe(false);
		expect(groupBy({ by: 'region', take: 1.5 })).toBe(false);
		expect(groupBy({ by: 'region', where: { nope: 1 } })).toBe(false);
	});

	test('it does not take row arguments', () => {
		expect(groupBy({ by: 'region', cursor: { id: 1 } })).toBe(false);
		expect(groupBy({ by: 'region', select: { id: true } })).toBe(false);
		expect(groupBy({ by: 'region', include: {} })).toBe(false);
	});

	test('meta, comment, and validate', () => {
		expect(
			groupBy({
				by: 'region',
				comment: 'report',
				meta: { source: 'test' },
				validate: false,
			}),
		).toBe(true);
	});

	test('having filters COUNT(*), grouped columns, and aggregates', () => {
		const valid = [
			{ count: 3 },
			{ count: null },
			{ count: { gte: 1, lt: 10 } },
			{ count: { in: [1, 2], not: { equals: 2 } } },
			{ region: 'north' },
			{ region: { in: ['north', 'south'] } },
			{ region: { in: ['north', 'south'], count: { gt: 1 } } },
			{ qty: { sum: { gt: 100 } } },
			{ total: { avg: { lte: '12.50' }, sum: { gt: 1 } } },
			{ volume: { sum: { gt: 10n } } },
			{ paidAt: { max: { gt: new Date(0) }, min: null } },
			{ region: { count: { gt: 1 }, max: { equals: 'z' } } },
			{ AND: [{ count: 1 }, { qty: { sum: 3 } }] },
			{ AND: { count: 1 } },
			{ NOT: { OR: [{ count: 1 }, { count: 2 }] } },
		];
		for (const having of valid)
			expect(groupBy({ by: 'region', having })).toBe(true);
	});

	test('having refuses bad operators, values, and columns', () => {
		const invalid = [
			{ count: 'many' },
			{ count: { gt: 'x' } },
			{ count: { foo: 1 } },
			{ count: { in: 3 } },
			{ region: { sum: { gt: 1 } } },
			{ region: { avg: { gt: 1 } } },
			{ flags: { min: { gt: 1 } } },
			{ paidAt: { sum: { gt: 1 } } },
			{ qty: { sum: { gt: true } } },
			{ qty: { sum: { foo: 1 } } },
			{ qty: { median: { gt: 1 } } },
			{ qty: { sum: { gt: 1 }, foo: 1 } },
			{ nope: 1 },
			{ count: 1, nope: { count: 1 } },
			{ AND: [{ count: 'x' }] },
			// `count` is a real column here; the operator owns the name.
			{ count: { sum: { gt: 1 } } },
		];
		for (const having of invalid)
			expect(groupBy({ by: 'region', having })).toBe(false);
	});

	test('orderBy takes grouped columns and aggregates', () => {
		const valid = [
			{ region: 'asc' },
			[
				{ count: 'desc' },
				{ region: { direction: 'asc', nulls: 'last' } },
			],
			{ sum: { qty: 'asc' } },
			{ count: { region: 'desc' } },
			{ count: { direction: 'asc' } },
			{ max: { paidAt: 'desc', region: 'asc' } },
			{ avg: { total: { direction: 'desc' } }, min: { volume: 'asc' } },
		];
		for (const orderBy of valid)
			expect(groupBy({ by: 'region', orderBy })).toBe(true);
	});

	test('orderBy refuses bad directions and unreadable columns', () => {
		const invalid = [
			{ region: 'up' },
			{ count: 'up' },
			{ nope: 'asc' },
			{ sum: { region: 'asc' } },
			{ avg: { paidAt: 'asc' } },
			{ min: { flags: 'asc' } },
			{ sum: 'asc' },
			{ count: { nope: 'asc' } },
			[{ region: 'asc' }, { count: { region: 'sideways' } }],
		];
		for (const orderBy of invalid)
			expect(groupBy({ by: 'region', orderBy })).toBe(false);
	});
});

describe('count args', () => {
	test('select takes all, columns, and distinct', () => {
		expect(count({ select: { all: true } })).toBe(true);
		expect(
			count({
				select: { all: true, flags: true, region: 'distinct' },
				where: { qty: { gt: 1 } },
			}),
		).toBe(true);
		expect(count({})).toBe(true);
	});

	test('select refuses bad values and columns', () => {
		expect(count({ select: true })).toBe(false);
		expect(count({ select: { nope: true } })).toBe(false);
		expect(count({ select: { region: 'all' } })).toBe(false);
		expect(count({ select: { all: 'distinct' } })).toBe(false);
	});

	test('exists keeps its filter-only arguments', () => {
		const exists = (args: unknown) =>
			registry.getExistsArgs('sales').validate(args).valid;

		expect(exists({ where: { qty: { gt: 1 } } })).toBe(true);
		expect(exists({ select: { all: true } })).toBe(false);
		expect(registry.get('sales')?.schemas.exists.schema).toEqual(
			createExistsArgsSchema(columns, relations),
		);
		expect(registry.get('sales')?.schemas.count.schema).toEqual(
			createCountArgsSchema(columns, relations),
		);
	});
});

describe('the hooks', () => {
	const plugin = ata();
	const hooks = plugin.hooks as Record<string, (ctx: unknown) => unknown>;
	const schema = defineRelations({ sales });
	const context = (over: Record<string, unknown>) => ({
		args: {},
		kind: 'aggregate',
		model: { columns: {}, dbName: 'sales', name: 'sales' },
		schema,
		table: 'sales',
		...over,
	});

	test('every operation takes a per-call validate flag', () => {
		const args = plugin.operationArgs as Record<string, unknown>;
		for (const op of ['aggregate', 'groupBy'])
			expect(args[op]).toHaveProperty('validate');
	});

	test('aggregate and groupBy are not validated unless asked for', () => {
		expect(() =>
			hooks.beforeQuery(context({ args: { sum: { region: true } } })),
		).not.toThrow();
		expect(() =>
			hooks.beforeQuery(context({ args: { by: [] }, kind: 'groupBy' })),
		).not.toThrow();
	});

	test('a per-call validate: true checks the arguments', () => {
		expect(() =>
			hooks.beforeQuery(
				context({ args: { sum: { region: true }, validate: true } }),
			),
		).toThrow('aggregate args');
		expect(() =>
			hooks.beforeQuery(
				context({
					args: { by: [], validate: true },
					kind: 'groupBy',
				}),
			),
		).toThrow('groupBy args');
		expect(() =>
			hooks.beforeQuery(
				context({
					args: { by: 'region', count: true, validate: true },
					kind: 'groupBy',
				}),
			),
		).not.toThrow();
	});

	test('validate options switch each operation on', () => {
		const strict = ata({ validate: { aggregate: true, groupBy: true } });
		const strictHooks = strict.hooks as Record<
			string,
			(ctx: unknown) => unknown
		>;

		expect(() =>
			strictHooks.beforeQuery(
				context({ args: { sum: { region: true } } }),
			),
		).toThrow('aggregate args');
		expect(() =>
			strictHooks.beforeQuery(
				context({ args: { by: 'nope' }, kind: 'groupBy' }),
			),
		).toThrow('groupBy args');
		expect(() =>
			strictHooks.beforeQuery(
				context({
					args: { sum: { region: true }, validate: false },
				}),
			),
		).not.toThrow();
	});

	test('the generic query option switches them on too', () => {
		const queries = ata({ validate: { query: true } }).hooks as Record<
			string,
			(ctx: unknown) => unknown
		>;

		expect(() =>
			queries.beforeQuery(context({ args: { by: [] }, kind: 'groupBy' })),
		).toThrow('groupBy args');
	});

	test('their results are not treated as rows', () => {
		const validating = ata({ validate: { result: true } }).hooks as Record<
			string,
			(ctx: unknown) => unknown
		>;

		expect(() =>
			validating.afterQuery(
				context({ result: { count: 3, sum: { qty: 9 } } }),
			),
		).not.toThrow();
		expect(() =>
			validating.afterQuery(
				context({
					kind: 'groupBy',
					result: [{ count: 3, region: 'north' }],
				}),
			),
		).not.toThrow();
		expect(() =>
			validating.afterQuery(
				context({ kind: 'count', result: { all: 3, region: 2 } }),
			),
		).not.toThrow();
	});
});

describe('runtime integration', () => {
	const run = async (
		body: (client: ReturnType<typeof createClient>) => Promise<void>,
	) => {
		const base = createTestContext();
		try {
			await body(createClient(base));
		} finally {
			base.close();
		}
	};
	const createClient = (base: ReturnType<typeof createTestContext>) =>
		better(base.raw, {
			plugins: [
				ata({
					validate: { aggregate: true, count: true, groupBy: true },
				}),
			],
		});

	test('valid aggregate, groupBy, and count select calls run', async () => {
		await run(async (client) => {
			const stats = await client.users.aggregate({
				avg: { age: true },
				count: { all: true, name: 'distinct' },
				max: { name: true },
				min: { age: true },
				sum: { age: true },
				where: { active: true },
			});
			expect(stats.count).toEqual({ all: 3, name: 3 });
			expect(stats.sum.age).toBeGreaterThan(0);

			const groups = await client.users.groupBy({
				by: ['active'],
				count: true,
				having: { count: { gte: 1 } },
				orderBy: { active: 'asc' },
				sum: { age: true },
			});
			expect(groups.map((group) => group.active)).toEqual([false, true]);

			expect(
				await client.users.count({
					select: { all: true, name: 'distinct' },
					where: { active: true },
				}),
			).toEqual({ all: 3, name: 3 });
		});
	});

	test('invalid calls are refused by the plugin', async () => {
		await run(async (client) => {
			await expect(
				Promise.resolve(
					client.users.aggregate({ sum: { name: true } } as never),
				),
			).rejects.toThrow('ata validation failed for aggregate args');
			await expect(
				Promise.resolve(
					client.users.aggregate({ min: { active: true } } as never),
				),
			).rejects.toThrow('aggregate args');
			await expect(
				Promise.resolve(
					client.users.aggregate({ count: { nope: true } } as never),
				),
			).rejects.toThrow('aggregate args');
			await expect(
				Promise.resolve(client.users.groupBy({ by: [] } as never)),
			).rejects.toThrow('groupBy args');
			await expect(
				Promise.resolve(
					client.users.groupBy({
						by: 'active',
						having: { count: { gt: 'x' } },
					} as never),
				),
			).rejects.toThrow('groupBy args');
			await expect(
				Promise.resolve(
					client.users.groupBy({
						by: 'active',
						having: { name: { sum: { gt: 1 } } },
					} as never),
				),
			).rejects.toThrow('groupBy args');
			await expect(
				Promise.resolve(
					client.users.count({ select: { nope: true } } as never),
				),
			).rejects.toThrow('count args');
		});
	});

	test('a per-call validate: false skips the check', async () => {
		await run(async (client) => {
			const error = await Promise.resolve(
				client.users.aggregate({
					sum: { name: true },
					validate: false,
				} as never),
			).catch((caught: Error) => caught);

			// The plugin steps aside; the core refuses the operand itself.
			expect((error as Error).message).not.toContain('ata validation');
			expect((error as Error).message).toContain(
				'sum() is not supported',
			);

			const grouped = await Promise.resolve(
				client.users.groupBy({ by: [], validate: false } as never),
			).catch((caught: Error) => caught);
			expect((grouped as Error).message).not.toContain('ata validation');
			expect((grouped as Error).message).toContain('requires by');

			expect(
				await client.users.count({
					select: { all: true },
					validate: false,
				}),
			).toEqual({ all: 5 });
		});
	});
});
