import type {
	AnyColumn,
	SQL,
	SQLWrapper,
	TableRelationalConfig,
} from 'drizzle-orm';
import type { Many } from 'drizzle-orm/relations';

import type {
	CursorPaginationResult,
	OffsetPaginationResult,
} from './database';
import type {
	ExplainableResult,
	ExplainOptions,
	ExplainResult,
} from './explain';
import type {
	AnyPlugin,
	ClientExtensionsOf,
	HiddenModelsOf,
	GeneratedColumnsOf,
	ModelExtensionsOf,
	OperationArgsWithPlugins,
	PluginState,
} from './plugins';
import type {
	PreparableResult,
	PreparedParamsFor,
	PreparedSingleStatement,
	PreparedStatement,
} from './prepared';
import type {
	CursorArgs,
	CursorInput,
	IncludeInput,
	PaginationArgs,
	PayloadForArgs,
	QueryArgs,
	ScalarSelectInput,
	SelectInput,
	WhereArg,
} from './query';
import type { RawExecutionResult, RawOptions, RawSql } from './raw';
import type {
	BetterDrizzleTransactionClient,
	TransactionOptions,
} from './transaction';
import type {
	AnySchema,
	DbNameKey,
	InsertInputFor,
	InsertModelFor,
	PgArrayKeysFor,
	RelatedNameFor,
	RelationFor,
	RelationKeysFor,
	ScalarKeysFor,
	SelectModelFor,
	SourceKeyFromDbName,
	TableConfigFor,
	TableFor,
	TableKey,
} from './utils';

type RelationSelector<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	RelationName extends RelationKeysFor<Schema, Name>,
> = Partial<SelectModelFor<Schema, RelatedNameFor<Schema, Name, RelationName>>>;

type OneCreateRelationInput<Selector> = {
	connect: Selector;
};

type ManyCreateRelationInput<Selector> = {
	connect: Selector | readonly Selector[];
};

type OneUpdateRelationInput<Selector> =
	| { connect: Selector; disconnect?: never; set?: never }
	| { connect?: never; disconnect: true; set?: never }
	| { connect?: never; disconnect?: never; set: Selector | null };

type ManyUpdateRelationInput<Selector> =
	| {
			connect?: Selector | readonly Selector[];
			disconnect?: Selector | readonly Selector[];
			set?: never;
	  }
	| {
			connect?: never;
			disconnect?: never;
			set: readonly Selector[];
	  };

type CreateRelationData<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	[K in RelationKeysFor<Schema, Name>]?: RelationFor<
		Schema,
		Name,
		K
	> extends Many<string>
		? ManyCreateRelationInput<RelationSelector<Schema, Name, K>>
		: OneCreateRelationInput<RelationSelector<Schema, Name, K>>;
};

type UpdateRelationData<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	[K in RelationKeysFor<Schema, Name>]?: RelationFor<
		Schema,
		Name,
		K
	> extends Many<string>
		? ManyUpdateRelationInput<RelationSelector<Schema, Name, K>>
		: OneUpdateRelationInput<RelationSelector<Schema, Name, K>>;
};

type AtLeastOne<T> = {
	[K in keyof T]-?: Required<Pick<T, K>> & Partial<Omit<T, K>>;
}[keyof T];

/** Scalar insert data plus nested relation connect commands. */
export type CreateDataInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Generated extends string = never,
> =
	| InsertInputFor<Schema, Name, Generated>
	| (Partial<InsertModelFor<Schema, Name>> &
			AtLeastOne<CreateRelationData<Schema, Name>>);

type PgArrayElement<T> = Exclude<
	NonNullable<T> extends readonly (infer Value)[] ? Value : never,
	null | undefined
>;

type PgArrayMutationValues<T> =
	| PgArrayElement<T>
	| readonly PgArrayElement<T>[];

type PgArrayReplace<T> = {
	from: PgArrayElement<T>;
	to: PgArrayElement<T>;
};

/** Atomic mutations supported by native PostgreSQL array columns. */
export type PgArrayMutationInput<T> =
	| {
			append: PgArrayMutationValues<T>;
			prepend?: never;
			remove?: never;
			replace?: never;
			addUnique?: never;
	  }
	| {
			append?: never;
			prepend: PgArrayMutationValues<T>;
			remove?: never;
			replace?: never;
			addUnique?: never;
	  }
	| {
			append?: never;
			prepend?: never;
			remove: PgArrayMutationValues<T>;
			replace?: never;
			addUnique?: never;
	  }
	| {
			append?: never;
			prepend?: never;
			remove?: never;
			replace: PgArrayReplace<T> | readonly PgArrayReplace<T>[];
			addUnique?: never;
	  }
	| {
			append?: never;
			prepend?: never;
			remove?: never;
			replace?: never;
			addUnique: PgArrayMutationValues<T>;
	  };

/** Atomic mutations supported by numeric columns. */
export type NumericMutationInput =
	| AtLeastOne<{
			decrement?: number;
			divide?: number;
			increment?: number;
			max?: never;
			min?: never;
			multiply?: number;
			set?: number;
	  }>
	| NumericBoundMutationInput;

/**
 * Keeps the larger (`max`, `GREATEST`) or smaller (`min`, `LEAST`) of the
 * column and the operand. A NULL column becomes the operand on every dialect.
 */
type NumericBoundMutationInput =
	| ({ max: number; min?: never } & NoNumericOperators)
	| ({ max?: never; min: number } & NoNumericOperators);

type NoNumericOperators = {
	decrement?: never;
	divide?: never;
	increment?: never;
	multiply?: never;
	set?: never;
};

/** Atomic mutation supported by boolean columns. */
export type BooleanMutationInput = { toggle: true };

type ScalarUpdateValue<T> =
	NonNullable<T> extends number
		? T | NumericMutationInput
		: NonNullable<T> extends boolean
			? T | BooleanMutationInput
			: T;

type IsPgJsonbColumn<Column> = import('./utils').IsPgJsonColumn<Column>;

/** Partial JSONB path update accepted by update operations (`jsonb_set`). */
export type JsonbMutationField<Model> =
	import('./utils').IsUnknown<Model> extends true
		?
				| import('./utils').JsonMutationValue
				| import('./utils').JsonDottedMutationInput<Model>
				| {
						json: Record<
							string,
							import('./utils').JsonMutationValue
						>;
				  }
				| SQL
		:
				| Model
				| import('./utils').JsonDottedMutationInput<Model>
				| {
						json: import('./utils').JsonMutationInput<Model>;
				  }
				| SQL;

type UpdateScalarField<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	K extends keyof InsertModelFor<Schema, Name>,
> = K extends keyof TableFor<Schema, Name>
	? IsPgJsonbColumn<TableFor<Schema, Name>[K]> extends true
		? JsonbMutationField<
				SelectModelFor<Schema, Name>[K &
					keyof SelectModelFor<Schema, Name>]
			>
		: K extends PgArrayKeysFor<Schema, Name>
			?
					| InsertModelFor<Schema, Name>[K]
					| PgArrayMutationInput<InsertModelFor<Schema, Name>[K]>
			: ScalarUpdateValue<InsertModelFor<Schema, Name>[K]>
	: ScalarUpdateValue<InsertModelFor<Schema, Name>[K]>;

/** Partial scalar data accepted by update operations. */
export type UpdateScalarDataInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = Partial<{
	[K in keyof InsertModelFor<Schema, Name>]: UpdateScalarField<
		Schema,
		Name,
		K
	>;
}>;

/** Partial scalar update data plus nested relation mutation commands. */
export type UpdateDataInput<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = UpdateScalarDataInput<Schema, Name> & UpdateRelationData<Schema, Name>;

/**
 * A factory function that creates the error thrown when `.throw()` is invoked
 * on a {@link ThrowingResult} or {@link ThrowingWriteResult} and no record was found.
 */
export type ThrowFactory = () => unknown;

/**
 * A write result (`update`, `delete`) that resolves to `T | null` and exposes
 * a `.throw()` helper. Calling `.throw()` converts a `null` result into a
 * thrown error. Writes run eagerly and cannot be explained or prepared.
 *
 * @typeParam T - The non-null result type.
 *
 * @example
 * ```ts
 * const user = await db.user
 *   .update({ where: { id: 1 }, data: { name: 'Alice' } })
 *   .throw();
 * ```
 */
export type ThrowingWriteResult<T> = Promise<T | null> & {
	/** Throws a `BetterDrizzleError` with code `RESULT_NOT_FOUND` when the result is `null`. */
	throw(): Promise<import('./utils').NonNullish<T>>;
	/**
	 * Throws the error returned by the factory function when the result is `null`.
	 *
	 * @param factory - A function that returns the error to throw.
	 */
	throw(factory: ThrowFactory): Promise<import('./utils').NonNullish<T>>;
};

/**
 * A single-row read result that resolves to `T | null`, exposes `.explain()`,
 * and a `.throw()` helper that converts a `null` result into a thrown error.
 *
 * @typeParam T - The non-null result type.
 *
 * @example
 * ```ts
 * // Resolve to null when not found
 * const user = await db.user.findFirst({ where: { id: 1 } });
 * if (user) { /* handle found user *\/ }
 *
 * // Throw when not found
 * const user = await db.user.findFirst({ where: { id: 1 } }).throw();
 *
 * // Custom error factory
 * const user = await db.user.findFirst({ where: { id: 1 } }).throw(
 *   () => new Error('User not found')
 * );
 * ```
 */
export type ThrowingResult<T> = ExplainableResult<T | null> &
	Pick<ThrowingWriteResult<T>, 'throw'>;

export type { ExplainableResult, ExplainOptions, ExplainResult };

/** A read result that can also be compiled with `.prepare()`. */
export type PreparableRead<T, Meta, Args> = ExplainableResult<T> &
	PreparableResult<PreparedStatement<T, PreparedParamsFor<Args>, Meta>>;

/** A single-row read result that can also be compiled with `.prepare()`. */
export type PreparableSingleRead<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta,
	Args,
> = ThrowingResult<PayloadForArgs<Schema, Name, Args>> &
	PreparableResult<
		PreparedSingleStatement<
			PayloadForArgs<Schema, Name, Args>,
			PreparedParamsFor<Args>,
			Meta
		>
	>;

/**
 * Result returned by batch operations (`createMany`, `updateMany`, `deleteMany`).
 *
 * @typeParam T - The row type returned by the operation (may be `never` when
 *   the database driver does not support `RETURNING`).
 *
 * @example
 * ```ts
 * const result = await db.user.createMany({
 *   data: [{ name: 'A' }, { name: 'B' }],
 * });
 * console.log(result.count); // 2
 * ```
 */
export interface BatchResult<T> {
	/** Number of rows affected by the operation. */
	count: number;
	/** The affected rows, when the driver supports returning them. */
	data?: T[];
}

/**
 * Column name that can be used as a duplicate-skip target for a specific table.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type SkipDuplicatesColumn<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = Extract<keyof InsertModelFor<Schema, Name>, string>;

/**
 * Duplicate-skip option for `create` and `createMany` operations.
 *
 * - `true` ignores duplicate conflicts for any supported unique target.
 * - `readonly ColumnName[]` ignores duplicates only for the specified columns
 *   when the dialect supports explicit conflict targets.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 *
 * @example
 * ```ts
 * await db.user.create({
 *   data: { email: 'alice@example.com', name: 'Alice' },
 *   skipDuplicates: true,
 * });
 *
 * await db.user.create({
 *   data: { email: 'alice@example.com', name: 'Alice' },
 *   skipDuplicates: ['email'],
 * });
 * ```
 */
export type SkipDuplicatesOption<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = boolean | readonly SkipDuplicatesColumn<Schema, Name>[];

/**
 * Arguments for the `create` operation.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const args: CreateArgs<typeof relations, 'user'> = {
 *   data: { name: 'Alice', email: 'alice@example.com' },
 *   skipDuplicates: true,
 *   select: { id: true, name: true },
 *   meta: { requestId: 'abc-123' },
 * };
 * ```
 */
export interface CreateArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
	Generated extends string = never,
> {
	/** The row data to insert. */
	data: CreateDataInput<Schema, Name, Generated>;
	/** Optional duplicate-skip handling for unique / primary key violations. */
	skipDuplicates?: SkipDuplicatesOption<Schema, Name>;
	/** Optional column / relation projection for the returned row. */
	select?: SelectInput<Schema, Name>;
	/** Optional relation-only projection for the returned row. */
	include?: IncludeInput<Schema, Name>;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

/**
 * Arguments for the `update` operation.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const args: UpdateArgs<typeof relations, 'user'> = {
 *   where: { id: 1 },
 *   data: { name: 'Bob' },
 *   select: { id: true, name: true },
 * };
 * ```
 */
export interface UpdateArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
> {
	/** Filter identifying which row to update. */
	where: WhereArg<Schema, Name>;
	/** Partial column values to apply. */
	data: UpdateDataInput<Schema, Name>;
	/** Optional column / relation projection for the returned row. */
	select?: SelectInput<Schema, Name>;
	/** Optional relation-only projection for the returned row. */
	include?: IncludeInput<Schema, Name>;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

/**
 * Arguments for the `createMany` operation.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const result = await db.user.createMany({
 *   data: [
 *     { name: 'Alice', email: 'alice@example.com' },
 *     { name: 'Bob', email: 'bob@example.com' },
 *   ],
 *   skipDuplicates: true,
 * });
 * ```
 */
export interface CreateManyArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
	Generated extends string = never,
> {
	/** Array of row data to insert. */
	data: InsertInputFor<Schema, Name, Generated>[];
	/** Optional duplicate-skip handling for unique / primary key violations. */
	skipDuplicates?: SkipDuplicatesOption<Schema, Name>;
	/** Optional column / relation projection for returned rows. */
	select?: SelectInput<Schema, Name>;
	/** Optional relation-only projection for returned rows. */
	include?: IncludeInput<Schema, Name>;
	/** Optional batch size for chunked native execution. */
	batchSize?: number;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

/**
 * Arguments for the `updateMany` operation.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const result = await db.user.updateMany({
 *   where: { role: 'guest' },
 *   data: { active: false },
 * });
 * ```
 */
export interface UpdateManyArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
> {
	/** Filter for the rows to update. When omitted or it compiles to no condition (`{}`, only `undefined` values), nothing is updated and `count` is `0`. */
	where?: WhereArg<Schema, Name>;
	/** Partial column values to apply to every matched row. */
	data: UpdateScalarDataInput<Schema, Name>;
	/** Optional scalar projection for returned rows. */
	select?: ScalarSelectInput<Schema, Name>;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

/**
 * Extracts a Drizzle column instance for a given table and key.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name   - The table key within the schema.
 * @typeParam Key    - The column key. Defaults to all scalar keys.
 */
export type TableColumnFor<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Key extends ScalarKeysFor<Schema, Name> = ScalarKeysFor<Schema, Name>,
> = Extract<TableFor<Schema, Name>['_']['columns'][Key], AnyColumn>;

/**
 * Row shape for the `updateEach` operation. Extends the select model
 * with an index signature for arbitrary additional properties.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name   - The table key within the schema.
 */
export type UpdateEachRow<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = Partial<SelectModelFor<Schema, Name>> & Record<string, unknown>;

/**
 * Per-column update callback map for `updateEach`. Each key maps to a
 * function that receives the current row and returns the new value or
 * a SQL expression for that column.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name   - The table key within the schema.
 * @typeParam Row    - The row type passed to update callbacks.
 */
export type UpdateEachUpdateMap<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Row extends UpdateEachRow<Schema, Name>,
> = Partial<{
	[K in ScalarKeysFor<Schema, Name>]: (
		row: Row,
	) => K extends keyof TableFor<Schema, Name>
		? IsPgJsonbColumn<TableFor<Schema, Name>[K]> extends true
			? JsonbMutationField<SelectModelFor<Schema, Name>[K]>
			: K extends PgArrayKeysFor<Schema, Name>
				?
						| SelectModelFor<Schema, Name>[K]
						| PgArrayMutationInput<SelectModelFor<Schema, Name>[K]>
						| SQL
				: ScalarUpdateValue<SelectModelFor<Schema, Name>[K]> | SQL
		: ScalarUpdateValue<SelectModelFor<Schema, Name>[K]> | SQL;
}>;

/**
 * Arguments for the `updateEach` operation.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Row - Source row type inferred from `data`.
 *
 * @example
 * ```ts
 * const result = await db.user.updateEach({
 *   by: schema.user.id,
 *   data: [
 *     { id: 1, name: 'Alice Updated' },
 *     { id: 2, name: 'Bob Updated' },
 *   ],
 *   update: {
 *     name: (row) => row.name,
 *   },
 *   select: { id: true, name: true },
 * });
 * ```
 */
export interface UpdateEachArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
	Row extends UpdateEachRow<Schema, Name> = UpdateEachRow<Schema, Name>,
> {
	/** Column used to match each source row against existing records. */
	by: TableColumnFor<Schema, Name>;
	/** Source rows that drive the per-row updates. */
	data: Row[];
	/** Per-column callbacks that resolve the new value for each source row. */
	update: UpdateEachUpdateMap<Schema, Name, Row>;
	/** Optional extra filter combined with the generated `by in (...)` predicate. */
	where?: WhereArg<Schema, Name>;
	/** Optional scalar projection for returned rows. */
	select?: ScalarSelectInput<Schema, Name>;
	/** Empty-input handling. Defaults to `'return'`. */
	onEmpty?: 'return' | 'throw';
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

/**
 * Arguments for the `deleteMany` operation.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const result = await db.user.deleteMany({
 *   where: { role: 'guest' },
 * });
 * ```
 */
export interface DeleteManyArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
> {
	/** Filter for the rows to delete. When omitted or it compiles to no condition (`{}`, only `undefined` values), nothing is deleted and `count` is `0`. */
	where?: WhereArg<Schema, Name>;
	/** Optional scalar projection for returned rows. */
	select?: ScalarSelectInput<Schema, Name>;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

/**
 * Arguments for the `delete` operation.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const deleted = await db.user.delete({
 *   where: { id: 1 },
 *   select: { id: true, name: true },
 * });
 * ```
 */
export interface DeleteArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
> {
	/** Filter identifying which row to delete. */
	where: WhereArg<Schema, Name>;
	/** Optional column / relation projection for the returned row. */
	select?: SelectInput<Schema, Name>;
	/** Optional relation-only projection for the returned row. */
	include?: IncludeInput<Schema, Name>;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

/**
 * Arguments for the `upsert` operation.
 * Provides both the create and update payloads alongside a where clause
 * that determines whether to insert or update.
 *
 * When `where` pins the primary key, or holds only the columns of one unique
 * key, and `create` sets the same values, the upsert runs as one atomic
 * statement (`ON CONFLICT ... DO UPDATE` on PostgreSQL and SQLite). On MySQL,
 * `ON DUPLICATE KEY UPDATE` fires on any unique key, so it is used only when
 * the target is the table's only unique key and, for a unique key target,
 * the insert does not set the primary key. Other shapes read, then create or
 * update, which can hit a unique violation under concurrent calls.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const user = await db.user.upsert({
 *   where: { email: 'alice@example.com' },
 *   create: { name: 'Alice', email: 'alice@example.com' },
 *   update: { name: 'Alice Updated' },
 *   select: { id: true, name: true },
 * });
 * ```
 */
export interface UpsertArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
	Generated extends string = never,
> {
	/** Filter that determines whether to insert or update. */
	where: WhereArg<Schema, Name>;
	/** Row data used when no matching record exists. */
	create: CreateDataInput<Schema, Name, Generated>;
	/** Partial column values applied when a matching record exists. */
	update: UpdateDataInput<Schema, Name>;
	/** Optional column / relation projection for the returned row. */
	select?: SelectInput<Schema, Name>;
	/** Optional relation-only projection for the returned row. */
	include?: IncludeInput<Schema, Name>;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

/**
 * Extracts the column names from the insert model that can be used as conflict targets.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type UpsertManyTargetColumn<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = Extract<keyof InsertModelFor<Schema, Name>, string>;

/**
 * Defines the conflict target columns for `upsertMany`.
 * Can be a single column name or an array of column names.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type UpsertManyTarget<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> =
	| UpsertManyTargetColumn<Schema, Name>
	| readonly UpsertManyTargetColumn<Schema, Name>[];

/**
 * Defines the update values for columns when a conflict is detected.
 * Each key maps to either a direct value or a SQL expression.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type UpsertManyUpdateValue<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = Partial<{
	[K in UpsertManyTargetColumn<Schema, Name>]: K extends keyof TableFor<
		Schema,
		Name
	>
		? IsPgJsonbColumn<TableFor<Schema, Name>[K]> extends true
			? JsonbMutationField<
					SelectModelFor<Schema, Name>[K &
						keyof SelectModelFor<Schema, Name>]
				>
			: K extends PgArrayKeysFor<Schema, Name>
				?
						| InsertModelFor<Schema, Name>[K]
						| PgArrayMutationInput<InsertModelFor<Schema, Name>[K]>
						| SQL
				: ScalarUpdateValue<InsertModelFor<Schema, Name>[K]> | SQL
		: ScalarUpdateValue<InsertModelFor<Schema, Name>[K]> | SQL;
}>;

/**
 * Represents the `EXCLUDED` table columns for PostgreSQL/SQLite conflict resolution.
 * Each key maps to a SQL reference to the excluded (proposed) value.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type UpsertManyExcluded<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	[K in UpsertManyTargetColumn<Schema, Name>]: SQL;
};

/**
 * Maps conflict target column names to their Drizzle column objects.
 * Used internally to build update expressions with proper column references.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type UpsertManyTableColumns<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	[K in UpsertManyTargetColumn<Schema, Name>]: AnyColumn;
};

/**
 * Context object passed to custom update strategy callbacks in `upsertMany`.
 * Provides access to the excluded (conflicting) row values, SQL builder, and column references.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type UpsertManyUpdateContext<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	/** Reference to the proposed values that would have been inserted. */
	excluded: UpsertManyExcluded<Schema, Name>;
	/** Drizzle SQL template tag for building expressions. */
	sql: typeof import('drizzle-orm').sql;
	/** Column references for the target table. */
	table: UpsertManyTableColumns<Schema, Name>;
};

/**
 * Defines the update strategy for `upsertMany` when a conflict is detected.
 *
 * - `'all'`: Update all columns with the proposed values.
 * - `string[]`: Update only the specified columns.
 * - `object`: Static update values mapping column names to values or SQL expressions.
 * - `function`: Callback that receives the update context and returns dynamic update values.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type UpsertManyUpdateStrategy<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> =
	| 'all'
	| readonly UpsertManyTargetColumn<Schema, Name>[]
	| UpsertManyUpdateValue<Schema, Name>
	| ((
			context: UpsertManyUpdateContext<Schema, Name>,
	  ) => UpsertManyUpdateValue<Schema, Name>);

/**
 * Arguments for the `upsertMany` operation.
 *
 * Performs a native batch upsert using an explicit conflict target.
 * Designed for high-throughput write paths where a single statement is
 * preferred over repeated `upsert()` calls.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 *
 * @example
 * ```ts
 * const result = await db.user.upsertMany({
 *   data: [
 *     { id: 1, email: 'alice@example.com', name: 'Alice' },
 *     { id: 2, email: 'bob@example.com', name: 'Bob' },
 *   ],
 *   target: 'id',
 *   update: 'all',
 * });
 *
 * const projected = await db.user.upsertMany({
 *   data: [{ id: 1, email: 'alice@example.com', name: 'Alice Updated' }],
 *   target: ['email'],
 *   update: ['name'],
 *   select: { id: true, name: true },
 * });
 * ```
 */
export interface UpsertManyArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
	Generated extends string = never,
> {
	/** Rows to insert or update. */
	data: InsertInputFor<Schema, Name, Generated>[];
	/** Column or columns that define the conflict target. */
	target: UpsertManyTarget<Schema, Name>;
	/** Strategy used to build the update payload on conflict. */
	update: UpsertManyUpdateStrategy<Schema, Name>;
	/** Optional scalar projection for returned rows. */
	select?: ScalarSelectInput<Schema, Name>;
	/** Optional batch size for chunked native execution. */
	batchSize?: number;
	/** Optional condition on the existing row applied to the conflict update path. Not supported on MySQL. */
	where?: WhereArg<Schema, Name>;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to every SQL statement this call runs, for tracing. */
	comment?: string;
}

type RepositoryKey<Schema extends AnySchema> =
	| TableKey<Schema>
	| DbNameKey<Schema>;

type RepositorySourceKey<
	Schema extends AnySchema,
	Name extends RepositoryKey<Schema>,
> =
	Name extends TableKey<Schema>
		? Name
		: SourceKeyFromDbName<Schema, Extract<Name, string>>;

type KeysOfUnion<T> = T extends unknown ? keyof T : never;

type NoExtraKeys<Value, Shape> = [Value] extends [never]
	? unknown
	: Value extends SQLWrapper | Date
		? unknown
		: Value extends readonly (infer Entry)[]
			? NonNullable<Shape> extends readonly (infer ShapeEntry)[]
				? readonly NoExtraKeys<Entry, ShapeEntry>[]
				: unknown
			: Value extends object
				? {
						[
							K in Exclude<
								keyof Value,
								KeysOfUnion<NonNullable<Shape>>
							>
						]: never;
					}
				: unknown;

type ProjectionKey = 'include' | 'select';

type HasDefinedKey<Value, Key extends PropertyKey> = Key extends keyof Value
	? [Exclude<Value[Key], undefined>] extends [never]
		? false
		: true
	: false;

type HasSelectAndInclude<Value> = [Value] extends [never]
	? false
	: Value extends SQLWrapper | readonly unknown[]
		? false
		: Value extends object
			? HasDefinedKey<Value, 'select'> extends true
				? HasDefinedKey<Value, 'include'>
				: true extends {
							[K in Extract<keyof Value, ProjectionKey>]: {
								[
									Relation in keyof Value[K]
								]: HasSelectAndInclude<Value[K][Relation]>;
							}[keyof Value[K]];
					  }[Extract<keyof Value, ProjectionKey>]
					? true
					: false
			: false;

/**
 * Restores the checks TypeScript skips for inferred generic arguments:
 * unknown keys at the top level and inside `where`, `data`, `create`,
 * `update`, `select`, `include`, and `orderBy` are rejected, and `select`
 * and `include` cannot appear together at any relation level.
 */
type ArgsCheck<Args, Base> = [Base] extends [Args]
	? unknown
	: NoExtraKeys<Args, Base> &
			(HasSelectAndInclude<Args> extends true
				? {
						include: 'select and include cannot be used together at the same relation level';
					}
				: unknown) & {
				[
					K in Extract<
						keyof Args,
						| 'avg'
						| 'count'
						| 'create'
						| 'data'
						| 'include'
						| 'max'
						| 'min'
						| 'orderBy'
						| 'select'
						| 'sum'
						| 'update'
						| 'where'
					>
				]?: NoExtraKeys<
					Args[K],
					K extends KeysOfUnion<Base>
						? Base extends unknown
							? K extends keyof Base
								? Base[K]
								: never
							: never
						: never
				>;
			};

type BetterDrizzleClientExtensionShape = Record<string, unknown>;

/**
 * Signature of `client.extends(...)`, returning the extended client type.
 * Extension keys that override an existing client key are a type error.
 */
export type BetterDrizzleExtendsMethod<Client> = <
	Extension extends BetterDrizzleClientExtensionShape & {
		[K in keyof Client]?: never;
	},
>(
	extension: Extension | ((client: Client) => Extension | undefined),
) => ExtendedClient<Client, Extension>;

type TransactionParamsOf<Client> = Client extends {
	transaction: (...args: infer Params) => unknown;
}
	? Params
	: never;

type TransactionClientOf<Client> = Parameters<
	Extract<TransactionParamsOf<Client>[0], (tx: never) => unknown>
>[0];

type TransactionOptionsOf<Client> = NonNullable<TransactionParamsOf<Client>[1]>;

type ScopedMetaOf<Client> = Client extends {
	$withContext(meta: infer Meta): unknown;
}
	? Meta
	: never;

/**
 * A client plus an extension. The runtime reapplies extensions to
 * `$withContext()` clones, transaction clients, and later `extends()` calls,
 * so all of them keep the extension type.
 */
export type ExtendedClient<Client, Extension> = Omit<
	Client,
	'$withContext' | 'extends' | 'transaction'
> &
	Extension & {
		extends: BetterDrizzleExtendsMethod<ExtendedClient<Client, Extension>>;
		$withContext(
			meta: ScopedMetaOf<Client>,
		): ExtendedClient<Client, Extension>;
		transaction<T>(
			callback: (
				tx: ExtendedClient<TransactionClientOf<Client>, Extension>,
			) => Promise<T> | T,
			options?: TransactionOptionsOf<Client>,
		): Promise<T>;
	};

/**
 * A client without the `Hidden` table keys; `Repository` replaces its
 * `repository()` accessor. `$withContext()`, `extends()`, and transaction
 * clients derived from it hide the same keys.
 */
export type StrictClient<Client, Hidden extends PropertyKey, Repository> = Omit<
	Client,
	Hidden | '$withContext' | 'extends' | 'repository' | 'transaction'
> &
	Repository & {
		extends: BetterDrizzleExtendsMethod<
			StrictClient<Client, Hidden, Repository>
		>;
		$withContext(
			meta: ScopedMetaOf<Client>,
		): StrictClient<Client, Hidden, Repository>;
		transaction<T>(
			callback: (
				tx: StrictClient<
					TransactionClientOf<Client>,
					Hidden,
					Repository
				>,
			) => Promise<T> | T,
			options?: TransactionOptionsOf<Client>,
		): Promise<T>;
	};

/** `repository()` accepting only the table keys and database names not hidden. */
type StrictRepository<
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
	Hidden extends TableKey<Schema>,
> = {
	repository<
		Name extends Exclude<
			RepositoryKey<Schema>,
			Hidden | TableFor<Schema, Hidden>['_']['name']
		>,
	>(
		name: Name,
	): BetterDrizzleModelDelegate<
		Schema,
		RepositorySourceKey<Schema, Name>,
		Meta,
		Plugins
	>;
};

/**
 * The client type returned by {@link better}: {@link BetterDrizzleClient}
 * without the models plugins hide (the tenant plugin's `strict` option),
 * through properties and `repository()`.
 */
export type BetterRootClient<
	Schema extends AnySchema,
	Meta = import('./query').BetterMeta,
	Plugins extends readonly AnyPlugin[] = [],
> = [HiddenModelsOf<Plugins, Schema>] extends [never]
	? BetterDrizzleClient<Schema, Meta, Plugins>
	: StrictClient<
			BetterDrizzleClient<Schema, Meta, Plugins>,
			HiddenModelsOf<Plugins, Schema>,
			StrictRepository<
				Schema,
				Meta,
				Plugins,
				HiddenModelsOf<Plugins, Schema>
			>
		>;

/**
 * The fully-typed client returned by {@link better}. Provides a delegate for
 * every table in the schema plus a unified `repository()` accessor.
 *
 * Each table key (e.g. `db.user`) exposes a {@link BetterDrizzleModelDelegate}
 * with all CRUD and query methods. The client also provides raw SQL helpers
 * (`$raw`, `$executeRaw`, `$rawUnsafe`), a `transaction()` method, and a
 * `repository()` accessor for dynamic table lookups.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple provided via `options.plugins`.
 *
 * @example
 * ```ts
 * import { better } from 'better-drizzle';
 * import { drizzle } from 'drizzle-orm/better-sqlite3';
 * import { relations } from './relations';
 *
 * const raw = drizzle('file:local.db', { relations });
 * const db = better(raw);
 *
 * // Direct table access
 * const users = await db.user.findMany({ where: { active: true } });
 *
 * // Dynamic repository lookup
 * const repo = db.repository('user');
 * const user = await repo.findFirst({ where: { id: 1 } });
 * ```
 */
export type BetterDrizzleClient<
	Schema extends AnySchema,
	Meta = import('./query').BetterMeta,
	Plugins extends readonly AnyPlugin[] = [],
> = BetterDrizzleClientByTableWithPlugins<Schema, Meta, Plugins> &
	ClientExtensionsOf<Plugins, Schema, Meta> & {
		/**
		 * Extends the current client with custom properties and helper methods.
		 *
		 * The same extension is reapplied to future `$withContext()` and
		 * `transaction()` clients derived from this instance.
		 *
		 * Pass a plain object for static values, or a callback when the extension
		 * needs to close over the bound client instance.
		 */
		extends: BetterDrizzleExtendsMethod<
			BetterDrizzleClient<Schema, Meta, Plugins>
		>;
		/**
		 * Returns a cloned client with default metadata merged into every
		 * operation, raw query, and transaction created from it.
		 *
		 * Per-call `meta` values override matching keys from this scoped context.
		 *
		 * @param meta - Default metadata to merge into subsequent calls.
		 * @returns A new client bound to the merged scoped metadata.
		 */
		$withContext(
			meta: Partial<Meta>,
		): BetterDrizzleClient<Schema, Meta, Plugins>;
		/**
		 * Executes a safe raw SQL query and returns rows.
		 *
		 * Accepts a tagged template literal or a Drizzle `sql` object.
		 * Raw queries bypass model transforms and CRUD hooks.
		 *
		 * @typeParam Row - The expected row shape.
		 * @param query - A tagged template or Drizzle SQL object.
		 * @param params - Interpolated values when using a tagged template.
		 * @returns A promise resolving to an array of rows.
		 *
		 * @example
		 * ```ts
		 * // Tagged template
		 * const rows = await db.$raw`SELECT * FROM users WHERE id = ${1}`;
		 *
		 * // Drizzle sql object
		 * import { sql } from 'drizzle-orm';
		 * const rows = await db.$raw(sql`SELECT * FROM users WHERE id = ${1}`);
		 * ```
		 */
		$raw<Row = unknown>(
			query: TemplateStringsArray,
			...params: unknown[]
		): Promise<Row[]>;
		/**
		 * Executes a safe raw SQL query and returns rows.
		 *
		 * @typeParam Row - The expected row shape.
		 * @param query - A Drizzle SQL object or SQLWrapper.
		 * @returns A promise resolving to an array of rows.
		 *
		 * @example
		 * ```ts
		 * import { sql } from 'drizzle-orm';
		 * const rows = await db.$raw<{ id: number }>(sql`SELECT id FROM users`);
		 * ```
		 */
		$raw<Row = unknown>(query: RawSql): Promise<Row[]>;
		/**
		 * Executes a safe raw SQL query and returns mapped rows.
		 *
		 * @typeParam Row - The raw row shape from the driver.
		 * @typeParam Mapped - The output row shape after mapping.
		 * @param query - A Drizzle SQL object or SQLWrapper.
		 * @param options - Raw options including a `map` function.
		 * @returns A promise resolving to an array of mapped rows.
		 *
		 * @example
		 * ```ts
		 * import { sql } from 'drizzle-orm';
		 * const users = await db.$raw(
		 *   sql`SELECT * FROM users`,
		 *   { map: (row) => ({ ...row, name: row.name.toUpperCase() }) },
		 * );
		 * ```
		 */
		$raw<Row = unknown, Mapped = Row>(
			query: RawSql,
			options: RawOptions<Row, Mapped, Meta>,
		): Promise<Mapped[]>;
		/**
		 * Executes a safe raw SQL statement (INSERT, UPDATE, DELETE) and
		 * returns a normalized result with `rowsAffected`.
		 *
		 * @param query - A tagged template or Drizzle SQL object.
		 * @param params - Interpolated values when using a tagged template.
		 * @returns A promise resolving to `{ rowsAffected: number }`.
		 *
		 * @example
		 * ```ts
		 * const result = await db.$executeRaw`UPDATE users SET active = ${true}`;
		 * console.log(result.rowsAffected);
		 * ```
		 */
		$executeRaw(
			query: TemplateStringsArray,
			...params: unknown[]
		): Promise<RawExecutionResult>;
		/**
		 * Executes a safe raw SQL statement and returns a normalized result.
		 *
		 * @param query - A Drizzle SQL object or SQLWrapper.
		 * @param options - Optional raw options.
		 * @returns A promise resolving to `{ rowsAffected: number }`.
		 *
		 * @example
		 * ```ts
		 * import { sql } from 'drizzle-orm';
		 * const result = await db.$executeRaw(sql`DELETE FROM users WHERE active = false`);
		 * ```
		 */
		$executeRaw(
			query: RawSql,
			options?: RawOptions<unknown, unknown, Meta>,
		): Promise<RawExecutionResult>;
		/**
		 * Executes a raw SQL string with optional parameter bindings.
		 *
		 * **Requires** `raw.allowUnsafe: true` in the client options.
		 * Use `?` placeholders for parameters.
		 *
		 * @typeParam Row - The expected row shape.
		 * @param query - A raw SQL string with `?` placeholders.
		 * @param params - Parameter values to bind.
		 * @returns A promise resolving to an array of rows.
		 *
		 * @example
		 * ```ts
		 * const users = await db.$rawUnsafe('SELECT * FROM users WHERE id = ?', [1]);
		 * ```
		 */
		$rawUnsafe<Row = unknown>(
			query: string,
			params?: unknown[],
		): Promise<Row[]>;
		/**
		 * Executes a raw SQL string and returns mapped rows.
		 *
		 * @typeParam Row - The raw row shape from the driver.
		 * @typeParam Mapped - The output row shape after mapping.
		 * @param query - A raw SQL string with `?` placeholders.
		 * @param params - Parameter values to bind.
		 * @param options - Raw options including a `map` function.
		 * @returns A promise resolving to an array of mapped rows.
		 *
		 * @example
		 * ```ts
		 * const users = await db.$rawUnsafe(
		 *   'SELECT * FROM users WHERE id = ?',
		 *   [1],
		 *   { map: (row) => ({ ...row, name: row.name.toUpperCase() }) },
		 * );
		 * ```
		 */
		$rawUnsafe<Row = unknown, Mapped = Row>(
			query: string,
			params: unknown[] | undefined,
			options: RawOptions<Row, Mapped, Meta>,
		): Promise<Mapped[]>;
		/**
		 * Runs the callback inside a database transaction and returns its result.
		 *
		 * The transaction client passed to the callback is a full
		 * {@link BetterDrizzleTransactionClient} with `transaction()`, `rollback()`,
		 * `afterCommit()`, and `afterRollback()` methods.
		 *
		 * Nested calls create savepoints automatically.
		 *
		 * @typeParam T - The return type of the callback.
		 * @param callback - A function receiving the transaction client.
		 * @param options - Optional transaction options (isolation, retries, timeout, etc.).
		 * @returns A promise resolving to the callback's return value.
		 *
		 * @example
		 * ```ts
		 * const result = await db.transaction(async (tx) => {
		 *   const user = await tx.user.findFirst({ where: { id: 1 } });
		 *   await tx.user.update({ where: { id: 1 }, data: { active: false } });
		 *   return user;
		 * });
		 *
		 * // With options
		 * await db.transaction(async (tx) => {
		 *   // ...
		 * }, { isolationLevel: 'serializable', timeoutMs: 5000 });
		 * ```
		 */
		transaction<T>(
			callback: (
				tx: BetterDrizzleTransactionClient<Schema, Meta, Plugins>,
			) => Promise<T> | T,
			options?: TransactionOptions & { meta?: Meta },
		): Promise<T>;
		/**
		 * Registers a callback to run after the active transaction commits.
		 * On the root client, outside a transaction, it throws the explicit
		 * Better Drizzle error; use `tx.afterCommit()` inside `transaction()`.
		 */
		afterCommit(callback: () => unknown | Promise<unknown>): void;
		/**
		 * Registers a callback to run after the active transaction rolls back.
		 * On the root client, outside a transaction, it throws the explicit
		 * Better Drizzle error; use `tx.afterRollback()` inside `transaction()`.
		 */
		afterRollback(callback: () => unknown | Promise<unknown>): void;
		/**
		 * Retrieves the model delegate for the given repository name.
		 *
		 * The name can be either the TypeScript table key (e.g. `"user"`)
		 * or the database table name (e.g. `"users"`). Throws if no
		 * matching repository is found.
		 *
		 * @typeParam Name - The table key or database name to resolve.
		 * @param name - Table key or database name.
		 * @returns The model delegate for the specified table.
		 *
		 * @example
		 * ```ts
		 * // By TypeScript key
		 * const userRepo = db.repository('user');
		 * await userRepo.create({ data: { name: 'Alice' } });
		 *
		 * // By database name
		 * const userRepo = db.repository('users');
		 * await userRepo.findMany();
		 * ```
		 */
		repository<Name extends RepositoryKey<Schema>>(
			name: Name,
		): BetterDrizzleModelDelegate<
			Schema,
			RepositorySourceKey<Schema, Name>,
			Meta,
			Plugins
		>;
	};

type BetterDrizzleClientByTableWithPlugins<
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
> = {
	[K in TableKey<Schema>]: BetterDrizzleModelDelegate<
		Schema,
		K,
		Meta,
		Plugins
	>;
};

/**
 * Model delegate providing all CRUD and query methods for a single table.
 * Each method is fully typed against the table's select/insert models and the
 * provided query arguments.
 *
 * Access delegates via direct table keys (e.g. `db.user`) or through
 * {@link BetterDrizzleClient.repository}.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 * @typeParam Meta - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple.
 * @typeParam ModelExtension - Extra properties added by plugins via `extendModel`.
 *
 * @example
 * ```ts
 * const user = db.user;
 *
 * // CRUD
 * await user.create({ data: { name: 'Alice', email: 'alice@example.com' } });
 * await user.findMany({ where: { active: true } });
 * await user.update({ where: { id: 1 }, data: { name: 'Bob' } });
 * await user.delete({ where: { id: 1 } });
 *
 * // Batch operations
 * await user.createMany({ data: [{ name: 'A' }, { name: 'B' }] });
 * await user.updateEach({
 *   by: schema.users.id,
 *   data: [{ id: 1, active: false }],
 *   update: { active: (row) => row.active },
 * });
 * await user.updateMany({ data: { active: false } });
 * await user.deleteMany({ where: { role: 'guest' } });
 *
 * // Queries
 * await user.findFirst({ where: { email: 'alice@example.com' } });
 * await user.findUnique({ where: { id: 1 } });
 * await user.findOne({ where: { id: 1 } });
 * await user.count({ where: { active: true } });
 * await user.exists({ where: { email: 'test@example.com' } });
 * await user.paginate({ limit: 10, orderBy: { name: 'asc' } });
 *
 * // Upsert
 * await user.upsert({
 *   where: { id: 1 },
 *   create: { name: 'Alice', email: 'alice@example.com' },
 *   update: { name: 'Alice Updated' },
 * });
 * ```
 */
export type BetterDrizzleModelDelegate<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = import('./query').BetterMeta,
	Plugins extends readonly AnyPlugin[] = [],
	ModelExtension extends Record<string, unknown> = ModelExtensionsOf<
		Plugins,
		Schema,
		Name,
		Meta
	>,
> = {
	/**
	 * Internal model metadata useful for plugins.
	 *
	 * @property dbName - The database table name.
	 * @property name - The TypeScript table key.
	 * @method hasColumn - Checks whether a column exists on this table.
	 */
	$model: {
		dbName: string;
		/** Checks whether a column with the given name exists on this table. */
		hasColumn(column: string): boolean;
		name: Name;
	};
	/**
	 * Ephemeral plugin state carried by cloned delegates.
	 *
	 * Use `$withState()` to create a delegate with merged plugin state,
	 * and `$withoutPlugins()` to bypass plugin hooks and transforms.
	 */
	$state: PluginState;
	/**
	 * Returns a cloned delegate with merged plugin state.
	 *
	 * Useful when plugins need to carry per-request or per-operation state
	 * through the delegate without mutating the original.
	 *
	 * @param state - Plugin state to merge into the cloned delegate.
	 * @returns A new delegate with the merged state.
	 *
	 * @example
	 * ```ts
	 * const traced = db.user.$withState({ traceId: 'abc-123' });
	 * await traced.findMany(); // plugins can read traceId from state
	 * ```
	 */
	$withState(
		state: PluginState,
	): BetterDrizzleModelDelegate<Schema, Name, Meta, Plugins, ModelExtension>;
	/**
	 * Returns a cloned delegate that bypasses plugin hooks and transforms.
	 *
	 * Useful when you need to perform a raw operation without triggering
	 * plugin logic (e.g. soft-delete filters). Model scopes declared by
	 * plugins (for example a tenant) are dropped too unless `keepScopes` is set.
	 *
	 * @param options - `keepScopes: true` keeps the client's model scopes.
	 * @returns A new delegate with all plugin hooks and transforms disabled.
	 *
	 * @example
	 * ```ts
	 * // Find all users, including soft-deleted ones
	 * const allUsers = await db.user.$withoutPlugins().findMany();
	 * ```
	 */
	$withoutPlugins(options?: {
		keepScopes?: boolean;
	}): BetterDrizzleModelDelegate<Schema, Name, Meta, Plugins, ModelExtension>;
	/**
	 * Compiles a typed `where` into a Drizzle `SQL` condition so it can be
	 * reused in raw Drizzle queries, joins, and subqueries.
	 *
	 * Pure compilation: plugin filters (for example soft-delete visibility)
	 * are not applied. Returns `undefined` for an empty `where`, which Drizzle
	 * treats as no filter.
	 *
	 * @param where - The same `where` accepted by `findMany`.
	 * @returns The compiled condition, or `undefined` when there is no filter.
	 *
	 * @example
	 * ```ts
	 * const rows = await db.select().from(users).where(client.users.$where({ id }));
	 * ```
	 */
	$where(where?: WhereArg<Schema, Name>): SQL | undefined;
	/**
	 * Counts the number of matching rows.
	 *
	 * @param args - Optional filter and cursor arguments.
	 * @returns A promise resolving to the count of matching rows.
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
	count<
		Args extends OperationArgsWithPlugins<
			import('./query').CountArgs<Schema, Name, Meta>,
			Plugins,
			'count'
		> = never,
	>(
		args?: Args &
			NoInfer<
				OperationArgsWithPlugins<
					import('./query').CountArgs<Schema, Name, Meta>,
					Plugins,
					'count'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							import('./query').CountArgs<Schema, Name, Meta>,
							Plugins,
							'count'
						>
					>
			>,
	): PreparableRead<import('./aggregate').CountResultFor<Args>, Meta, Args>;
	/**
	 * Aggregates the matching rows: `count`, `sum`, `avg`, `min`, and `max`.
	 * `orderBy`, `take`, `skip`, and `cursor` narrow the rows first.
	 *
	 * @example
	 * ```ts
	 * const stats = await db.orders.aggregate({
	 *   where: { status: 'paid' },
	 *   count: true,
	 *   sum: { total: true },
	 *   avg: { total: true },
	 * });
	 * // { count: 120, sum: { total: '15430.50' }, avg: { total: '128.59' } }
	 * ```
	 */
	aggregate<
		Args extends OperationArgsWithPlugins<
			import('./aggregate').AggregateArgs<Schema, Name, Meta>,
			Plugins,
			'aggregate'
		>,
	>(
		args?: Args &
			NoInfer<
				OperationArgsWithPlugins<
					import('./aggregate').AggregateArgs<Schema, Name, Meta>,
					Plugins,
					'aggregate'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							import('./aggregate').AggregateArgs<
								Schema,
								Name,
								Meta
							>,
							Plugins,
							'aggregate'
						>
					>
			>,
	): PreparableRead<
		import('./aggregate').AggregateResult<Schema, Name, Args>,
		Meta,
		Args
	>;
	/**
	 * Groups the matching rows by one or more fields and aggregates each
	 * group. `having` filters groups; `take` and `skip` require `orderBy`.
	 *
	 * @example
	 * ```ts
	 * const byCountry = await db.orders.groupBy({
	 *   by: ['country'],
	 *   count: true,
	 *   sum: { total: true },
	 *   having: { total: { sum: { gt: 1000 } } },
	 *   orderBy: { sum: { total: 'desc' } },
	 * });
	 * // [{ country: 'BR', count: 80, sum: { total: '10200.00' } }, ...]
	 * ```
	 */
	groupBy<
		Args extends OperationArgsWithPlugins<
			import('./aggregate').GroupByArgs<Schema, Name, Meta>,
			Plugins,
			'groupBy'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					import('./aggregate').GroupByArgs<Schema, Name, Meta>,
					Plugins,
					'groupBy'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							import('./aggregate').GroupByArgs<
								Schema,
								Name,
								Meta
							>,
							Plugins,
							'groupBy'
						>
					>
			>,
	): PreparableRead<
		import('./aggregate').GroupByResult<Schema, Name, Args>[],
		Meta,
		Args
	>;
	/**
	 * Returns `true` when at least one matching row exists.
	 *
	 * More efficient than `count` when you only need to check existence.
	 *
	 * @param args - Optional filter and cursor arguments.
	 * @returns A promise resolving to `true` if a match exists, `false` otherwise.
	 *
	 * @example
	 * ```ts
	 * const hasAdmin = await db.user.exists({
	 *   where: { role: 'admin' },
	 * });
	 * ```
	 */
	exists<
		Args extends OperationArgsWithPlugins<
			import('./query').ExistsArgs<Schema, Name, Meta>,
			Plugins,
			'exists'
		>,
	>(
		args?: Args &
			NoInfer<
				OperationArgsWithPlugins<
					import('./query').ExistsArgs<Schema, Name, Meta>,
					Plugins,
					'exists'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							import('./query').ExistsArgs<Schema, Name, Meta>,
							Plugins,
							'exists'
						>
					>
			>,
	): PreparableRead<boolean, Meta, Args>;
	/**
	 * Inserts a single row and returns the created record.
	 *
	 * When `skipDuplicates` is enabled, returns `null` if the insert was
	 * skipped due to a duplicate conflict. By default, duplicate conflicts
	 * throw.
	 *
	 * @param args - The row data and optional duplicate-skip/select/include options.
	 * @returns A promise resolving to the created row, or `null` when
	 *   `skipDuplicates` skips the insert.
	 *
	 * @example
	 * ```ts
	 * // Basic create
	 * const user = await db.user.create({
	 *   data: { name: 'Alice', email: 'alice@example.com' },
	 * });
	 *
	 * // Create with conflict handling
	 * const user = await db.user.create({
	 *   data: { id: 1, name: 'Alice' },
	 *   skipDuplicates: true,
	 * });
	 *
	 * // Create with specific duplicate targets
	 * const user = await db.user.create({
	 *   data: { email: 'alice@example.com', name: 'Alice' },
	 *   skipDuplicates: ['email'],
	 * });
	 *
	 * // Create with relation inclusion
	 * const user = await db.user.create({
	 *   data: { name: 'Alice', email: 'alice@example.com' },
	 *   include: { posts: true },
	 * });
	 * ```
	 */
	create<
		Args extends OperationArgsWithPlugins<
			CreateArgs<
				Schema,
				Name,
				Meta,
				GeneratedColumnsOf<Plugins, Schema, Name>
			>,
			Plugins,
			'create'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					CreateArgs<
						Schema,
						Name,
						Meta,
						GeneratedColumnsOf<Plugins, Schema, Name>
					>,
					Plugins,
					'create'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							CreateArgs<
								Schema,
								Name,
								Meta,
								GeneratedColumnsOf<Plugins, Schema, Name>
							>,
							Plugins,
							'create'
						>
					>
			>,
	): Promise<
		Args extends { skipDuplicates: infer Skip }
			? Skip extends false | undefined
				? PayloadForArgs<Schema, Name, Args>
				: PayloadForArgs<Schema, Name, Args> | null
			: PayloadForArgs<Schema, Name, Args>
	>;
	/**
	 * Inserts multiple rows in a single statement, or one statement per
	 * `batchSize` rows.
	 *
	 * Returns a `BatchResult` with `count` reflecting the number of rows
	 * actually inserted. When `skipDuplicates` is enabled, skipped rows are not
	 * counted.
	 *
	 * @param args - The array of row data and optional duplicate-skip/select/
	 *   `batchSize` options.
	 * @returns A promise resolving to `{ count, data? }`.
	 *
	 * @example
	 * ```ts
	 * const result = await db.user.createMany({
	 *   data: [
	 *     { name: 'Alice', email: 'alice@example.com' },
	 *     { name: 'Bob', email: 'bob@example.com' },
	 *   ],
	 * });
	 * console.log(result.count); // 2
	 *
	 * // With conflict handling
	 * const result = await db.user.createMany({
	 *   data: [{ name: 'Alice', email: 'alice@example.com' }],
	 *   skipDuplicates: true,
	 * });
	 * ```
	 */
	createMany<
		Args extends OperationArgsWithPlugins<
			CreateManyArgs<
				Schema,
				Name,
				Meta,
				GeneratedColumnsOf<Plugins, Schema, Name>
			>,
			Plugins,
			'createMany'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					CreateManyArgs<
						Schema,
						Name,
						Meta,
						GeneratedColumnsOf<Plugins, Schema, Name>
					>,
					Plugins,
					'createMany'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							CreateManyArgs<
								Schema,
								Name,
								Meta,
								GeneratedColumnsOf<Plugins, Schema, Name>
							>,
							Plugins,
							'createMany'
						>
					>
			>,
	): Promise<BatchResult<PayloadForArgs<Schema, Name, Args>>>;
	/**
	 * Inserts a row if no match is found, otherwise updates it.
	 *
	 * Runs one native conflict-update statement (`ON CONFLICT DO UPDATE`, or
	 * `ON DUPLICATE KEY UPDATE` on MySQL tables without another unique key)
	 * when `where` pins the full primary key and `create` sets the same key
	 * values. Otherwise it reads first, then updates or inserts in separate
	 * statements, which is not atomic under concurrent writers.
	 *
	 * @param args - The where filter, create data, update data, and optional
	 *   select/include options.
	 * @returns A promise resolving to the inserted or updated row.
	 *
	 * @example
	 * ```ts
	 * const user = await db.user.upsert({
	 *   where: { email: 'alice@example.com' },
	 *   create: { name: 'Alice', email: 'alice@example.com', role: 'user' },
	 *   update: { name: 'Alice Updated' },
	 * });
	 *
	 * // With select
	 * const user = await db.user.upsert({
	 *   where: { email: 'alice@example.com' },
	 *   create: { name: 'Alice', email: 'alice@example.com' },
	 *   update: { name: 'Alice Updated' },
	 *   select: { id: true, name: true },
	 * });
	 * ```
	 */
	upsert<
		Args extends OperationArgsWithPlugins<
			UpsertArgs<
				Schema,
				Name,
				Meta,
				GeneratedColumnsOf<Plugins, Schema, Name>
			>,
			Plugins,
			'upsert'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					UpsertArgs<
						Schema,
						Name,
						Meta,
						GeneratedColumnsOf<Plugins, Schema, Name>
					>,
					Plugins,
					'upsert'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							UpsertArgs<
								Schema,
								Name,
								Meta,
								GeneratedColumnsOf<Plugins, Schema, Name>
							>,
							Plugins,
							'upsert'
						>
					>
			>,
	): Promise<PayloadForArgs<Schema, Name, Args>>;
	/**
	 * Performs a native batch upsert against an explicit conflict target.
	 *
	 * Returns a `BatchResult` with `count` reflecting the number of rows
	 * inserted or updated by the statement (on MySQL, the number of rows
	 * sent). Supports `select`, but not relation `include`, to keep the hot
	 * path as direct as possible.
	 *
	 * @param args - Batch upsert rows, conflict target, update strategy, and
	 *   optional `select` / `batchSize` / `where` options.
	 * @returns A promise resolving to `{ count, data? }`.
	 *
	 * @example
	 * ```ts
	 * const result = await db.user.upsertMany({
	 *   data: [
	 *     { id: 1, email: 'alice@example.com', name: 'Alice' },
	 *     { id: 2, email: 'bob@example.com', name: 'Bob' },
	 *   ],
	 *   target: 'id',
	 *   update: 'all',
	 * });
	 *
	 * const projected = await db.user.upsertMany({
	 *   data: [{ id: 1, email: 'alice@example.com', name: 'Alice Updated' }],
	 *   target: ['email'],
	 *   update: ['name'],
	 *   select: { id: true, name: true },
	 * });
	 * ```
	 */
	upsertMany<
		Args extends OperationArgsWithPlugins<
			UpsertManyArgs<
				Schema,
				Name,
				Meta,
				GeneratedColumnsOf<Plugins, Schema, Name>
			>,
			Plugins,
			'upsertMany'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					UpsertManyArgs<
						Schema,
						Name,
						Meta,
						GeneratedColumnsOf<Plugins, Schema, Name>
					>,
					Plugins,
					'upsertMany'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							UpsertManyArgs<
								Schema,
								Name,
								Meta,
								GeneratedColumnsOf<Plugins, Schema, Name>
							>,
							Plugins,
							'upsertMany'
						>
					>
			>,
	): Promise<BatchResult<PayloadForArgs<Schema, Name, Args>>>;
	/**
	 * Returns all matching rows.
	 *
	 * @param args - Optional filter, projection, ordering, and pagination arguments.
	 * @returns A promise resolving to an array of matching rows.
	 *
	 * @example
	 * ```ts
	 * // All users
	 * const users = await db.user.findMany();
	 *
	 * // With filter
	 * const activeUsers = await db.user.findMany({
	 *   where: { active: true },
	 * });
	 *
	 * // With select (column projection)
	 * const users = await db.user.findMany({
	 *   select: { id: true, name: true },
	 * });
	 *
	 * // With relations
	 * const usersWithPosts = await db.user.findMany({
	 *   include: { posts: true },
	 * });
	 *
	 * // With ordering and pagination
	 * const users = await db.user.findMany({
	 *   where: { role: 'user' },
	 *   orderBy: { name: 'asc' },
	 *   take: 10,
	 *   skip: 0,
	 * });
	 * ```
	 */
	findMany<
		Args extends OperationArgsWithPlugins<
			QueryArgs<Schema, Name, Meta>,
			Plugins,
			'findMany'
		>,
	>(
		args?: Args &
			NoInfer<
				OperationArgsWithPlugins<
					QueryArgs<Schema, Name, Meta>,
					Plugins,
					'findMany'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							QueryArgs<Schema, Name, Meta>,
							Plugins,
							'findMany'
						>
					>
			>,
	): PreparableRead<PayloadForArgs<Schema, Name, Args>[], Meta, Args>;
	/**
	 * Updates at most one matching row (even when `where` matches several;
	 * use `updateMany` for all) and returns the updated record.
	 *
	 * Returns a `ThrowingWriteResult` – if no row matches, calling `.throw()`
	 * on the result will throw a `BetterDrizzleError`. Without `.throw()`,
	 * the result resolves to `null` when no row is found.
	 *
	 * @param args - The where filter, partial data, and optional select/include.
	 * @returns A throwing-aware promise resolving to the updated row or `null`.
	 *
	 * @example
	 * ```ts
	 * // Update and get result (null if not found)
	 * const updated = await db.user.update({
	 *   where: { id: 1 },
	 *   data: { name: 'Bob' },
	 * });
	 *
	 * // Update or throw if not found
	 * const updated = await db.user.update({
	 *   where: { id: 1 },
	 *   data: { name: 'Bob' },
	 * }).throw();
	 *
	 * // Update with select
	 * const updated = await db.user.update({
	 *   where: { id: 1 },
	 *   data: { name: 'Bob' },
	 *   select: { id: true, name: true },
	 * });
	 * ```
	 */
	update<
		Args extends OperationArgsWithPlugins<
			UpdateArgs<Schema, Name, Meta>,
			Plugins,
			'update'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					UpdateArgs<Schema, Name, Meta>,
					Plugins,
					'update'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							UpdateArgs<Schema, Name, Meta>,
							Plugins,
							'update'
						>
					>
			>,
	): ThrowingWriteResult<PayloadForArgs<Schema, Name, Args>>;
	/**
	 * Updates all matching rows and returns the affected count and rows when supported.
	 *
	 * A `where` that is omitted or compiles to no condition is a no-op that
	 * resolves to `{ count: 0 }`.
	 * To update every row, pass a condition that matches every row, or use
	 * Drizzle directly.
	 *
	 * @param args - Filter and partial data.
	 * @returns A promise resolving to `{ count, data? }` with the affected rows.
	 *
	 * @example
	 * ```ts
	 * const result = await db.user.updateMany({
	 *   where: { role: 'guest' },
	 *   data: { active: false },
	 * });
	 * console.log(result.count);
	 * ```
	 */
	updateMany<
		Args extends OperationArgsWithPlugins<
			UpdateManyArgs<Schema, Name, Meta>,
			Plugins,
			'updateMany'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					UpdateManyArgs<Schema, Name, Meta>,
					Plugins,
					'updateMany'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							UpdateManyArgs<Schema, Name, Meta>,
							Plugins,
							'updateMany'
						>
					>
			>,
	): Promise<BatchResult<PayloadForArgs<Schema, Name, Args>>>;
	/**
	 * Updates multiple rows with different values in one statement.
	 *
	 * Uses the provided `by` column to build `CASE` expressions per updated
	 * column. Supports scalar `select`, but not relation `include`.
	 *
	 * @param args - Match column, source rows, update callbacks, and optional
	 *   `where` / `select` / `onEmpty` options.
	 * @returns A promise resolving to `{ count, data? }`.
	 */
	updateEach<
		Row extends UpdateEachRow<Schema, Name>,
		Args extends OperationArgsWithPlugins<
			UpdateEachArgs<Schema, Name, Meta, Row>,
			Plugins,
			'updateEach'
		>,
	>(
		// `data` is the inference site for `Row`, so callbacks see the real rows.
		args: Args & { data: Row[] } & NoInfer<
				OperationArgsWithPlugins<
					UpdateEachArgs<Schema, Name, Meta, Row>,
					Plugins,
					'updateEach'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							UpdateEachArgs<Schema, Name, Meta, Row>,
							Plugins,
							'updateEach'
						>
					>
			>,
	): Promise<BatchResult<PayloadForArgs<Schema, Name, Args>>>;
	/**
	 * Returns the first matching row (alias for {@link findFirst}).
	 *
	 * Returns a `ThrowingResult` – call `.throw()` to throw when no row is found.
	 *
	 * @param args - Optional filter, projection, ordering, and cursor arguments.
	 * @returns A throwing-aware promise resolving to the first matching row or `null`.
	 *
	 * @example
	 * ```ts
	 * const user = await db.user.findOne({
	 *   where: { email: 'alice@example.com' },
	 * });
	 *
	 * // Or throw if not found
	 * const user = await db.user.findOne({
	 *   where: { email: 'alice@example.com' },
	 * }).throw();
	 * ```
	 */
	findOne<
		Args extends OperationArgsWithPlugins<
			QueryArgs<Schema, Name, Meta>,
			Plugins,
			'findOne'
		>,
	>(
		args?: Args &
			NoInfer<
				OperationArgsWithPlugins<
					QueryArgs<Schema, Name, Meta>,
					Plugins,
					'findOne'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							QueryArgs<Schema, Name, Meta>,
							Plugins,
							'findOne'
						>
					>
			>,
	): PreparableSingleRead<Schema, Name, Meta, Args>;
	/**
	 * Returns the first matching row.
	 *
	 * Returns a `ThrowingResult` – call `.throw()` to throw when no row is found.
	 *
	 * @param args - Optional filter, projection, ordering, and cursor arguments.
	 * @returns A throwing-aware promise resolving to the first matching row or `null`.
	 *
	 * @example
	 * ```ts
	 * const user = await db.user.findFirst({
	 *   where: { role: 'admin' },
	 *   orderBy: { createdAt: 'desc' },
	 * });
	 *
	 * // Throw if not found
	 * const user = await db.user.findFirst({
	 *   where: { role: 'admin' },
	 * }).throw();
	 * ```
	 */
	findFirst<
		Args extends OperationArgsWithPlugins<
			QueryArgs<Schema, Name, Meta>,
			Plugins,
			'findFirst'
		>,
	>(
		args?: Args &
			NoInfer<
				OperationArgsWithPlugins<
					QueryArgs<Schema, Name, Meta>,
					Plugins,
					'findFirst'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							QueryArgs<Schema, Name, Meta>,
							Plugins,
							'findFirst'
						>
					>
			>,
	): PreparableSingleRead<Schema, Name, Meta, Args>;
	/**
	 * Returns the row matching `where`, or `null` when none matches.
	 *
	 * `where` must pin one row: equality on every primary key column, on a
	 * unique column, or on every column of a composite unique key (a
	 * `param()` counts). Otherwise it throws `UNIQUE_WHERE_REQUIRED` before
	 * any SQL, including for `.prepare()` and `.explain()`; an `undefined`
	 * value does not pin. Returns a `ThrowingResult` – call `.throw()` to
	 * throw when no row is found.
	 *
	 * @param args - Filter, projection, ordering, and cursor arguments.
	 * @returns A throwing-aware promise resolving to the matching row or `null`.
	 *
	 * @example
	 * ```ts
	 * const user = await db.user.findUnique({
	 *   where: { id: 1 },
	 * });
	 *
	 * // Throw if not found
	 * const user = await db.user.findUnique({
	 *   where: { id: 1 },
	 * }).throw();
	 *
	 * // With relations
	 * const user = await db.user.findUnique({
	 *   where: { id: 1 },
	 *   include: { posts: true },
	 * });
	 * ```
	 */
	findUnique<
		Args extends OperationArgsWithPlugins<
			QueryArgs<Schema, Name, Meta>,
			Plugins,
			'findUnique'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					QueryArgs<Schema, Name, Meta>,
					Plugins,
					'findUnique'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							QueryArgs<Schema, Name, Meta>,
							Plugins,
							'findUnique'
						>
					>
			>,
	): PreparableSingleRead<Schema, Name, Meta, Args>;
	/**
	 * Returns an offset-based paginated result set with page metadata.
	 *
	 * `page` + `perPage` are sugar for `skip` + `limit`; `page` cannot be
	 * combined with `skip`.
	 *
	 * @param args - Offset pagination options (`page`, `perPage` / `limit`,
	 *   `skip`) plus the usual query arguments.
	 * @returns A promise resolving to `{ data, pagination }`.
	 *
	 * @example
	 * ```ts
	 * const {
	 *   data,
	 *   pagination: { total, pageCount, hasNext },
	 * } = await db.user.paginate({
	 *   page: 2,
	 *   perPage: 10,
	 *   orderBy: { name: 'asc' },
	 * });
	 * ```
	 */
	paginate<
		Args extends OperationArgsWithPlugins<
			PaginationArgs<Schema, Name, Meta>,
			Plugins,
			'paginate'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					PaginationArgs<Schema, Name, Meta>,
					Plugins,
					'paginate'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							PaginationArgs<Schema, Name, Meta>,
							Plugins,
							'paginate'
						>
					>
			>,
	): PreparableRead<
		OffsetPaginationResult<PayloadForArgs<Schema, Name, Args>>,
		Meta,
		Args
	>;
	/**
	 * Returns a cursor-based result set with navigation cursors.
	 *
	 * Accepts either `after` or `before`, but never both. `nextCursor` /
	 * `previousCursor` are raw objects holding the `orderBy` fields of the
	 * last / first row, and can be passed back as `after` / `before`.
	 *
	 * @example
	 * ```ts
	 * const {
	 *   data,
	 *   pagination: { hasNext, nextCursor },
	 * } = await db.user.cursor({ limit: 10, orderBy: { id: 'asc' } });
	 * const { data: next } = await db.user.cursor({
	 *   limit: 10,
	 *   orderBy: { id: 'asc' },
	 *   after: nextCursor,
	 * });
	 * ```
	 */
	cursor<
		Args extends OperationArgsWithPlugins<
			CursorArgs<Schema, Name, Meta>,
			Plugins,
			'cursor'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					CursorArgs<Schema, Name, Meta>,
					Plugins,
					'cursor'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							CursorArgs<Schema, Name, Meta>,
							Plugins,
							'cursor'
						>
					>
			>,
	): PreparableRead<
		CursorPaginationResult<
			PayloadForArgs<Schema, Name, Args>,
			CursorInput<Schema, Name>
		>,
		Meta,
		Args
	>;
	/**
	 * Deletes at most one matching row (even when `where` matches several;
	 * use `deleteMany` for all) and returns the deleted record.
	 *
	 * Returns a `ThrowingWriteResult` – call `.throw()` to throw when no row is found.
	 *
	 * @param args - The where filter and optional select/include options.
	 * @returns A throwing-aware promise resolving to the deleted row or `null`.
	 *
	 * @example
	 * ```ts
	 * // Delete and get result
	 * const deleted = await db.user.delete({
	 *   where: { id: 1 },
	 * });
	 *
	 * // Delete or throw if not found
	 * const deleted = await db.user.delete({
	 *   where: { id: 1 },
	 * }).throw();
	 *
	 * // Delete with select
	 * const deleted = await db.user.delete({
	 *   where: { id: 1 },
	 *   select: { id: true, name: true },
	 * });
	 * ```
	 */
	delete<
		Args extends OperationArgsWithPlugins<
			DeleteArgs<Schema, Name, Meta>,
			Plugins,
			'delete'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					DeleteArgs<Schema, Name, Meta>,
					Plugins,
					'delete'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							DeleteArgs<Schema, Name, Meta>,
							Plugins,
							'delete'
						>
					>
			>,
	): ThrowingWriteResult<PayloadForArgs<Schema, Name, Args>>;
	/**
	 * Deletes all matching rows and returns the affected count and rows when supported.
	 *
	 * A `where` that is omitted or compiles to no condition (for example
	 * `deleteMany({})`) is a no-op that resolves to `{ count: 0 }`.
	 *
	 * @param args - Filter for the rows to delete.
	 * @returns A promise resolving to `{ count, data? }` with the deleted rows.
	 *
	 * @example
	 * ```ts
	 * const result = await db.user.deleteMany({
	 *   where: { role: 'guest' },
	 * });
	 * console.log(result.count);
	 * ```
	 */
	deleteMany<
		Args extends OperationArgsWithPlugins<
			DeleteManyArgs<Schema, Name, Meta>,
			Plugins,
			'deleteMany'
		>,
	>(
		args: Args &
			NoInfer<
				OperationArgsWithPlugins<
					DeleteManyArgs<Schema, Name, Meta>,
					Plugins,
					'deleteMany'
				> &
					ArgsCheck<
						Args,
						OperationArgsWithPlugins<
							DeleteManyArgs<Schema, Name, Meta>,
							Plugins,
							'deleteMany'
						>
					>
			>,
	): Promise<BatchResult<PayloadForArgs<Schema, Name, Args>>>;
} & ModelExtension;

/**
 * Extracts the relational configuration for a specific table from the schema.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type BetterTableConfig<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = TableConfigFor<Schema, Name>;

/**
 * Union of all valid table keys in the schema.
 *
 * Use this to constrain generic parameters that accept a table name.
 *
 * @typeParam Schema - The Drizzle schema type.
 *
 * @example
 * ```ts
 * type TableName = BetterTableKey<typeof relations>; // 'user' | 'post' | ...
 * ```
 */
export type BetterTableKey<Schema extends AnySchema> = TableKey<Schema>;

/**
 * Singularised alias of each table key in the schema. For example,
 * `"users"` becomes `"user"`.
 *
 * @typeParam Schema - The Drizzle schema type.
 */
export type BetterAliasKey<Schema extends AnySchema> =
	import('./utils').AliasKey<Schema>;

/**
 * Valid repository keys: either the TypeScript table key or the database name.
 *
 * @typeParam Schema - The Drizzle schema type.
 *
 * @example
 * ```ts
 * type Keys = BetterRepositoryKey<typeof relations>; // 'user' | 'users' | ...
 * ```
 */
export type BetterRepositoryKey<Schema extends AnySchema> =
	RepositoryKey<Schema>;

/**
 * Extracts the relations map for a specific table.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 */
export type BetterTableRelations<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = TableConfigFor<Schema, Name>['relations'];

/**
 * Alias for the underlying Drizzle `TableRelationalConfig` type.
 */
export type BetterRelationalConfig = TableRelationalConfig;

/**
 * The select model (row type) for a specific table. This is the shape
 * of a row returned from queries on the given table.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name - The table key within the schema.
 *
 * @example
 * ```ts
 * type UserRow = BetterRecord<typeof relations, 'user'>;
 * // { id: number; name: string; email: string; ... }
 * ```
 */
export type BetterRecord<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = import('./utils').SelectModelFor<Schema, Name>;
