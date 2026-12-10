import type { BetterMeta, QueryArgs, WhereArg } from './query';
import type {
	AnySchema,
	ArrayWhereField,
	Bindable,
	ComparableFilter,
	IsPgArrayColumn,
	NonNullish,
	ScalarKeysFor,
	ScalarWhereField,
	SelectModelFor,
	SortConfig,
	SortOrder,
	TableFor,
	TableKey,
} from './utils';

/** Keys that name an aggregate operator in `aggregate()` and `groupBy()`. */
export type AggregateOperator = 'avg' | 'count' | 'max' | 'min' | 'sum';

type DataTypeOf<Column> = Column extends { _: { dataType: infer DataType } }
	? DataType
	: never;

type NumericDataType =
	| `bigint${string}`
	| `number${string}`
	| 'string int64'
	| 'string numeric'
	| 'string uint64'
	| 'string unumeric';

type OrderedDataType =
	| NumericDataType
	| 'object date'
	| 'string'
	| `string ${'date' | 'datetime' | 'enum' | 'time' | 'timestamp' | 'uuid'}`;

type ColumnDataType<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Key,
> = Key extends keyof TableFor<Schema, Name>
	? IsPgArrayColumn<TableFor<Schema, Name>[Key]> extends true
		? never
		: TableFor<Schema, Name>[Key] extends {
					_: { dataType: `bigint${string}`; driverParam: Uint8Array };
			  }
			? never
			: DataTypeOf<TableFor<Schema, Name>[Key]>
	: never;

type KeysOfDataType<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	DataType,
> = {
	[K in ScalarKeysFor<Schema, Name>]: [
		ColumnDataType<Schema, Name, K>,
	] extends [never]
		? never
		: ColumnDataType<Schema, Name, K> extends DataType
			? K
			: never;
}[ScalarKeysFor<Schema, Name>];

/** Columns `sum` and `avg` accept: numbers, bigints, and decimals. */
export type NumericKeysFor<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = KeysOfDataType<Schema, Name, NumericDataType>;

/** Columns `min` and `max` accept: numbers, dates, and text. */
export type OrderedKeysFor<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = KeysOfDataType<Schema, Name, OrderedDataType>;

/** Columns `groupBy()` can group by: names that are not operators. */
export type GroupableKeysFor<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = Exclude<ScalarKeysFor<Schema, Name>, AggregateOperator>;

/**
 * `count` selection: `true` for COUNT(*), or an object with `all` for
 * COUNT(*) and field keys for non-null counts (`'distinct'` counts distinct
 * values).
 */
export type CountSelection<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = { all?: boolean } & {
	[K in Exclude<ScalarKeysFor<Schema, Name>, 'all'>]?: boolean | 'distinct';
};

/** The operators shared by `aggregate()` and `groupBy()`. */
export type AggregateOperators<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	/** Counts rows (`true`) or non-null values per field. */
	count?: boolean | CountSelection<Schema, Name>;
	/** Sums numeric fields. */
	sum?: { [K in NumericKeysFor<Schema, Name>]?: boolean };
	/** Averages numeric fields. */
	avg?: { [K in NumericKeysFor<Schema, Name>]?: boolean };
	/** Smallest value of numeric, date, and text fields. */
	min?: { [K in OrderedKeysFor<Schema, Name>]?: boolean };
	/** Largest value of numeric, date, and text fields. */
	max?: { [K in OrderedKeysFor<Schema, Name>]?: boolean };
};

/**
 * Arguments for `aggregate()`. `orderBy`, `take`, `skip`, and `cursor`
 * narrow the rows before they are aggregated.
 *
 * @example
 * ```ts
 * const stats = await db.orders.aggregate({
 *   where: { status: 'paid' },
 *   count: true,
 *   sum: { total: true },
 *   max: { createdAt: true },
 * });
 * // { count: 120, sum: { total: '15430.50' }, max: { createdAt: Date } }
 * ```
 */
export type AggregateArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = BetterMeta,
> = Pick<
	QueryArgs<Schema, Name, Meta>,
	'comment' | 'cursor' | 'meta' | 'orderBy' | 'skip' | 'take' | 'where'
> &
	AggregateOperators<Schema, Name>;

/** A comparison on an aggregate value in `having`. */
export type AggregateFilter<T> =
	| Bindable<T>
	| null
	| (Omit<ComparableFilter<T>, 'equals' | 'not'> & {
			equals?: Bindable<T> | null;
			not?: AggregateFilter<T>;
	  });

type HavingAggregates<T, DataType> = {
	count?: AggregateFilter<number>;
	sum?: [DataType] extends [never]
		? never
		: DataType extends NumericDataType
			? AggregateFilter<number | bigint | string>
			: never;
	avg?: [DataType] extends [never]
		? never
		: DataType extends NumericDataType
			? AggregateFilter<number | string>
			: never;
	min?: [DataType] extends [never]
		? never
		: DataType extends OrderedDataType
			? AggregateFilter<T>
			: never;
	max?: [DataType] extends [never]
		? never
		: DataType extends OrderedDataType
			? AggregateFilter<T>
			: never;
};

/**
 * Group filter for `groupBy()`. Grouped fields take regular filters,
 * aggregates nest by operator, and top-level `count` filters COUNT(*).
 *
 * @example
 * ```ts
 * having: { total: { sum: { gt: 1000 } }, count: { gte: 5 } }
 * ```
 */
export type GroupByHaving<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = {
	AND?: GroupByHaving<Schema, Name> | GroupByHaving<Schema, Name>[];
	OR?: GroupByHaving<Schema, Name> | GroupByHaving<Schema, Name>[];
	NOT?: GroupByHaving<Schema, Name> | GroupByHaving<Schema, Name>[];
	count?: AggregateFilter<number>;
} & {
	[
		K in Exclude<
			ScalarKeysFor<Schema, Name>,
			'AND' | 'OR' | 'NOT' | 'count'
		>
	]?:
		| (K extends GroupableKeysFor<Schema, Name>
				? IsPgArrayColumn<
						TableFor<Schema, Name>[K & keyof TableFor<Schema, Name>]
					> extends true
					? ArrayWhereField<SelectModelFor<Schema, Name>[K]>
					: ScalarWhereField<SelectModelFor<Schema, Name>[K]>
				: never)
		| HavingAggregates<
				NonNullish<SelectModelFor<Schema, Name>[K]>,
				ColumnDataType<Schema, Name, K>
		  >;
};

type Sort = SortConfig | SortOrder;

/** One sort entry of `groupBy()`: grouped fields or aggregates. */
export type GroupByOrderByField<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = { [K in GroupableKeysFor<Schema, Name>]?: Sort } & {
	count?: Sort | { [K in ScalarKeysFor<Schema, Name>]?: Sort };
	sum?: { [K in NumericKeysFor<Schema, Name>]?: Sort };
	avg?: { [K in NumericKeysFor<Schema, Name>]?: Sort };
	min?: { [K in OrderedKeysFor<Schema, Name>]?: Sort };
	max?: { [K in OrderedKeysFor<Schema, Name>]?: Sort };
};

/**
 * Arguments for `groupBy()`. `take` and `skip` require `orderBy`.
 *
 * @example
 * ```ts
 * const byCountry = await db.orders.groupBy({
 *   by: ['country'],
 *   count: true,
 *   sum: { total: true },
 *   having: { total: { sum: { gt: 1000 } } },
 *   orderBy: { sum: { total: 'desc' } },
 *   take: 10,
 * });
 * ```
 */
export type GroupByArgs<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta = BetterMeta,
> = {
	/** Field, or fields, that define each group. */
	by:
		| GroupableKeysFor<Schema, Name>
		| readonly GroupableKeysFor<Schema, Name>[];
	/** Rows to group. */
	where?: WhereArg<Schema, Name>;
	/** Groups to keep. */
	having?: GroupByHaving<Schema, Name>;
	/** Sort order of the groups. */
	orderBy?:
		| GroupByOrderByField<Schema, Name>
		| GroupByOrderByField<Schema, Name>[];
	/** Maximum number of groups. Requires `orderBy`. */
	take?: Bindable<number>;
	/** Number of groups to skip. Requires `orderBy`. */
	skip?: Bindable<number>;
	/** Custom metadata forwarded to hooks. */
	meta?: Meta;
	/** Block comment prefixed to the SQL statement, for tracing. */
	comment?: string;
} & AggregateOperators<Schema, Name>;

type SelectedKeys<Selection> = {
	[K in keyof Selection]-?: Selection[K] extends true | 'distinct'
		? K
		: never;
}[keyof Selection];

type SumValue<DataType> = DataType extends `bigint${string}`
	? bigint
	: DataType extends `number${string}`
		? number
		: string;

type AvgValue<DataType> = DataType extends `number${string}` ? number : string;

type OperatorResult<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Args,
	Operator extends 'avg' | 'max' | 'min' | 'sum',
> = Args extends { [P in Operator]: infer Selection }
	? Selection extends object
		? [SelectedKeys<Selection>] extends [never]
			? unknown
			: {
					[P in Operator]: {
						[K in SelectedKeys<Selection>]:
							| (Operator extends 'sum'
									? SumValue<ColumnDataType<Schema, Name, K>>
									: Operator extends 'avg'
										? AvgValue<
												ColumnDataType<Schema, Name, K>
											>
										: K extends keyof SelectModelFor<
													Schema,
													Name
											  >
											? NonNullish<
													SelectModelFor<
														Schema,
														Name
													>[K]
												>
											: never)
							| null;
					};
				}
		: unknown
	: unknown;

type CountResult<Args> = Args extends { count: infer Count }
	? Count extends true
		? { count: number }
		: Count extends object
			? [SelectedKeys<Count>] extends [never]
				? unknown
				: { count: { [K in SelectedKeys<Count>]: number } }
			: unknown
	: unknown;

/** Result of `aggregate()`, inferred from the selected operators. */
export type AggregateResult<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Args,
> = Record<never, never> &
	CountResult<Args> &
	OperatorResult<Schema, Name, Args, 'sum'> &
	OperatorResult<Schema, Name, Args, 'avg'> &
	OperatorResult<Schema, Name, Args, 'min'> &
	OperatorResult<Schema, Name, Args, 'max'>;

type GroupedKeys<Args> = Args extends { by: infer By }
	? By extends readonly (infer Key)[]
		? Key
		: By
	: never;

/** One row of `groupBy()`: the grouped fields plus the selected operators. */
export type GroupByResult<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Args,
> = {
	[
		K in GroupedKeys<Args> & keyof SelectModelFor<Schema, Name>
	]: SelectModelFor<Schema, Name>[K];
} & AggregateResult<Schema, Name, Args>;

/** Result of `count()`: a number, or one count per selected key. */
export type CountResultFor<Args> = Args extends { select: infer Selection }
	? Selection extends object
		? { [K in SelectedKeys<Selection>]: number }
		: number
	: number;
