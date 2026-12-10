import {
	aliasedTable,
	and,
	asc,
	count,
	countDistinct,
	desc,
	eq,
	getTableColumns,
	gt,
	gte,
	lte,
	like,
	sql,
} from 'drizzle-orm';

import { param } from '../src';
import {
	benchWrites,
	comments,
	nullOrderRecords,
	posts,
	users,
} from './schema';
import type { BenchmarkContext } from './setup';

// oxlint-disable-next-line typescript/no-explicit-any -- Benchmark type erasure.
type Any = any;

const userColumns = getTableColumns(users);

const nextWriteId = (context: BenchmarkContext) => {
	const id = context.counters.createDeleteId;
	context.counters.createDeleteId += 1;
	return id;
};

const nextWriteToken = (context: BenchmarkContext) => {
	const token = `bench-${context.counters.createDeleteToken}`;
	context.counters.createDeleteToken += 1;
	return token;
};

const nextUpdateId = (context: BenchmarkContext) => {
	context.counters.updateOffset =
		(context.counters.updateOffset + 1) % context.ids.updatePoolSize;

	return context.counters.updateOffset + 1;
};

const betterClient = (context: BenchmarkContext) =>
	context.better as unknown as {
		benchWrites: Any;
		nullOrderRecords: Any;
		posts: Any;
		transaction<T>(callback: (tx: Any) => Promise<T> | T): Promise<T>;
		users: Any;
	};

export const rawPointLookup = async (context: BenchmarkContext) => {
	const rows = await context.raw
		.select()
		.from(users)
		.where(eq(users.id, context.ids.userLookupId))
		.limit(1);

	return rows[0] ?? null;
};

export const betterPointLookup = async (context: BenchmarkContext) =>
	betterClient(context).users.findFirst({
		take: 1,
		where: { id: context.ids.userLookupId },
	});

export const rawFilteredList = async (context: BenchmarkContext) =>
	context.raw
		.select()
		.from(users)
		.where(
			and(
				eq(users.active, true),
				gte(users.age, 30),
				like(users.email, '%@example.com'),
			),
		)
		.orderBy(desc(users.age), asc(users.id))
		.limit(25);

export const betterFilteredList = async (context: BenchmarkContext) =>
	betterClient(context).users.findMany({
		orderBy: [{ age: 'desc' }, { id: 'asc' }],
		take: 25,
		where: {
			active: true,
			age: { gte: 30 },
			email: { endsWith: '@example.com' },
		},
	});

export const rawSimpleOrder = async (context: BenchmarkContext) =>
	context.raw.select().from(users).orderBy(asc(users.id)).limit(25);

export const betterSimpleOrder = async (context: BenchmarkContext) =>
	betterClient(context).users.findMany({
		orderBy: { id: 'asc' },
		take: 25,
	});

export const rawNullsLastOrder = async (context: BenchmarkContext) =>
	context.raw
		.select()
		.from(nullOrderRecords)
		.where(lte(nullOrderRecords.id, 25))
		.orderBy(
			sql`${nullOrderRecords.lastSeenAt} asc nulls last`,
			asc(nullOrderRecords.id),
		)
		.limit(25);

export const betterNullsLastOrder = async (context: BenchmarkContext) =>
	betterClient(context).nullOrderRecords.findMany({
		orderBy: [
			{ lastSeenAt: { direction: 'asc', nulls: 'last' } },
			{ id: 'asc' },
		],
		take: 25,
		where: { id: { lte: 25 } },
	});

// Keep the raw side at API parity: full root rows, correlated scalar sorts,
// a deterministic tie-breaker, and the same limit as the delegate.
export const rawRelationFieldOrder = async (context: BenchmarkContext) => {
	const author = aliasedTable(users, '__bench_order_author');
	const name = context.raw
		.select({ value: author.name })
		.from(author)
		.where(eq(author.id, posts.userId))
		.limit(1);
	return context.raw
		.select()
		.from(posts)
		.orderBy(asc(sql`(${name})`), asc(posts.id))
		.limit(25);
};

export const betterRelationFieldOrder = async (context: BenchmarkContext) =>
	betterClient(context).posts.findMany({
		orderBy: [{ author: { name: 'asc' } }, { id: 'asc' }],
		take: 25,
	});

export const rawRelationCountOrder = async (context: BenchmarkContext) => {
	const related = aliasedTable(posts, '__bench_order_posts');
	const total = context.raw
		.select({ value: count() })
		.from(related)
		.where(eq(related.userId, users.id));
	return context.raw
		.select()
		.from(users)
		.orderBy(desc(sql`(${total})`), asc(users.id))
		.limit(25);
};

export const betterRelationCountOrder = async (context: BenchmarkContext) =>
	betterClient(context).users.findMany({
		orderBy: [{ posts: { _count: 'desc' } }, { id: 'asc' }],
		take: 25,
	});

export const rawThroughCountOrder = async (context: BenchmarkContext) => {
	const related = aliasedTable(posts, '__bench_order_posts');
	const through = aliasedTable(comments, '__bench_order_comments');
	const total = context.raw
		.select({ value: count() })
		.from(through)
		.innerJoin(related, eq(through.postId, related.id))
		.where(eq(through.authorId, users.id));
	return context.raw
		.select()
		.from(users)
		.orderBy(desc(sql`(${total})`), asc(users.id))
		.limit(25);
};

export const betterThroughCountOrder = async (context: BenchmarkContext) =>
	betterClient(context).users.findMany({
		orderBy: [{ commentedPosts: { _count: 'desc' } }, { id: 'asc' }],
		take: 25,
	});

export const rawRelationGraph = async (context: BenchmarkContext) =>
	context.raw.query.users.findMany({
		limit: context.ids.relationLimit,
		with: {
			posts: {
				with: {
					comments: true,
				},
			},
		},
	});

export const betterRelationGraph = async (context: BenchmarkContext) =>
	betterClient(context).users.findMany({
		include: {
			posts: {
				include: {
					comments: true,
				},
			},
		},
		take: context.ids.relationLimit,
	});

export const rawRelationCounts = async (context: BenchmarkContext) =>
	context.raw
		.select({
			_count: {
				comments: sql<number>`(
					select count(*) from ${comments}
					where ${comments.authorId} = ${sql.identifier('users')}.${sql.identifier('id')}
				)`
					.mapWith(Number)
					.as('comments'),
				posts: sql<number>`(
					select count(*) from ${posts}
					where ${posts.userId} = ${sql.identifier('users')}.${sql.identifier('id')}
					and ${posts.published} = ${true}
				)`
					.mapWith(Number)
					.as('posts'),
			},
			active: users.active,
			age: users.age,
			email: users.email,
			id: users.id,
			name: users.name,
		})
		.from(users)
		.orderBy(asc(users.id))
		.limit(100);

export const betterRelationCounts = async (context: BenchmarkContext) =>
	betterClient(context).users.findMany({
		include: {
			_count: {
				select: {
					comments: true,
					posts: { where: { published: true } },
				},
			},
		},
		orderBy: { id: 'asc' },
		take: 100,
	});

export const rawActiveCount = async (context: BenchmarkContext) =>
	Number(
		(
			await context.raw
				.select({ count: count() })
				.from(users)
				.where(and(eq(users.active, true), gte(users.age, 30)))
		)[0]?.count ?? 0,
	);

export const betterActiveCount = async (context: BenchmarkContext) =>
	betterClient(context).users.count({
		where: {
			active: true,
			age: { gte: 30 },
		},
	});

export const rawCountSelect = async (context: BenchmarkContext) =>
	(
		await context.raw
			.select({ all: count(), userId: countDistinct(posts.userId) })
			.from(posts)
			.where(eq(posts.published, true))
	)[0];

export const betterCountSelect = async (context: BenchmarkContext) =>
	betterClient(context).posts.count({
		select: { all: true, userId: 'distinct' },
		where: { published: true },
	});

/**
 * Raw Drizzle: aggregate - count, sum, average, and maximum score of the
 * published posts in one row, numbers decoded like better-drizzle does.
 */
export const rawAggregate = async (context: BenchmarkContext) =>
	(
		await context.raw
			.select({
				avg: { score: sql`avg(${posts.score})`.mapWith(Number) },
				count: count(),
				max: { score: sql`max(${posts.score})`.mapWith(posts.score) },
				sum: { score: sql`sum(${posts.score})`.mapWith(Number) },
			})
			.from(posts)
			.where(eq(posts.published, true))
	)[0];

export const betterAggregate = async (context: BenchmarkContext) =>
	betterClient(context).posts.aggregate({
		avg: { score: true },
		count: true,
		max: { score: true },
		sum: { score: true },
		where: { published: true },
	});

/**
 * Raw Drizzle: groupBy - published posts per author with two or more posts,
 * sorted by total score, top 10.
 */
export const rawGroupBy = async (context: BenchmarkContext) => {
	const total = sql`sum(${posts.score})`.mapWith(Number);
	return context.raw
		.select({
			count: count(),
			sum: { score: total },
			userId: posts.userId,
		})
		.from(posts)
		.where(eq(posts.published, true))
		.groupBy(posts.userId)
		.having(gte(count(), 2))
		.orderBy(desc(total), asc(posts.userId))
		.limit(10);
};

export const betterGroupBy = async (context: BenchmarkContext) =>
	betterClient(context).posts.groupBy({
		by: ['userId'],
		count: true,
		having: { count: { gte: 2 } },
		orderBy: [{ sum: { score: 'desc' } }, { userId: 'asc' }],
		sum: { score: true },
		take: 10,
		where: { published: true },
	});

export const rawExists = async (context: BenchmarkContext) => {
	const rows = await context.raw
		.select({ id: users.id })
		.from(users)
		.where(and(eq(users.active, true), gte(users.age, 50)))
		.limit(1);

	return rows.length > 0;
};

export const betterExists = async (context: BenchmarkContext) =>
	betterClient(context).users.exists({
		where: {
			active: true,
			age: { gte: 50 },
		},
	});

export const rawOffsetPaginate = async (context: BenchmarkContext) => {
	const [data, total] = await Promise.all([
		context.raw
			.select()
			.from(users)
			.orderBy(asc(users.id))
			.limit(25)
			.offset(80),
		context.raw.select({ count: count() }).from(users),
	]);

	return {
		data,
		pagination: {
			type: 'offset' as const,
			page: 4,
			perPage: 25,
			total: Number(total[0]?.count ?? 0),
			pageCount: Math.ceil(Number(total[0]?.count ?? 0) / 25),
			hasNext: 80 + data.length < Number(total[0]?.count ?? 0),
			hasPrevious: true,
		},
	};
};

export const betterOffsetPaginate = async (context: BenchmarkContext) =>
	betterClient(context).users.paginate({
		limit: 25,
		orderBy: [{ id: 'asc' }],
		skip: 80,
	});

export const rawCursorPaginate = async (context: BenchmarkContext) => {
	const data = await context.raw
		.select({
			...userColumns,
			__hasPrevious:
				sql`exists (select 1 from ${users} as prior where prior.id <= ${context.ids.cursorAfterId})`.mapWith(
					Boolean,
				),
		})
		.from(users)
		.where(gt(users.id, context.ids.cursorAfterId))
		.orderBy(asc(users.id))
		.limit(26);

	const hasPrevious = data.length
		? data[0].__hasPrevious
		: (await context.raw.select({ id: users.id }).from(users).limit(1))
				.length > 0;
	for (const row of data) delete (row as Partial<typeof row>).__hasPrevious;
	const visible = data.slice(0, 25);

	return {
		data: visible,
		pagination: {
			type: 'cursor' as const,
			hasNext: data.length > 25,
			hasPrevious,
			nextCursor:
				data.length > 25
					? { id: visible[visible.length - 1]?.id }
					: null,
			previousCursor:
				hasPrevious && visible.length ? { id: visible[0]?.id } : null,
		},
	};
};

export const rawCursorManualOneQuery = async (context: BenchmarkContext) => {
	const rows = await context.raw
		.select()
		.from(users)
		.where(gt(users.id, context.ids.cursorAfterId))
		.orderBy(asc(users.id))
		.limit(26);
	const visible = rows.slice(0, 25);
	return {
		data: visible,
		hasNext: rows.length > 25,
		nextCursor: rows.length > 25 ? { id: visible[24]?.id } : null,
	};
};

export const betterCursorPaginate = async (context: BenchmarkContext) =>
	betterClient(context).users.cursor({
		after: { id: context.ids.cursorAfterId },
		limit: 25,
		orderBy: [{ id: 'asc' }],
	});

export const rawCreateDeleteRoundtrip = async (context: BenchmarkContext) => {
	const id = nextWriteId(context);
	const token = nextWriteToken(context);

	const createdRows = await context.raw
		.insert(benchWrites)
		.values({
			id,
			payload: `payload-${id}`,
			token,
			value: id % 1000,
		})
		.returning();

	await context.raw
		.delete(benchWrites)
		.where(eq(benchWrites.id, id))
		.returning();

	return createdRows[0] ?? null;
};

export const rawCreateDeleteBare = async (context: BenchmarkContext) => {
	const id = nextWriteId(context);
	const token = nextWriteToken(context);

	await context.raw.insert(benchWrites).values({
		id,
		payload: `payload-${id}`,
		token,
		value: id % 1000,
	});

	await context.raw.delete(benchWrites).where(eq(benchWrites.id, id));
};

export const betterCreateDeleteRoundtrip = async (
	context: BenchmarkContext,
) => {
	const id = nextWriteId(context);
	const token = nextWriteToken(context);

	const created = await betterClient(context).benchWrites.create({
		data: {
			id,
			payload: `payload-${id}`,
			token,
			value: id % 1000,
		},
	});

	await betterClient(context).benchWrites.delete({
		where: { id },
	});

	return created;
};

export const rawUpdateAndLoad = async (context: BenchmarkContext) => {
	const id = nextUpdateId(context);
	const nextValue = (context.counters.updateOffset * 19) % 10_000;

	const rows = await context.raw
		.update(benchWrites)
		.set({
			payload: `payload-updated-${nextValue}`,
			value: nextValue,
		})
		.where(eq(benchWrites.id, id))
		.returning();

	return rows[0] ?? null;
};

export const betterUpdateAndLoad = async (context: BenchmarkContext) => {
	const id = nextUpdateId(context);
	const nextValue = (context.counters.updateOffset * 19) % 10_000;

	return betterClient(context).benchWrites.update({
		data: {
			payload: `payload-updated-${nextValue}`,
			value: nextValue,
		},
		where: { id },
	});
};

export const rawAtomicUpdateAndLoad = async (context: BenchmarkContext) => {
	const id = nextUpdateId(context);
	const rows = await context.raw
		.update(benchWrites)
		.set({ value: sql`${benchWrites.value} + ${1}` })
		.where(eq(benchWrites.id, id))
		.returning();

	return rows[0] ?? null;
};

export const betterAtomicUpdateAndLoad = async (context: BenchmarkContext) =>
	betterClient(context).benchWrites.update({
		data: { value: { increment: 1 } },
		where: { id: nextUpdateId(context) },
	});

export const rawComplexRelationFilter = async (context: BenchmarkContext) =>
	context.raw
		.select({
			author: {
				active: users.active,
				age: users.age,
				email: users.email,
				id: users.id,
				name: users.name,
			},
			body: posts.body,
			id: posts.id,
			published: posts.published,
			score: posts.score,
			title: posts.title,
			userId: posts.userId,
		})
		.from(posts)
		.innerJoin(users, eq(posts.userId, users.id))
		.where(and(eq(users.active, true), gte(posts.score, 100)))
		.orderBy(desc(posts.score), asc(posts.id))
		.limit(40);

export const rawComplexJoinFlat = async (context: BenchmarkContext) =>
	context.raw
		.select({
			postId: posts.id,
			postScore: posts.score,
			userId: users.id,
		})
		.from(posts)
		.innerJoin(users, eq(posts.userId, users.id))
		.where(and(eq(users.active, true), gte(posts.score, 100)))
		.orderBy(desc(posts.score), asc(posts.id))
		.limit(40);

export const betterComplexJoinEquivalent = async (context: BenchmarkContext) =>
	betterClient(context).posts.findMany({
		include: {
			author: true,
		},
		orderBy: [{ score: 'desc' }, { id: 'asc' }],
		take: 40,
		where: {
			score: { gte: 100 },
			author: {
				is: {
					active: true,
				},
			},
		},
	});

// ---------------------------------------------------------------------------
// Transaction benchmarks
// ---------------------------------------------------------------------------

/**
 * Raw Drizzle: simple transaction – one insert + one select inside a
 * `db.transaction()` callback.
 */
export const rawSimpleTransaction = async (context: BenchmarkContext) =>
	context.raw.transaction((tx) => {
		const id = nextWriteId(context);
		const token = nextWriteToken(context);

		tx.insert(benchWrites)
			.values({
				id,
				payload: `payload-${id}`,
				token,
				value: id % 1000,
			})
			.returning()
			.all();

		const rows = tx
			.select()
			.from(benchWrites)
			.where(eq(benchWrites.id, id))
			.limit(1)
			.all();

		return rows[0] ?? null;
	});

/**
 * Better Drizzle: simple transaction – one insert + one select inside a
 * `client.transaction()` callback.
 */
export const betterSimpleTransaction = async (context: BenchmarkContext) =>
	betterClient(context).transaction(async (tx: Any) => {
		const id = nextWriteId(context);
		const token = nextWriteToken(context);

		await tx.benchWrites.create({
			data: {
				id,
				payload: `payload-${id}`,
				token,
				value: id % 1000,
			},
		});

		return tx.benchWrites.findFirst({
			where: { id },
		});
	});

/**
 * Raw Drizzle: multi-operation transaction – three inserts, one update,
 * and one select inside a single transaction.
 */
export const rawMultiOpTransaction = async (context: BenchmarkContext) =>
	context.raw.transaction((tx) => {
		const baseId = nextWriteId(context);
		const id2 = nextWriteId(context);
		const id3 = nextWriteId(context);
		const baseToken = nextWriteToken(context);

		tx.insert(benchWrites)
			.values({
				id: baseId,
				payload: `payload-${baseId}`,
				token: baseToken,
				value: baseId % 1000,
			})
			.returning()
			.all();

		tx.insert(benchWrites)
			.values({
				id: id2,
				payload: `payload-${id2}`,
				token: `bench-${context.counters.createDeleteToken}`,
				value: id2 % 1000,
			})
			.returning()
			.all();
		context.counters.createDeleteToken += 1;

		tx.insert(benchWrites)
			.values({
				id: id3,
				payload: `payload-${id3}`,
				token: `bench-${context.counters.createDeleteToken}`,
				value: id3 % 1000,
			})
			.returning()
			.all();
		context.counters.createDeleteToken += 1;

		const nextValue = (context.counters.updateOffset * 19) % 10_000;
		tx.update(benchWrites)
			.set({
				payload: `payload-updated-${nextValue}`,
				value: nextValue,
			})
			.where(eq(benchWrites.id, baseId))
			.returning()
			.all();

		const rows = tx
			.select()
			.from(benchWrites)
			.where(eq(benchWrites.id, baseId))
			.limit(1)
			.all();

		return rows[0] ?? null;
	});

/**
 * Better Drizzle: multi-operation transaction – three creates, one update,
 * and one findFirst inside a single transaction.
 */
export const betterMultiOpTransaction = async (context: BenchmarkContext) =>
	betterClient(context).transaction(async (tx: Any) => {
		const baseId = nextWriteId(context);
		const id2 = nextWriteId(context);
		const id3 = nextWriteId(context);
		const baseToken = nextWriteToken(context);

		await tx.benchWrites.create({
			data: {
				id: baseId,
				payload: `payload-${baseId}`,
				token: baseToken,
				value: baseId % 1000,
			},
		});

		await tx.benchWrites.create({
			data: {
				id: id2,
				payload: `payload-${id2}`,
				token: `bench-${context.counters.createDeleteToken}`,
				value: id2 % 1000,
			},
		});
		context.counters.createDeleteToken += 1;

		await tx.benchWrites.create({
			data: {
				id: id3,
				payload: `payload-${id3}`,
				token: `bench-${context.counters.createDeleteToken}`,
				value: id3 % 1000,
			},
		});
		context.counters.createDeleteToken += 1;

		const nextValue = (context.counters.updateOffset * 19) % 10_000;
		await tx.benchWrites.update({
			data: {
				payload: `payload-updated-${nextValue}`,
				value: nextValue,
			},
			where: { id: baseId },
		});

		return tx.benchWrites.findFirst({
			where: { id: baseId },
		});
	});

/**
 * Better Drizzle: nested transaction with savepoints – an outer transaction
 * creates a row, then spawns an inner savepoint transaction that creates
 * another row and reads both. This scenario has no raw Drizzle parity
 * equivalent because Drizzle's SQLite transaction does not natively support
 * nested savepoints.
 */
export const betterNestedTransaction = async (context: BenchmarkContext) =>
	betterClient(context).transaction(async (tx: Any) => {
		const outerId = nextWriteId(context);
		const outerToken = nextWriteToken(context);

		await tx.benchWrites.create({
			data: {
				id: outerId,
				payload: `payload-${outerId}`,
				token: outerToken,
				value: outerId % 1000,
			},
		});

		await tx.transaction(async (innerTx: Any) => {
			const innerId = nextWriteId(context);
			const innerToken = nextWriteToken(context);

			await innerTx.benchWrites.create({
				data: {
					id: innerId,
					payload: `payload-${innerId}`,
					token: innerToken,
					value: innerId % 1000,
				},
			});

			return innerTx.benchWrites.findMany({
				where: {
					id: { in: [outerId, innerId] },
				},
			});
		});

		return tx.benchWrites.findFirst({
			where: { id: outerId },
		});
	});

/**
 * Raw Drizzle: read-only transaction – two selects inside a transaction to
 * verify that read-path transaction overhead is minimal.
 */
export const rawReadOnlyTransaction = async (context: BenchmarkContext) =>
	context.raw.transaction((tx) => {
		const first = tx
			.select()
			.from(users)
			.where(eq(users.id, context.ids.userLookupId))
			.limit(1)
			.all();

		const second = tx
			.select()
			.from(benchWrites)
			.where(eq(benchWrites.id, context.ids.userLookupId))
			.limit(1)
			.all();

		return { benchWrite: second[0] ?? null, user: first[0] ?? null };
	});

/**
 * Better Drizzle: read-only transaction – two findFirst calls inside a
 * transaction to compare with the raw read-only transaction path.
 */
export const betterReadOnlyTransaction = async (context: BenchmarkContext) =>
	betterClient(context).transaction(async (tx: Any) => {
		const user = await tx.users.findFirst({
			where: { id: context.ids.userLookupId },
		});

		const benchWrite = await tx.benchWrites.findFirst({
			where: { id: context.ids.userLookupId },
		});

		return { benchWrite, user };
	});

/**
 * Prepared statements: both sides compile once and execute with new values.
 * Drizzle uses `sql.placeholder()` + `.prepare()`; better-drizzle uses
 * `param()` + `.prepare()` and returns the same shapes as the reads above.
 */
export const createRawPreparedScenarios = (context: BenchmarkContext) => {
	const lookup = context.raw
		.select()
		.from(users)
		.where(eq(users.id, sql.placeholder('id')))
		.limit(1)
		.prepare();
	const filtered = context.raw
		.select()
		.from(users)
		.where(
			and(
				eq(users.active, sql.placeholder('active')),
				gte(users.age, sql.placeholder('age')),
				like(users.email, sql.placeholder('email')),
			),
		)
		.orderBy(desc(users.age), asc(users.id))
		.limit(25)
		.prepare();
	const activeCount = context.raw
		.select({ count: count() })
		.from(users)
		.where(
			and(
				eq(users.active, sql.placeholder('active')),
				gte(users.age, sql.placeholder('age')),
			),
		)
		.prepare();
	const page = context.raw
		.select()
		.from(users)
		.orderBy(asc(users.id))
		.limit(sql.placeholder('limit'))
		.offset(sql.placeholder('skip'))
		.prepare();
	const total = context.raw.select({ count: count() }).from(users).prepare();
	const cursorPage = context.raw
		.select({
			...userColumns,
			__hasPrevious:
				sql`exists (select 1 from ${users} as prior where prior.id <= ${sql.placeholder('after')})`.mapWith(
					Boolean,
				),
		})
		.from(users)
		.where(gt(users.id, sql.placeholder('after')))
		.orderBy(asc(users.id))
		.limit(26)
		.prepare();
	const anyUser = context.raw
		.select({ id: users.id })
		.from(users)
		.limit(1)
		.prepare();

	return {
		activeCount: async () =>
			Number(
				(await activeCount.all({ active: true, age: 30 }))[0]?.count ??
					0,
			),
		cursorPaginate: async () => {
			const data = await cursorPage.all({
				after: context.ids.cursorAfterId,
			});
			const hasPrevious = data.length
				? data[0].__hasPrevious
				: (await anyUser.all()).length > 0;
			for (const row of data)
				delete (row as Partial<typeof row>).__hasPrevious;
			const visible = data.slice(0, 25);

			return {
				data: visible,
				pagination: {
					type: 'cursor' as const,
					hasNext: data.length > 25,
					hasPrevious,
					nextCursor:
						data.length > 25
							? { id: visible[visible.length - 1]?.id }
							: null,
					previousCursor:
						hasPrevious && visible.length
							? { id: visible[0]?.id }
							: null,
				},
			};
		},
		filteredList: async () =>
			filtered.all({ active: true, age: 30, email: '%@example.com' }),
		offsetPaginate: async () => {
			const [data, rows] = await Promise.all([
				page.all({ limit: 25, skip: 80 }),
				total.all(),
			]);
			const count = Number(rows[0]?.count ?? 0);

			return {
				data,
				pagination: {
					type: 'offset' as const,
					page: 4,
					perPage: 25,
					total: count,
					pageCount: Math.ceil(count / 25),
					hasNext: 80 + data.length < count,
					hasPrevious: true,
				},
			};
		},
		pointLookup: async () =>
			(await lookup.all({ id: context.ids.userLookupId }))[0] ?? null,
	};
};

export const createBetterPreparedScenarios = (context: BenchmarkContext) => {
	const db = betterClient(context);
	const lookup = db.users
		.findFirst({ take: 1, where: { id: param('id') } })
		.prepare();
	const filtered = db.users
		.findMany({
			orderBy: [{ age: 'desc' }, { id: 'asc' }],
			take: 25,
			where: {
				active: param('active'),
				age: { gte: param('age') },
				email: { endsWith: param('email') },
			},
		})
		.prepare();
	const activeCount = db.users
		.count({
			where: { active: param('active'), age: { gte: param('age') } },
		})
		.prepare();
	const page = db.users
		.paginate({
			limit: param('limit'),
			orderBy: [{ id: 'asc' }],
			skip: param('skip'),
		})
		.prepare();
	const cursorPage = db.users
		.cursor({
			after: param('after'),
			limit: 25,
			orderBy: [{ id: 'asc' }],
		})
		.prepare();

	return {
		activeCount: () => activeCount.execute({ active: true, age: 30 }),
		cursorPaginate: () =>
			cursorPage.execute({ after: { id: context.ids.cursorAfterId } }),
		filteredList: () =>
			filtered.execute({ active: true, age: 30, email: '@example.com' }),
		offsetPaginate: () => page.execute({ limit: 25, skip: 80 }),
		pointLookup: () => lookup.execute({ id: context.ids.userLookupId }),
	};
};
