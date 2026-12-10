import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { param } from '../../../src';

// Shared aggregate/groupBy scenarios. Each dialect file creates `agg_orders`
// and `agg_customers` with the columns below and passes a better client.
//
// orders: id, customerId, country, status ('paid' | 'pending'),
//   total (decimal string), quantity (int), weight (float, nullable),
//   views (bigint mode bigint), createdAt (Date), note (text, nullable),
//   paid (boolean)

type Db = Record<string, Record<string, (...args: unknown[]) => unknown>>;

export type AggregateConnection = {
	close: () => Promise<void> | void;
	db: Db;
	reset: () => Promise<void>;
};

const BIG = 9_007_199_254_740_993n;

export const CUSTOMERS = [
	{ id: 1, name: 'Ann' },
	{ id: 2, name: 'Ben' },
	{ id: 3, name: 'Cid' },
];

export const ORDERS = [
	{
		country: 'BR',
		createdAt: new Date('2024-01-01T00:00:00.000Z'),
		customerId: 1,
		id: 1,
		note: 'a',
		paid: true,
		quantity: 1,
		status: 'paid',
		total: '10.50',
		views: BIG,
		weight: 1.5,
	},
	{
		country: 'BR',
		createdAt: new Date('2024-02-01T00:00:00.000Z'),
		customerId: 1,
		id: 2,
		note: null,
		paid: true,
		quantity: 2,
		status: 'paid',
		total: '20.25',
		views: 10n,
		weight: null,
	},
	{
		country: 'US',
		createdAt: new Date('2024-03-01T00:00:00.000Z'),
		customerId: 2,
		id: 3,
		note: 'b',
		paid: false,
		quantity: 3,
		status: 'pending',
		total: '30.00',
		views: 20n,
		weight: 2.5,
	},
	{
		country: 'US',
		createdAt: new Date('2024-04-01T00:00:00.000Z'),
		customerId: 2,
		id: 4,
		note: null,
		paid: true,
		quantity: 4,
		status: 'paid',
		total: '40.75',
		views: 30n,
		weight: null,
	},
	{
		country: 'AR',
		createdAt: new Date('2024-05-01T00:00:00.000Z'),
		customerId: 3,
		id: 5,
		note: 'c',
		paid: true,
		quantity: 5,
		status: 'paid',
		total: '50.00',
		views: 40n,
		weight: 3,
	},
];

const run = <T>(value: unknown) => Promise.resolve(value) as Promise<T>;

const invalid = async (value: () => unknown) => {
	const error = await Promise.resolve()
		.then(value)
		.then(
			() => undefined,
			(reason: unknown) => reason,
		);
	expect(error).toMatchObject({ code: 'INVALID_ARGS' });
};

type Row = Record<string, unknown> & {
	count: number & Record<string, number>;
	sum: Record<string, unknown>;
	avg: Record<string, unknown>;
	min: Record<string, unknown>;
	max: Record<string, unknown>;
};

export const runAggregateScenarios = (
	label: string,
	connect: () => Promise<AggregateConnection>,
	enabled = true,
) =>
	describe.skipIf(!enabled)(`aggregate and groupBy (${label})`, () => {
		let connection: AggregateConnection;
		const orders = () => connection.db.orders as Db[string];

		beforeAll(async () => {
			connection = await connect();
			await connection.reset();
			await connection.db.customers.createMany({ data: CUSTOMERS });
			await connection.db.orders.createMany({ data: ORDERS });
		});

		afterAll(async () => {
			await connection?.close();
		});

		describe('aggregate', () => {
			test('computes every operator with column-typed results', async () => {
				const result = await run<Row>(
					orders().aggregate({
						avg: {
							quantity: true,
							total: true,
							views: true,
							weight: true,
						},
						count: true,
						max: { country: true, createdAt: true, quantity: true },
						min: {
							country: true,
							createdAt: true,
							status: true,
							total: true,
						},
						sum: {
							quantity: true,
							total: true,
							views: true,
							weight: true,
						},
					}),
				);

				expect(result.count).toBe(5);
				expect(result.sum.quantity).toBe(15);
				expect(typeof result.sum.total).toBe('string');
				expect(Number(result.sum.total)).toBeCloseTo(151.5);
				expect(result.sum.views).toBe(BIG + 100n);
				expect(result.sum.weight).toBeCloseTo(7);
				expect(result.avg.quantity).toBe(3);
				expect(typeof result.avg.total).toBe('string');
				expect(Number(result.avg.total)).toBeCloseTo(30.3);
				expect(typeof result.avg.views).toBe('string');
				expect(result.avg.weight).toBeCloseTo(7 / 3);
				expect(result.min.country).toBe('AR');
				expect(result.max.country).toBe('US');
				expect(result.min.status).toBe('paid');
				expect(Number(result.min.total)).toBeCloseTo(10.5);
				expect(result.max.quantity).toBe(5);
				expect(result.min.createdAt).toBeInstanceOf(Date);
				expect((result.min.createdAt as Date).toISOString()).toBe(
					'2024-01-01T00:00:00.000Z',
				);
				expect((result.max.createdAt as Date).toISOString()).toBe(
					'2024-05-01T00:00:00.000Z',
				);
			});

			test('counts all rows, non-null values, and distinct values', async () => {
				const result = await run<Row>(
					orders().aggregate({
						count: {
							all: true,
							country: 'distinct',
							customerId: 'distinct',
							weight: true,
						},
					}),
				);

				expect(result.count).toEqual({
					all: 5,
					country: 3,
					customerId: 3,
					weight: 3,
				});
			});

			test('returns 0 for counts and null for other operators on no rows', async () => {
				const result = await run<Row>(
					orders().aggregate({
						count: true,
						max: { createdAt: true },
						min: { country: true },
						sum: { quantity: true, views: true },
						where: { id: 999 },
					}),
				);

				expect(result).toEqual({
					count: 0,
					max: { createdAt: null },
					min: { country: null },
					sum: { quantity: null, views: null },
				});
			});

			test('applies where with relation filters', async () => {
				const result = await run<Row>(
					orders().aggregate({
						count: true,
						sum: { quantity: true },
						where: {
							customer: { is: { name: 'Ann' } },
							paid: true,
						},
					}),
				);

				expect(result).toEqual({ count: 2, sum: { quantity: 3 } });
			});

			test('aggregates the page selected by orderBy, take, skip, and cursor', async () => {
				expect(
					await run(
						orders().aggregate({
							count: true,
							orderBy: { quantity: 'desc' },
							sum: { quantity: true },
							take: 2,
						}),
					),
				).toEqual({ count: 2, sum: { quantity: 9 } });
				expect(
					await run(
						orders().aggregate({
							orderBy: { quantity: 'desc' },
							skip: 1,
							sum: { quantity: true },
							take: 2,
						}),
					),
				).toEqual({ sum: { quantity: 7 } });
				expect(
					await run(
						orders().aggregate({
							count: true,
							cursor: { id: 3 },
							orderBy: { id: 'asc' },
							sum: { quantity: true },
						}),
					),
				).toEqual({ count: 2, sum: { quantity: 9 } });
				expect(
					await run(orders().aggregate({ count: true, take: 3 })),
				).toEqual({ count: 3 });
			});

			test('returns an empty object without operators', async () => {
				expect(await run(orders().aggregate({}))).toEqual({});
				expect(await run(orders().aggregate({ take: 1 }))).toEqual({});
			});

			test('rejects operators on unsupported columns and unknown fields', async () => {
				await invalid(() =>
					orders().aggregate({ sum: { country: true } }),
				);
				await invalid(() =>
					orders().aggregate({ avg: { paid: true } }),
				);
				await invalid(() =>
					orders().aggregate({ min: { paid: true } }),
				);
				await invalid(() =>
					orders().aggregate({ sum: { missing: true } }),
				);
				await invalid(() =>
					orders().aggregate({ count: { country: 'x' } }),
				);
			});
		});

		describe('count({ select })', () => {
			test('counts rows and fields as one object', async () => {
				expect(
					await run(
						orders().count({
							select: {
								all: true,
								country: 'distinct',
								weight: true,
							},
						}),
					),
				).toEqual({ all: 5, country: 3, weight: 3 });
				expect(
					await run(
						orders().count({
							select: { note: true },
							where: { paid: true },
						}),
					),
				).toEqual({ note: 2 });
				expect(
					await run(orders().count({ where: { paid: true } })),
				).toBe(4);
			});
		});

		describe('groupBy', () => {
			test('groups by one field and aggregates each group', async () => {
				expect(
					await run(
						orders().groupBy({
							by: ['country'],
							count: true,
							orderBy: { country: 'asc' },
							sum: { quantity: true },
						}),
					),
				).toEqual([
					{ count: 1, country: 'AR', sum: { quantity: 5 } },
					{ count: 2, country: 'BR', sum: { quantity: 3 } },
					{ count: 2, country: 'US', sum: { quantity: 7 } },
				]);
			});

			test('accepts a single field and several fields', async () => {
				expect(
					await run(
						orders().groupBy({
							by: 'status',
							count: true,
							orderBy: { status: 'asc' },
						}),
					),
				).toEqual([
					{ count: 4, status: 'paid' },
					{ count: 1, status: 'pending' },
				]);
				expect(
					await run(
						orders().groupBy({
							by: ['country', 'status'],
							count: true,
							orderBy: [{ country: 'asc' }, { status: 'asc' }],
						}),
					),
				).toEqual([
					{ count: 1, country: 'AR', status: 'paid' },
					{ count: 2, country: 'BR', status: 'paid' },
					{ count: 1, country: 'US', status: 'paid' },
					{ count: 1, country: 'US', status: 'pending' },
				]);
			});

			test('returns typed aggregates per group', async () => {
				const rows = await run<Row[]>(
					orders().groupBy({
						by: ['country'],
						count: { all: true, weight: true },
						max: { createdAt: true },
						orderBy: { country: 'asc' },
						sum: { total: true, views: true },
						where: { country: 'BR' },
					}),
				);

				expect(rows).toHaveLength(1);
				const [row] = rows as [Row];
				expect(row.count).toEqual({ all: 2, weight: 1 });
				expect(Number(row.sum.total)).toBeCloseTo(30.75);
				expect(row.sum.views).toBe(BIG + 10n);
				expect((row.max.createdAt as Date).toISOString()).toBe(
					'2024-02-01T00:00:00.000Z',
				);
			});

			test('filters groups with having on aggregates, count, and grouped fields', async () => {
				const countries = (rows: unknown) =>
					(rows as Row[]).map((row) => row.country);

				expect(
					countries(
						await run(
							orders().groupBy({
								by: ['country'],
								having: { quantity: { sum: { gt: 4 } } },
								orderBy: { sum: { quantity: 'desc' } },
							}),
						),
					),
				).toEqual(['US', 'AR']);
				expect(
					countries(
						await run(
							orders().groupBy({
								by: ['country'],
								having: { count: { gte: 2 } },
								orderBy: { country: 'asc' },
							}),
						),
					),
				).toEqual(['BR', 'US']);
				expect(
					countries(
						await run(
							orders().groupBy({
								by: ['country'],
								having: { country: { not: 'BR' } },
								orderBy: { country: 'asc' },
							}),
						),
					),
				).toEqual(['AR', 'US']);
				expect(
					countries(
						await run(
							orders().groupBy({
								by: ['country'],
								having: {
									OR: [
										{ count: { gte: 2 } },
										{ quantity: { max: { equals: 5 } } },
									],
								},
								orderBy: { country: 'asc' },
							}),
						),
					),
				).toEqual(['AR', 'BR', 'US']);
				expect(
					countries(
						await run(
							orders().groupBy({
								by: ['country'],
								having: {
									NOT: { country: 'AR' },
									createdAt: {
										min: {
											gte: new Date(
												'2024-02-15T00:00:00.000Z',
											),
										},
									},
								},
								orderBy: { country: 'asc' },
							}),
						),
					),
				).toEqual(['US']);
			});

			test('sorts by aggregates and pages groups with take and skip', async () => {
				expect(
					await run(
						orders().groupBy({
							by: ['country'],
							count: true,
							orderBy: [{ count: 'desc' }, { country: 'asc' }],
							skip: 1,
							take: 2,
						}),
					),
				).toEqual([
					{ count: 2, country: 'US' },
					{ count: 1, country: 'AR' },
				]);
				expect(
					await run(
						orders().groupBy({
							by: ['country'],
							orderBy: { max: { createdAt: 'desc' } },
							take: 1,
						}),
					),
				).toEqual([{ country: 'AR' }]);
			});

			test('compares exact bigint aggregates above the JS safe integer range', async () => {
				const statement = orders().groupBy({
					by: 'country',
					having: { views: { max: { gt: param('minimum') } } },
				}) as {
					prepare(): {
						execute(values: { minimum: bigint }): Promise<unknown>;
					};
				};
				expect(
					await statement.prepare().execute({ minimum: BIG - 1n }),
				).toEqual([{ country: 'BR' }]);
			});

			test('applies offset-only pagination to rows and groups', async () => {
				expect(
					await run(
						orders().aggregate({
							count: true,
							orderBy: { id: 'asc' },
							skip: 4,
						}),
					),
				).toEqual({ count: 1 });
				const page = orders()
					.groupBy({
						by: 'country',
						orderBy: { count: 'desc' },
						skip: param('offset'),
					})
					.prepare();
				expect(await page.execute({ offset: 1 })).toEqual([
					{ country: 'US' },
					{ country: 'AR' },
				]);
			});

			test('returns no rows when nothing matches', async () => {
				expect(
					await run(
						orders().groupBy({
							by: ['country'],
							count: true,
							where: { id: 999 },
						}),
					),
				).toEqual([]);
			});

			test('rejects invalid groupBy arguments', async () => {
				await invalid(() => orders().groupBy({ by: [] }));
				await invalid(() => orders().groupBy({ by: ['missing'] }));
				await invalid(() =>
					orders().groupBy({ by: ['country'], take: 2 }),
				);
				await invalid(() =>
					orders().groupBy({
						by: ['country'],
						orderBy: { country: 'asc' },
						take: -1,
					}),
				);
				await invalid(() =>
					orders().groupBy({
						by: ['country'],
						orderBy: { status: 'asc' },
					}),
				);
				await invalid(() =>
					orders().groupBy({
						by: ['country'],
						having: { status: 'paid' },
					}),
				);
				await invalid(() =>
					orders().groupBy({
						by: ['country'],
						having: { quantity: { sum: { like: 3 } } },
					}),
				);
				await invalid(() =>
					orders().groupBy({
						by: ['country'],
						sum: { country: true },
					}),
				);
			});
		});

		describe('prepared statements and explain', () => {
			test('prepares aggregate, groupBy, and count({ select }) with params', async () => {
				const stats = (
					orders().aggregate({
						count: true,
						sum: { quantity: true },
						where: { country: param('country') },
					}) as { prepare(): { execute(values: object): unknown } }
				).prepare();
				expect(await run(stats.execute({ country: 'US' }))).toEqual({
					count: 2,
					sum: { quantity: 7 },
				});
				expect(await run(stats.execute({ country: 'AR' }))).toEqual({
					count: 1,
					sum: { quantity: 5 },
				});

				const groups = (
					orders().groupBy({
						by: ['country'],
						count: true,
						having: { quantity: { sum: { gte: param('min') } } },
						orderBy: { country: 'asc' },
						take: param('take'),
					}) as { prepare(): { execute(values: object): unknown } }
				).prepare();
				expect(await run(groups.execute({ min: 5, take: 1 }))).toEqual([
					{ count: 1, country: 'AR' },
				]);

				const counts = (
					orders().count({
						select: { all: true, weight: true },
						where: { paid: param('paid') },
					}) as { prepare(): { execute(values: object): unknown } }
				).prepare();
				expect(await run(counts.execute({ paid: true }))).toEqual({
					all: 4,
					weight: 2,
				});
			});

			test('explains aggregate and groupBy', async () => {
				const explained = await run<{ statements: { sql: string }[] }>(
					(
						orders().groupBy({ by: ['country'], count: true }) as {
							explain(): unknown;
						}
					).explain(),
				);
				expect(explained.statements[0]?.sql.toLowerCase()).toContain(
					'group by',
				);
				const aggregate = await run<{ statements: unknown[] }>(
					(
						orders().aggregate({ count: true }) as {
							explain(): unknown;
						}
					).explain(),
				);
				expect(aggregate.statements).toHaveLength(1);
			});
		});
	});
