import type { Many, One, SQL, SQLWrapper } from 'drizzle-orm';

import type {
	CursorPaginationOptions,
	OffsetPaginationOptions,
} from './database';
import type {
	AnySchema,
	DbNameKey,
	RelatedNameFor,
	RelationFor,
	RelationKeysFor,
	PgArrayKeysFor,
	ScalarKeysFor,
	SelectModelFor,
	TableFor,
	TableKey,
} from './utils';

type JsonbKeysFor<Schema extends AnySchema, Name extends TableKey<Schema>> = {
	[K in ScalarKeysFor<Schema, Name>]: K extends keyof TableFor<Schema, Name>
		? import('./utils').IsPgJsonColumn<
				TableFor<Schema, Name>[K]
			> extends true
			? K
			: never
		: never;
}[ScalarKeysFor<Schema, Name>];

type JsonbWhereField<T> =
	| T
	| import('./utils').ScalarFilter<T>
	| import('./utils').JsonDottedWhereInput<T>
	| {
			/** Path filters, including root-level keys; dotted paths directly on the column are the shorthand for nested paths. */
			json: import('./utils').JsonWhereInput<T>;
	  };

type RelationWhereInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	RelationName extends RelationKeysFor<Schema, Name>,
> =
	RelationFor<Schema, Name, RelationName> extends Many<string>
		? {
				some?: WhereInput<
					Schema,
					RelatedNameFor<Schema, Name, RelationName>
				>;
				every?: WhereInput<
					Schema,
					RelatedNameFor<Schema, Name, RelationName>
				>;
				none?: WhereInput<
					Schema,
					RelatedNameFor<Schema, Name, RelationName>
				>;
			}
		: RelationFor<Schema, Name, RelationName> extends One<string, boolean>
			?
					| {
							is?: WhereInput<
								Schema,
								RelatedNameFor<Schema, Name, RelationName>
							> | null;
							isNot?: WhereInput<
								Schema,
								RelatedNameFor<Schema, Name, RelationName>
							> | null;
					  }
					// Shorthand: null means no related row.
					| null
			: never;

/**
 * Comprehensive where-clause input for a specific table. Supports scalar
 * filters, logical combinators (`AND`, `OR`, `NOT`), and nested relation
 * filters (`some`, `every`, `none` for one-to-many; `is`, `isNot` for
 * many-to-one / one-to-one).
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 *
 * @example
 * ```ts
 * // Simple equality
 * const users = await db.user.findMany({
 *   where: { active: true },
 * });
 *
 * // Comparison operators
 * const users = await db.user.findMany({
 *   where: { age: { gte: 18, lt: 65 } },
 * });
 *
 * // Logical combinators
 * const users = await db.user.findMany({
 *   where: {
 *     AND: [{ active: true }, { role: 'admin' }],
 *   },
 * });
 *
 * // Relation filters (one-to-many)
 * const users = await db.user.findMany({
 *   where: {
 *     posts: { some: { title: { contains: 'TypeScript' } } },
 *   },
 * });
 *
 * // Relation filters (many-to-one)
 * const posts = await db.post.findMany({
 *   where: {
 *     author: { is: { name: 'Alice' } },
 *   },
 * });
 * ```
 */
export type WhereInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	/** Logical AND – all sub-conditions must match. */
	AND?: WhereInput<Schema, Name> | WhereInput<Schema, Name>[];
	/** Logical OR – at least one sub-condition must match; `[]` matches no rows. */
	OR?: WhereInput<Schema, Name> | WhereInput<Schema, Name>[];
	/** Logical NOT – negates the sub-condition(s). */
	NOT?: WhereInput<Schema, Name> | WhereInput<Schema, Name>[];
} & {
	[K in ScalarKeysFor<Schema, Name>]?: K extends JsonbKeysFor<Schema, Name>
		? JsonbWhereField<SelectModelFor<Schema, Name>[K]>
		: K extends PgArrayKeysFor<Schema, Name>
			? import('./utils').ArrayWhereField<SelectModelFor<Schema, Name>[K]>
			: import('./utils').ScalarWhereField<
					SelectModelFor<Schema, Name>[K]
				>;
} & {
	[K in RelationKeysFor<Schema, Name>]?: RelationWhereInput<Schema, Name, K>;
};

/**
 * Accepted where-clause value. May be a structured {@link WhereInput}, a raw
 * Drizzle `SQL` expression, or any `SQLWrapper`.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 *
 * @example
 * ```ts
 * import { sql } from 'drizzle-orm';
 *
 * // Structured where
 * const users = await db.user.findMany({
 *   where: { active: true },
 * });
 *
 * // Raw SQL expression
 * const users = await db.user.findMany({
 *   where: sql`active = ${true}`,
 * });
 * ```
 */
export type WhereArg<Schema extends AnySchema, Name extends TableKey<Schema>> =
	| WhereInput<Schema, Name>
	| SQL
	| SQLWrapper;

type SelectRelationArg<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	RelationName extends RelationKeysFor<Schema, Name>,
> =
	| true
	// Nested relation stages run as separate queries, so they cannot hold a row lock.
	| (Omit<
			QueryArgs<Schema, RelatedNameFor<Schema, Name, RelationName>>,
			'comment'
	  > & {
			lock?: never;
	  });

type CountRelationArg<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	RelationName extends RelationKeysFor<Schema, Name>,
> =
	| true
	| {
			where?: WhereArg<
				Schema,
				RelatedNameFor<Schema, Name, RelationName>
			>;
	  };

type CountSelectInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	[K in RelationKeysFor<Schema, Name>]?: CountRelationArg<Schema, Name, K>;
};

/**
 * Select projection for a query. Keys represent scalar columns (set to `true`
 * to include) or relations (set to `true` or a nested {@link QueryArgs}).
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 *
 * @example
 * ```ts
 * // Select specific columns
 * const users = await db.user.findMany({
 *   select: { id: true, name: true },
 * });
 * // Returns: { id: number; name: string }[]
 *
 * // Select columns and relations
 * const users = await db.user.findMany({
 *   select: {
 *     id: true,
 *     name: true,
 *     posts: { where: { published: true } },
 *   },
 * });
 * ```
 */
export type SelectInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	[K in ScalarKeysFor<Schema, Name>]?: boolean;
} & {
	[K in RelationKeysFor<Schema, Name>]?: SelectRelationArg<Schema, Name, K>;
};

/** Scalar-only projection for native batch mutations. */
export type ScalarSelectInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = SelectInput<Schema, Name> & {
	[K in RelationKeysFor<Schema, Name>]?: never;
};

/**
 * Include projection for a query. Only relations are selectable here; scalar
 * columns are always included in the result when `include` is used.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 *
 * @example
 * ```ts
 * // Include all posts
 * const users = await db.user.findMany({
 *   include: { posts: true },
 * });
 *
 * // Include with filter
 * const users = await db.user.findMany({
 *   include: {
 *     posts: { where: { published: true }, orderBy: { createdAt: 'desc' } },
 *   },
 * });
 * ```
 */
export type IncludeInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	[K in RelationKeysFor<Schema, Name>]?: SelectRelationArg<Schema, Name, K>;
} & {
	count?: { select: CountSelectInput<Schema, Name> };
	/** @deprecated Use `count`. Removed in 0.5.0. */
	_count?: { select: CountSelectInput<Schema, Name> };
};

type RelationOrderBy<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	RelationName extends RelationKeysFor<Schema, Name>,
> =
	RelationFor<Schema, Name, RelationName> extends Many<string>
		?
				| { count: import('./utils').SortOrder }
				| {
						/** @deprecated Use `count`. Removed in 0.5.0. */
						_count: import('./utils').SortOrder;
				  }
		: RelationFor<Schema, Name, RelationName> extends One<string, boolean>
			? OrderByField<Schema, RelatedNameFor<Schema, Name, RelationName>>
			: never;

type OrderByField<Schema extends AnySchema, Name extends TableKey<Schema>> = {
	[K in ScalarKeysFor<Schema, Name>]?:
		| import('./utils').SortOrder
		| import('./utils').SortConfig;
} & {
	[K in RelationKeysFor<Schema, Name>]?: RelationOrderBy<Schema, Name, K>;
};

/**
 * Sort specification for a query result set. Can be a single field map or an
 * array of field maps for multi-column ordering.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 *
 * @example
 * ```ts
 * // Single field
 * const users = await db.user.findMany({
 *   orderBy: { name: 'asc' },
 * });
 *
 * // Control NULL placement
 * const activeUsers = await db.user.findMany({
 *   orderBy: { lastSeenAt: { direction: 'desc', nulls: 'last' } },
 * });
 *
 * // Multiple fields
 * const users = await db.user.findMany({
 *   orderBy: [{ role: 'asc' }, { name: 'desc' }],
 * });
 * ```
 */
export type OrderByInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = OrderByField<Schema, Name> | OrderByField<Schema, Name>[];

/**
 * Custom metadata object attached to every operation. Extend this to carry
 * request-scoped context (e.g. user ID, trace ID) through hooks.
 *
 * @example
 * ```ts
 * // Pass metadata to operations
 * await db.user.create({
 *   data: { name: 'Alice' },
 *   meta: { userId: 1, requestId: 'abc-123' },
 * });
 *
 * // Access in hooks
 * const db = better(drizzle, {
 *   hooks: {
 *     beforeCreate(ctx) {
 *       console.log(ctx.meta); // { userId: 1, requestId: 'abc-123' }
 *     },
 *   },
 * });
 * ```
 */
export type BetterMeta = Record<string, unknown>;

/**
 * Cursor position used for cursor-based pagination. Contains the scalar
 * column values that identify a specific row. Reads return only rows
 * strictly after the position in `orderBy` direction. `cursor()` returns
 * this shape as `nextCursor` / `previousCursor`.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 *
 * @example
 * ```ts
 * const users = await db.user.findMany({
 *   orderBy: { createdAt: 'desc' },
 *   cursor: { createdAt: new Date('2024-01-01') },
 *   take: 10,
 * });
 * ```
 */
export type CursorInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = Partial<Pick<SelectModelFor<Schema, Name>, ScalarKeysFor<Schema, Name>>>;

/**
 * Row lock strength mode. Determines the type of lock acquired on matched rows.
 *
 * - `'update'` – `FOR UPDATE` – exclusive lock for writing.
 * - `'share'` – `FOR SHARE` – shared lock that prevents updates but allows reads.
 * - `'noKeyUpdate'` – `FOR NO KEY UPDATE` – like update but does not block key share locks (PostgreSQL only).
 * - `'keyShare'` – `FOR KEY SHARE` – like share but does not block update locks (PostgreSQL only).
 */
export type LockMode = 'update' | 'share' | 'noKeyUpdate' | 'keyShare';

/**
 * Valid table name for the `lock.tables` option. Accepts either the
 * TypeScript table key or the database table name from the schema.
 *
 * @typeParam Schema - The Drizzle schema type.
 */
export type LockTableName<Schema extends AnySchema> = Extract<
	TableKey<Schema> | DbNameKey<Schema>,
	string
>;

/**
 * Row lock configuration for read operations. Can be a string shorthand
 * (`'update'` or `'share'`) or a full configuration object.
 *
 * Supported on PostgreSQL and MySQL only. SQLite will throw `LOCK_NOT_SUPPORTED`.
 *
 * @typeParam Schema - The Drizzle schema type.
 *
 * @example
 * ```ts
 * // String shorthand
 * await db.user.findMany({ lock: 'update' });
 *
 * // Full object form
 * await db.user.findMany({
 *   lock: {
 *     mode: 'update',
 *     skipLocked: true,
 *     tables: ['user'],
 *   },
 * });
 * ```
 */
export type LockOption<Schema extends AnySchema = AnySchema> =
	| 'update'
	| 'share'
	| {
			/** The lock strength mode. */
			mode: LockMode;
			/** Skip rows that are already locked by another transaction. Mutually exclusive with `noWait`. */
			skipLocked?: boolean;
			/** Fail immediately if any requested row is locked. Mutually exclusive with `skipLocked`. */
			noWait?: boolean;
			/** PostgreSQL only: restrict the lock to specific tables. */
			tables?: readonly LockTableName<Schema>[];
	  };

/**
 * Client-level row lock configuration. Passed to {@link BetterClientOptions}
 * via the `locks` property.
 *
 * @example
 * ```ts
 * const db = better(drizzle, {
 *   locks: { transactionsOnly: true },
 * });
 * ```
 */
export interface BetterLockClientOptions {
	/** When `true`, row locks are only allowed inside a transaction. */
	transactionsOnly?: boolean;
}

/**
 * Arguments accepted by read operations (`findMany`, `findFirst`, `findOne`,
 * `findUnique`). Controls filtering, projection, ordering, pagination, and
 * cursor position.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const users = await db.user.findMany({
 *   where: { active: true },
 *   select: { id: true, name: true },
 *   orderBy: { name: 'asc' },
 *   take: 10,
 *   skip: 0,
 * });
 *
 * // With relations
 * const users = await db.user.findMany({
 *   include: { posts: { where: { published: true } } },
 * });
 *
 * // Rows after a cursor position, in `orderBy` direction
 * const users = await db.user.findMany({
 *   cursor: { id: lastId },
 *   orderBy: { id: 'asc' },
 *   take: 10,
 * });
 * ```
 */
export interface QueryArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = BetterMeta,
> {
	/** Filter to restrict which rows are returned. */
	where?: WhereArg<Schema, Name>;
	/** Column and relation projection for the result set. */
	select?: SelectInput<Schema, Name>;
	/** Relation-only projection (all scalar columns are included). */
	include?: IncludeInput<Schema, Name>;
	/** Sort order for the result set. */
	orderBy?: OrderByInput<Schema, Name>;
	/** Maximum number of rows to return. A negative value does not reverse the order; use `orderBy` with `'desc'`. */
	take?: import('./utils').Bindable<number>;
	/** Number of rows to skip from the start of the result set. */
	skip?: import('./utils').Bindable<number>;
	/** Cursor position for cursor-based pagination. */
	cursor?: import('./utils').Bindable<CursorInput<Schema, Name>>;
	/** Row locking clause for supported dialects and query shapes. */
	lock?: LockOption<Schema>;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

/**
 * Arguments for the `count` operation.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * // Count all rows
 * const total = await db.user.count();
 *
 * // Count with filter
 * const activeCount = await db.user.count({
 *   where: { active: true },
 * });
 * ```
 */
export type CountArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = BetterMeta,
> = Pick<
	QueryArgs<Schema, Name, Meta>,
	'where' | 'cursor' | 'meta' | 'comment'
> & {
	/** Counts per field instead of one number: `all` is COUNT(*), a field counts its non-null (or `'distinct'`) values. */
	select?: import('./aggregate').CountSelection<Schema, Name>;
};

/**
 * Arguments for the `exists` operation.
 * Like {@link CountArgs} without `select`.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const hasAdmin = await db.user.exists({
 *   where: { role: 'admin' },
 * });
 * ```
 */
export type ExistsArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = BetterMeta,
> = Pick<
	QueryArgs<Schema, Name, Meta>,
	'where' | 'cursor' | 'meta' | 'comment'
>;

/**
 * Arguments for the `paginate` operation.
 * Offset-only pagination with count and page metadata.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const {
 *   data,
 *   pagination: { total, hasNext },
 * } = await db.user.paginate({
 *   page: 1,
 *   perPage: 10,
 *   orderBy: { name: 'asc' },
 *   where: { active: true },
 * });
 * ```
 */
export type PaginationArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = BetterMeta,
> = QueryArgs<Schema, Name, Meta> &
	OffsetPaginationOptions<SelectModelFor<Schema, Name>>;

/**
 * Arguments for the `cursor` operation.
 * Cursor-based pagination using `before` or `after`.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 */
export type CursorArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = BetterMeta,
> = QueryArgs<Schema, Name, Meta> &
	CursorPaginationOptions<SelectModelFor<Schema, Name>> & {
		/** Cursor object (e.g. a previous `nextCursor`) to page forward from; `null` starts at the first page. */
		after?: import('./utils').Bindable<CursorInput<Schema, Name>> | null;
		/** Cursor object (e.g. a previous `previousCursor`) to page backward from; `null` is ignored. */
		before?: import('./utils').Bindable<CursorInput<Schema, Name>> | null;
	};

type RelationPayloadFromArg<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	RelationName extends RelationKeysFor<Schema, Name>,
	Arg,
> = Arg extends true
	? DefaultPayload<Schema, RelatedNameFor<Schema, Name, RelationName>>
	: Arg extends QueryArgs<Schema, RelatedNameFor<Schema, Name, RelationName>>
		? PayloadForArgs<
				Schema,
				RelatedNameFor<Schema, Name, RelationName>,
				Arg
			>
		: never;

type SelectedScalarPayload<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Select extends SelectInput<Schema, Name>,
> = {
	[
		K in keyof SelectModelFor<Schema, Name> as K extends keyof Select
			? Select[K] extends true
				? K
				: never
			: never
	]: SelectModelFor<Schema, Name>[K];
};

type SelectedRelationPayload<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Select extends SelectInput<Schema, Name>,
> = {
	[
		K in RelationKeysFor<Schema, Name> as K extends keyof Select
			? Select[K] extends
					| true
					| QueryArgs<Schema, RelatedNameFor<Schema, Name, K>>
				? K
				: never
			: never
	]: RelationFor<Schema, Name, K> extends Many<string>
		? RelationPayloadFromArg<Schema, Name, K, Select[K]>[]
		: OneRelationPayload<
				RelationFor<Schema, Name, K>,
				Select[K],
				RelationPayloadFromArg<Schema, Name, K, Select[K]>
			>;
};

/**
 * A one-relation payload is nullable unless Drizzle declares it with
 * `optional: false` and the nested args do not filter it with `where`.
 */
type OneRelationPayload<Relation, Arg, Payload> = Relation extends {
	optional: false;
}
	? Arg extends { where: object }
		? Payload | null
		: Payload
	: Payload | null;

type IncludedRelationPayload<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Include extends IncludeInput<Schema, Name>,
> = SelectModelFor<Schema, Name> & {
	[
		K in RelationKeysFor<Schema, Name> as K extends keyof Include
			? Include[K] extends
					| true
					| QueryArgs<Schema, RelatedNameFor<Schema, Name, K>>
				? K
				: never
			: never
	]: RelationFor<Schema, Name, K> extends Many<string>
		? RelationPayloadFromArg<Schema, Name, K, Include[K]>[]
		: OneRelationPayload<
				RelationFor<Schema, Name, K>,
				Include[K],
				RelationPayloadFromArg<Schema, Name, K, Include[K]>
			>;
};

type IncludedCountPayload<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Include extends IncludeInput<Schema, Name>,
> = CountPayloadFor<Schema, Name, Include, 'count'> &
	CountPayloadFor<Schema, Name, Include, '_count'>;

type CountPayloadFor<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Include extends IncludeInput<Schema, Name>,
	Key extends 'count' | '_count',
> = Include extends { [P in Key]: { select: infer Count } }
	? {
			[P in Key]: {
				[
					K in RelationKeysFor<Schema, Name> as K extends keyof Count
						? Count[K] extends CountRelationArg<Schema, Name, K>
							? K
							: never
						: never
				]: number;
			};
		}
	: object;

type DefaultPayload<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = SelectModelFor<Schema, Name>;

/**
 * Resolves the result type for a query operation based on the provided args.
 * When `select` or `include` is specified, the returned shape is narrowed
 * accordingly.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Args - The concrete query arguments object.
 */
export type PayloadForArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Args,
> = Args extends { select: infer Select extends SelectInput<Schema, Name> }
	? SelectedScalarPayload<Schema, Name, Select> &
			SelectedRelationPayload<Schema, Name, Select>
	: Args extends { include: infer Include extends IncludeInput<Schema, Name> }
		? IncludedRelationPayload<Schema, Name, Include> &
				IncludedCountPayload<Schema, Name, Include>
		: DefaultPayload<Schema, Name>;
