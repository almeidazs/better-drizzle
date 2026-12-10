import type { AnyColumn, SQL } from 'drizzle-orm';

import type {
	AnySchema,
	BetterClientOptions,
	BetterMeta,
	BetterTableKey,
	InsertModelFor,
	TableKey,
} from '.';
import type { AggregateArgs, GroupByArgs } from './aggregate';
import type {
	BatchResult,
	BetterDrizzleClient,
	BetterDrizzleModelDelegate,
	CreateArgs,
	CreateManyArgs,
	DeleteArgs,
	DeleteManyArgs,
	UpdateArgs,
	UpdateDataInput,
	UpdateEachArgs,
	UpdateManyArgs,
	UpdateScalarDataInput,
	UpsertArgs,
	UpsertManyArgs,
} from './delegate';
import type {
	CountArgs,
	CursorArgs,
	ExistsArgs,
	PaginationArgs,
	QueryArgs,
} from './query';
import type { RawExecutionResult, RawOptions } from './raw';
import type {
	BetterDrizzleTransactionClient,
	TransactionOptions,
} from './transaction';

type MaybePromise<T> = T | Promise<T>;

/**
 * Supported SQL dialects that plugins can target.
 * - `'pg'` - PostgreSQL
 * - `'mysql'` - MySQL / MariaDB
 * - `'sqlite'` - SQLite
 */
export type PluginDialect = 'pg' | 'mysql' | 'sqlite';

/**
 * Arbitrary key-value state carried by a plugin instance and forwarded to
 * every hook and transform invocation. Plugins use this to share data
 * across operations within a single request lifecycle.
 */
export type PluginState = Record<string, unknown>;

/**
 * Shape of the object returned by a plugin's `extendClient` or
 * `extendModel` methods. Each key becomes a property on the delegate
 * or client instance.
 */
export type PluginExtension = Record<string, unknown>;

/**
 * Describes a column that a plugin requires on a model. Used in
 * {@link PluginConfig.requires.columns} to fail fast during bootstrap
 * when a model is missing a required column.
 */
export type PluginColumnRequirement = {
	/** The column name that must exist. */
	column: string;
	/** When `true`, models without this column are allowed; `type` is still checked when the column exists. */
	optional?: boolean;
	/**
	 * Expected Drizzle column type, matched against the column's `columnType`
	 * (e.g. `'PgTimestamp'`), its full `dataType` (e.g. `'object date'`), or
	 * one part of it (e.g. `'date'`, `'string'`).
	 */
	type?: string;
};

/**
 * Static configuration for a plugin. Controls which dialects the plugin
 * supports and which model requirements must be satisfied.
 */
export type PluginConfig = {
	/** Restrict the plugin to specific SQL dialects. When omitted the plugin runs on all dialects. */
	dialects?: PluginDialect[];
	/** Model-level requirements that must be met before the plugin can initialise. */
	requires?: {
		/** Columns that must be present on every model the plugin operates on. */
		columns?: PluginColumnRequirement[];
	};
};

/**
 * Columns a plugin fills on create. Better Drizzle resolves them per model
 * before any plugin `setup()` runs, exposes the result as
 * {@link PluginModelInfo.generated}, and makes them optional in the create
 * input types of `create`, `createMany`, `upsert`, and `upsertMany`.
 *
 * @typeParam Column - Default column key.
 * @typeParam Models - Per-model overrides keyed by table key.
 * @typeParam Value  - Value the plugin writes; columns whose insert type does
 *   not accept it stay required.
 */
export type PluginGeneratedColumns<
	Column extends string | readonly string[] = string | readonly string[],
	Models extends Readonly<
		Record<string, string | readonly (string | undefined)[] | false>
	> = Readonly<
		Record<string, string | readonly (string | undefined)[] | false>
	>,
	Value = unknown,
> = {
	/**
	 * Filters columns the plugin can fill. Models whose default column is
	 * rejected are skipped; a rejected override throws.
	 */
	accepts?(column: AnyColumn): boolean;
	/** Column keys filled on every model that has them. */
	column: Column;
	/** Overrides keyed by table key: column keys, or `false` to skip the model. In an array, `undefined` keeps the default at that position. Explicit columns must exist. */
	models?: Models;
	/** Type-only: carries `Value`; never read at runtime. */
	readonly value?: Value;
};

/**
 * Descriptive metadata for a plugin. Returned by {@link definePlugin} and
 * forwarded to setup contexts and extension callbacks.
 *
 * @typeParam Options - The options shape accepted by the plugin.
 */
export type PluginMeta<Options = unknown> = {
	/** Human-readable description of what the plugin does. */
	description?: string;
	/** Unique identifier for the plugin (e.g. `"soft-delete"`). */
	id: string;
	/** Human-readable display name. */
	name?: string;
	/** Plugin-specific options stored for later reference. */
	options?: Options;
	/** Semver version string. */
	version?: string;
};

/**
 * Per-model information exposed to plugins during setup, hooks, and
 * extension callbacks.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name  - The table key within the schema.
 */
export type PluginModelInfo<
	Schema extends AnySchema = AnySchema,
	Name extends string = Extract<TableKey<Schema>, string>,
> = {
	/** Map of column name to Drizzle column instance. */
	columns: Record<string, AnyColumn>;
	/** The database table name. */
	dbName: string;
	/** Column keys filled by plugins on create (see {@link PluginGeneratedColumns}). */
	generated: readonly string[];
	/** Checks whether a column with the given name exists on this model. */
	hasColumn(column: string): boolean;
	/** The TypeScript table key. */
	name: Name;
	/** Primary key column keys. */
	primaryKey: readonly string[];
	/** Loadable relations keyed by relation name. */
	relations: Readonly<Record<string, PluginModelRelation>>;
};

/**
 * A relation Better Drizzle can load, as exposed on {@link PluginModelInfo}.
 */
export type PluginModelRelation = {
	/** Which table holds the linking columns. */
	foreignKey: 'junction' | 'source' | 'target';
	/** `manyToMany` relations come from `.through()`. */
	kind: 'many' | 'manyToMany' | 'one';
	/** Target table key. */
	model: string;
	/** Junction table key for `.through()` relations. */
	through?: string;
};

/**
 * Scope of one model, resolved once at bootstrap by
 * {@link PluginScopeDefinition.model}. The core ANDs it into every statement
 * that reads or writes the model, nested relation stages included.
 */
export type PluginScopeModel = {
	/** Columns matched by equality against the scope state (`{ [column]: value }`). */
	columns?: readonly string[];
	/** Rejects updates that change `columns`. */
	immutable?: boolean;
	/** `columns` also match `NULL`. */
	nullable?: boolean;
	/** Writes the state values of `columns` on insert and rejects other values. */
	stamp?: boolean;
	/** Applies the scope to upsert conflict updates. Defaults to `true`. */
	upsert?: boolean;
	/** Static filter, in the structured `where` shape, applied while the scope is active. */
	where?: Record<string, unknown>;
};

/**
 * Declares a model scope. The client carries one state value per scope
 * `key`; `$withoutPlugins()` drops every state unless `keepScopes` is set.
 *
 * @typeParam State - Value stored under `key` in the client scope state.
 */
export type PluginScopeDefinition<State = unknown> = {
	/** Meta merged into operations when `$withoutPlugins()` drops a set state. */
	bypass?(state: State): Record<string, unknown> | undefined;
	/** Key of this scope in the client scope state. */
	key: string;
	/** Error for a write that sets a scoped column to another value. */
	mismatch?(model: PluginModelInfo, column: string): Error;
	/** Error for `columns` without a state value; `undefined` leaves them unfiltered. */
	missing?(
		model: PluginModelInfo,
		columns: readonly string[],
	): Error | undefined;
	/** Resolves the scope of one model; `undefined` leaves it unscoped. */
	model(model: PluginModelInfo): PluginScopeModel | undefined;
	/** Root-query override of `where` from the operation args; `null` drops it. */
	root?(
		args: Record<string, unknown>,
		model: PluginModelInfo,
	): Record<string, unknown> | null | undefined;
	/** Statements run at the start of each transaction while the state is set. */
	session?(state: State, dialect: PluginDialect): SQL[] | undefined;
	/**
	 * Also runs `session()` statements for raw calls: a standalone raw call
	 * opens a transaction. Defaults to `false` (raw SQL runs as written).
	 */
	rawSession?: boolean;
};

/**
 * Registry mapping TypeScript table keys to their {@link PluginModelInfo}
 * descriptors. Provided to plugins during setup and extension callbacks.
 *
 * @typeParam Schema - The Drizzle schema type.
 */
export type ModelRegistry<Schema extends AnySchema = AnySchema> = Record<
	string,
	PluginModelInfo<Schema, string>
>;

/**
 * Discriminated union of all operation kinds that plugin hooks can
 * intercept. Each kind maps to its corresponding argument and result
 * types in {@link PluginOperationInput}.
 */
export type PluginHookKind =
	| 'aggregate'
	| 'count'
	| 'create'
	| 'createMany'
	| 'delete'
	| 'deleteMany'
	| 'exists'
	| 'findFirst'
	| 'findMany'
	| 'findOne'
	| 'findUnique'
	| 'cursor'
	| 'groupBy'
	| 'paginate'
	| 'update'
	| 'updateEach'
	| 'updateMany'
	| 'upsert'
	| 'upsertMany';

/**
 * Maps each {@link PluginHookKind} to a record of extra operation-argument
 * keys that a plugin can declare. Plugins use this to type-safely extend
 * delegate method signatures with additional fields (e.g. a `traced`
 * flag on every operation).
 */
export type PluginOperationArgsExtensionMap = {
	[K in PluginHookKind]: Record<string, unknown>;
};

type OperationArgsForKind<OperationArgs, Kind extends PluginHookKind> =
	OperationArgs extends Partial<PluginOperationArgsExtensionMap>
		? Kind extends keyof OperationArgs
			? OperationArgs[Kind] extends Record<string, unknown>
				? OperationArgs[Kind]
				: Record<never, never>
			: Record<never, never>
		: Record<never, never>;

type PluginOperationArgsMap<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap>,
> = {
	aggregate: AggregateArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'aggregate'>;
	count: CountArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'count'>;
	create: CreateArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'create'>;
	createMany: CreateManyArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'createMany'>;
	delete: DeleteArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'delete'>;
	deleteMany: DeleteManyArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'deleteMany'>;
	exists: ExistsArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'exists'>;
	findFirst: QueryArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'findFirst'>;
	findMany: QueryArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'findMany'>;
	findOne: QueryArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'findOne'>;
	findUnique: QueryArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'findUnique'>;
	cursor: CursorArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'cursor'>;
	groupBy: GroupByArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'groupBy'>;
	paginate: PaginationArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'paginate'>;
	update: UpdateArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'update'>;
	updateEach: UpdateEachArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'updateEach'>;
	updateMany: UpdateManyArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'updateMany'>;
	upsert: UpsertArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'upsert'>;
	upsertMany: UpsertManyArgs<Schema, Name, Meta> &
		OperationArgsForKind<OperationArgs, 'upsertMany'>;
};

type PluginOperationResultMap<
	Schema extends AnySchema,
	_Name extends TableKey<Schema>,
	_Meta,
> = {
	aggregate: Record<string, unknown>;
	count: number | Record<string, number>;
	create: unknown;
	createMany: BatchResult<unknown>;
	delete: unknown;
	deleteMany: BatchResult<unknown>;
	exists: boolean;
	findFirst: unknown;
	findMany: unknown[];
	findOne: unknown;
	findUnique: unknown;
	cursor: unknown;
	groupBy: Record<string, unknown>[];
	paginate: unknown;
	update: unknown;
	updateEach: BatchResult<unknown>;
	updateMany: BatchResult<unknown>;
	upsert: unknown;
	upsertMany: BatchResult<unknown>;
};

/**
 * Fully-typed input passed to plugin hooks and transforms for every
 * operation. The shape is narrowed by the `Kind` type parameter so that
 * `args`, `data`, `select`, `include`, `where`, etc. reflect the
 * concrete operation being performed.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Name   - The table key within the schema.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam State  - Plugin state type. Defaults to {@link PluginState}.
 * @typeParam Kind   - The operation kind discriminant.
 */
type PluginOperationInputBase<
	Schema extends AnySchema = AnySchema,
	Name extends TableKey<Schema> = TableKey<Schema>,
	Meta = BetterMeta,
	State extends PluginState = PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap> = Record<
		never,
		never
	>,
	Kind extends PluginHookKind = PluginHookKind,
> = {
	afterCommit(callback: () => unknown | Promise<unknown>): void;
	afterRollback(callback: () => unknown | Promise<unknown>): void;
	args: PluginOperationArgsMap<Schema, Name, Meta, OperationArgs>[Kind];
	data?: Kind extends 'create'
		? InsertModelFor<Schema, Name>
		: Kind extends 'createMany'
			? InsertModelFor<Schema, Name>[]
			: Kind extends 'upsertMany'
				? InsertModelFor<Schema, Name>[]
				: Kind extends 'updateEach'
					? UpdateEachArgs<Schema, Name, Meta>['data']
					: Kind extends 'update'
						? UpdateDataInput<Schema, Name>
						: Kind extends 'updateMany'
							? UpdateScalarDataInput<Schema, Name>
							: Kind extends 'upsert'
								? {
										create: InsertModelFor<Schema, Name>;
										update: UpdateDataInput<Schema, Name>;
									}
								: never;
	db: unknown;
	dialect: PluginDialect;
	isInTransaction: boolean;
	include?: PluginOperationArgsMap<
		Schema,
		Name,
		Meta,
		OperationArgs
	>[Kind] extends {
		include?: infer Include;
	}
		? Include
		: never;
	kind: Kind;
	meta: Meta | undefined;
	model: PluginModelInfo<Schema, Name>;
	options: BetterClientOptions<Schema, Meta, readonly AnyPlugin[]>;
	orderBy?: PluginOperationArgsMap<
		Schema,
		Name,
		Meta,
		OperationArgs
	>[Kind] extends {
		orderBy?: infer OrderBy;
	}
		? OrderBy
		: never;
	cursor?: PluginOperationArgsMap<
		Schema,
		Name,
		Meta,
		OperationArgs
	>[Kind] extends {
		cursor?: infer Cursor;
	}
		? Cursor
		: never;
	schema: Schema;
	/** Active model scope state keyed by scope key; `undefined` without scopes. */
	scopes: Readonly<Record<string, unknown>> | undefined;
	select?: PluginOperationArgsMap<
		Schema,
		Name,
		Meta,
		OperationArgs
	>[Kind] extends {
		select?: infer Select;
	}
		? Select
		: never;
	skip?: PluginOperationArgsMap<
		Schema,
		Name,
		Meta,
		OperationArgs
	>[Kind] extends {
		skip?: infer Skip;
	}
		? Skip
		: never;
	state: State;
	table: Name;
	transaction: BetterDrizzleTransactionClient<
		Schema,
		Meta,
		readonly AnyPlugin[]
	> | null;
	transactionContext: Record<string, unknown> | undefined;
	take?: PluginOperationArgsMap<
		Schema,
		Name,
		Meta,
		OperationArgs
	>[Kind] extends {
		take?: infer Take;
	}
		? Take
		: never;
	where?: PluginOperationArgsMap<
		Schema,
		Name,
		Meta,
		OperationArgs
	>[Kind] extends {
		where?: infer Where;
	}
		? Where
		: never;
};

/**
 * Full operation input passed to plugin hooks and transforms. Wraps the
 * internal base type with a discriminated kind to provide type-safe
 * access to operation-specific fields.
 *
 * @typeParam Schema      - The Drizzle schema type.
 * @typeParam Name        - The table key within the schema.
 * @typeParam Meta        - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam State       - Plugin state type. Defaults to {@link PluginState}.
 * @typeParam OperationArgs - Plugin-provided operation arg extensions.
 * @typeParam Kind        - The specific operation kind being performed.
 */
export type PluginOperationInput<
	Schema extends AnySchema = AnySchema,
	Name extends TableKey<Schema> = TableKey<Schema>,
	Meta = BetterMeta,
	State extends PluginState = PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap> = Record<
		never,
		never
	>,
	Kind extends PluginHookKind = PluginHookKind,
> = Kind extends PluginHookKind
	? PluginOperationInputBase<Schema, Name, Meta, State, OperationArgs, Kind>
	: never;

type PluginBeforeHookContext<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta,
	State extends PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap>,
	Kind extends PluginHookKind,
> = PluginOperationInput<Schema, Name, Meta, State, OperationArgs, Kind> & {
	client: BetterDrizzleModelDelegate<Schema, Name, Meta>;
};

type PluginAfterHookContext<
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
	Meta,
	State extends PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap>,
	Kind extends PluginHookKind,
> = PluginBeforeHookContext<Schema, Name, Meta, State, OperationArgs, Kind> & {
	/** Values recorded by intercepts through `annotate()`. */
	annotations?: Readonly<Record<string, unknown>>;
	compiled?: Readonly<Record<string, unknown>>;
	result: PluginOperationResultMap<Schema, Name, Meta>[Kind];
};

/**
 * Context passed to a plugin `intercept`. The operation input is final:
 * before hooks, transforms, and the client before hook have already run.
 *
 * @typeParam Kind - The operation kind being performed.
 */
export type PluginInterceptContext<
	Schema extends AnySchema = AnySchema,
	Name extends TableKey<Schema> = TableKey<Schema>,
	Meta = BetterMeta,
	State extends PluginState = PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap> = Record<
		never,
		never
	>,
	Kind extends PluginHookKind = PluginHookKind,
> = PluginBeforeHookContext<Schema, Name, Meta, State, OperationArgs, Kind> & {
	/** Records a value that after hooks receive in `annotations`. */
	annotate(key: string, value: unknown): void;
	/** Runs the next intercept, or the operation for the innermost one. */
	next(): Promise<PluginOperationResultMap<Schema, Name, Meta>[Kind]>;
	/**
	 * Values of a prepared statement execution. `args` then hold `param()`
	 * markers and are the same object on every execution of the statement.
	 * `undefined` for regular calls.
	 */
	params?: Readonly<Record<string, unknown>>;
	/** Skips client and plugin after hooks for this call. */
	skipAfterHooks(): void;
};

/**
 * Wraps the execution of every operation. Call `next()` to run the
 * operation or return a result without running SQL. When a before hook
 * returned an override, `next()` resolves to it without running SQL.
 * Intercepts never run for `.explain()`.
 */
export type PluginIntercept<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	State extends PluginState = PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap> = Record<
		never,
		never
	>,
> = (
	context: PluginInterceptContext<
		Schema,
		BetterTableKey<Schema>,
		Meta,
		State,
		OperationArgs,
		PluginHookKind
	>,
) => Promise<unknown>;

/**
 * Context object provided to plugin transaction lifecycle hooks
 * (`beforeTransaction`, `afterTransactionCommit`, `afterTransactionRollback`).
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple.
 */
export type PluginTransactionHookContext<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> = {
	/** Register a callback to run after the transaction commits. */
	afterCommit(callback: () => unknown | Promise<unknown>): void;
	/** Register a callback to run after the transaction rolls back. */
	afterRollback(callback: () => unknown | Promise<unknown>): void;
	/** The current attempt number (1-indexed) when retries are enabled. */
	attempt: number;
	/** The transaction-scoped Better Drizzle client. */
	client: BetterDrizzleTransactionClient<Schema, Meta, Plugins>;
	/** Optional comment attached to the transaction. */
	comment?: string;
	/** The underlying Drizzle database instance. */
	db: unknown;
	/** The detected SQL dialect. */
	dialect: PluginDialect;
	/** Nesting depth (0 for top-level, 1 for first savepoint, etc.). */
	depth: number;
	/** Always `true` inside a transaction hook. */
	isInTransaction: true;
	/** Merged metadata from scoped context and transaction options. */
	meta: Meta | undefined;
	/** Per-model registry exposing columns, relations, and helper methods. */
	models: ModelRegistry<Schema>;
	/** Optional transaction name for savepoint identification. */
	name?: string;
	/** The original client options passed to `better()`. */
	options: BetterClientOptions<Schema, Meta, Plugins>;
	/** The full Drizzle schema object. */
	schema: Schema;
	/** Custom context object passed via `transaction({ context })`. */
	transactionContext: Record<string, unknown> | undefined;
	/** The full transaction options including meta overrides. */
	transactionOptions: TransactionOptions & { meta?: Meta };
};

/**
 * Context object provided to the `onTransactionError` plugin hook.
 * Extends {@link PluginTransactionHookContext} with the caught error.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple.
 */
export type PluginTransactionErrorHookContext<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> = PluginTransactionHookContext<Schema, Meta, Plugins> & {
	/** The error that caused the transaction to fail. */
	error: unknown;
};

/**
 * Context object provided to the `afterTransactionRollback` plugin hook.
 * Extends {@link PluginTransactionHookContext} with an optional rollback reason.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple.
 */
export type PluginTransactionRollbackHookContext<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> = PluginTransactionHookContext<Schema, Meta, Plugins> & {
	/** The reason for the rollback (e.g., explicit `rollback()`, timeout, or abort). */
	reason?: unknown;
};

/**
 * Context object provided to plugin raw SQL hooks (`beforeRaw`, `afterRaw`).
 * Contains the raw query, execution options, and transaction context.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple.
 * @typeParam Action - The raw operation type (`'raw'`, `'executeRaw'`, or `'rawUnsafe'`).
 * @typeParam Result - The result type of the raw query.
 */
export type PluginRawHookContext<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
	Action extends 'raw' | 'executeRaw' | 'rawUnsafe' =
		| 'raw'
		| 'executeRaw'
		| 'rawUnsafe',
	Result = unknown,
> = {
	/** The raw operation type being performed. */
	action: Action;
	/** Register a callback to run after the transaction commits. */
	afterCommit(callback: () => unknown | Promise<unknown>): void;
	/** Register a callback to run after the transaction rolls back. */
	afterRollback(callback: () => unknown | Promise<unknown>): void;
	/** Optional comment attached to the raw query. */
	comment?: string;
	/** The underlying Drizzle database instance. */
	db: unknown;
	/** The detected SQL dialect. */
	dialect: PluginDialect;
	/** Whether the query is executing inside a transaction. */
	isInTransaction: boolean;
	/** Optional row mapper that was passed to the raw call. */
	map?: RawOptions<unknown, unknown, Meta>['map'];
	/** Merged metadata from scoped context and per-call options. */
	meta: Meta | undefined;
	/** Optional query name for logging/debugging. */
	name?: string;
	/** The original client options passed to `better()`. */
	options: BetterClientOptions<Schema, Meta, Plugins>;
	/** The rendered SQL string sent to the driver. */
	query: string;
	/** The full raw options object passed to the raw call. */
	rawOptions: RawOptions<unknown, unknown, Meta>;
	/** The result returned by the raw query. */
	result: Result;
	/** The full Drizzle schema object. */
	schema: Schema;
	/** Active model scope state keyed by scope key; `undefined` without scopes. */
	scopes: Readonly<Record<string, unknown>> | undefined;
	/** Optional AbortSignal for query cancellation. */
	signal?: AbortSignal;
	/** The Drizzle SQL object (before rendering to string). */
	sql?: unknown;
	/** The timeout in milliseconds, if specified. */
	timeoutMs?: number;
	/** The transaction-scoped client, or `null` if outside a transaction. */
	transaction: BetterDrizzleTransactionClient<
		Schema,
		Meta,
		readonly AnyPlugin[]
	> | null;
	/** Custom context object passed via `transaction({ context })`. */
	transactionContext: Record<string, unknown> | undefined;
};

/**
 * Context object provided to the `onRawError` plugin hook.
 * Extends {@link PluginRawHookContext} with the caught error.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple.
 */
export type PluginRawErrorHookContext<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> = PluginRawHookContext<
	Schema,
	Meta,
	Plugins,
	'raw' | 'executeRaw' | 'rawUnsafe',
	unknown
> & {
	/** The error that caused the raw query to fail. */
	error: unknown;
};

/**
 * Lifecycle hooks that a plugin can register. Each hook receives a rich
 * context object containing the operation arguments, model info, plugin
 * state, and (for after-hooks) the operation result.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam State  - Plugin state type. Defaults to {@link PluginState}.
 */
export type PluginHooks<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	State extends PluginState = PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap> = Record<
		never,
		never
	>,
> = {
	afterCreate?(
		context: PluginAfterHookContext<
			Schema,
			BetterTableKey<Schema>,
			Meta,
			State,
			OperationArgs,
			'create' | 'createMany' | 'upsert' | 'upsertMany'
		>,
	): unknown;
	afterDelete?(
		context: PluginAfterHookContext<
			Schema,
			BetterTableKey<Schema>,
			Meta,
			State,
			OperationArgs,
			'delete' | 'deleteMany'
		>,
	): unknown;
	afterQuery?(
		context: PluginAfterHookContext<
			Schema,
			BetterTableKey<Schema>,
			Meta,
			State,
			OperationArgs,
			| 'aggregate'
			| 'count'
			| 'exists'
			| 'findFirst'
			| 'findMany'
			| 'findOne'
			| 'findUnique'
			| 'cursor'
			| 'groupBy'
			| 'paginate'
		>,
	): unknown;
	afterTransactionCommit?(
		context: PluginTransactionHookContext<
			Schema,
			Meta,
			readonly AnyPlugin[]
		>,
	): unknown;
	afterRaw?(
		context:
			| PluginRawHookContext<
					Schema,
					Meta,
					readonly AnyPlugin[],
					'raw' | 'rawUnsafe',
					unknown[]
			  >
			| PluginRawHookContext<
					Schema,
					Meta,
					readonly AnyPlugin[],
					'executeRaw',
					RawExecutionResult
			  >,
	): unknown;
	afterTransactionRollback?(
		context: PluginTransactionRollbackHookContext<
			Schema,
			Meta,
			readonly AnyPlugin[]
		>,
	): unknown;
	afterUpdate?(
		context: PluginAfterHookContext<
			Schema,
			BetterTableKey<Schema>,
			Meta,
			State,
			OperationArgs,
			'update' | 'updateEach' | 'updateMany'
		>,
	): unknown;
	beforeCreate?(
		context: PluginBeforeHookContext<
			Schema,
			BetterTableKey<Schema>,
			Meta,
			State,
			OperationArgs,
			'create' | 'createMany' | 'upsert' | 'upsertMany'
		>,
	): MaybePromise<
		| PluginBeforeHookContext<
				Schema,
				BetterTableKey<Schema>,
				Meta,
				State,
				OperationArgs,
				'create' | 'createMany' | 'upsert' | 'upsertMany'
		  >['data']
		| undefined
		// Side-effect-only hooks return nothing.
		| void
	>;
	beforeDelete?(
		context: PluginBeforeHookContext<
			Schema,
			BetterTableKey<Schema>,
			Meta,
			State,
			OperationArgs,
			'delete' | 'deleteMany'
		>,
	):
		| PluginOperationResultMap<Schema, BetterTableKey<Schema>, Meta>[
				| 'delete'
				| 'deleteMany']
		| undefined;
	beforeQuery?(
		context: PluginBeforeHookContext<
			Schema,
			BetterTableKey<Schema>,
			Meta,
			State,
			OperationArgs,
			| 'aggregate'
			| 'count'
			| 'exists'
			| 'findFirst'
			| 'findMany'
			| 'findOne'
			| 'findUnique'
			| 'cursor'
			| 'groupBy'
			| 'paginate'
		>,
	):
		| PluginOperationResultMap<Schema, BetterTableKey<Schema>, Meta>[
				| 'aggregate'
				| 'count'
				| 'exists'
				| 'findFirst'
				| 'findMany'
				| 'findOne'
				| 'findUnique'
				| 'cursor'
				| 'groupBy'
				| 'paginate']
		| undefined;
	beforeTransaction?(
		context: PluginTransactionHookContext<
			Schema,
			Meta,
			readonly AnyPlugin[]
		>,
	): unknown;
	beforeRaw?(
		context: PluginRawHookContext<
			Schema,
			Meta,
			readonly AnyPlugin[],
			'raw' | 'executeRaw' | 'rawUnsafe',
			unknown
		>,
	): unknown;
	beforeUpdate?(
		context: PluginBeforeHookContext<
			Schema,
			BetterTableKey<Schema>,
			Meta,
			State,
			OperationArgs,
			'update' | 'updateEach' | 'updateMany'
		>,
	): MaybePromise<
		| PluginBeforeHookContext<
				Schema,
				BetterTableKey<Schema>,
				Meta,
				State,
				OperationArgs,
				'update' | 'updateEach' | 'updateMany'
		  >['data']
		| undefined
		// Side-effect-only hooks return nothing.
		| void
	>;
	onTransactionError?(
		context: PluginTransactionErrorHookContext<
			Schema,
			Meta,
			readonly AnyPlugin[]
		>,
	): unknown;
	onRawError?(
		context: PluginRawErrorHookContext<Schema, Meta, readonly AnyPlugin[]>,
	): unknown;
};

/**
 * Transform function that can modify an operation's input before it
 * reaches the database. Return `undefined` to skip the operation
 * entirely, or return a (possibly modified) {@link PluginOperationInput}.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam State  - Plugin state type. Defaults to {@link PluginState}.
 */
export type PluginTransform<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	State extends PluginState = PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap> = Record<
		never,
		never
	>,
> = (
	operation: PluginOperationInput<
		Schema,
		BetterTableKey<Schema>,
		Meta,
		State,
		OperationArgs,
		PluginHookKind
	>,
) =>
	| PluginOperationInput<
			Schema,
			BetterTableKey<Schema>,
			Meta,
			State,
			OperationArgs,
			PluginHookKind
	  >
	| undefined;

/**
 * Context object passed to a plugin's `setup()` method during client
 * initialization. Provides helpers to register hooks and transforms, and
 * read-only access to the schema, dialect, and model registry.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam State  - Plugin state type. Defaults to {@link PluginState}.
 */
export type PluginSetupContext<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	State extends PluginState = PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap> = Record<
		never,
		never
	>,
> = {
	addHook(hook: PluginHooks<Schema, Meta, State, OperationArgs>): void;
	addTransform(
		transform: PluginTransform<Schema, Meta, State, OperationArgs>,
	): void;
	dialect: PluginDialect;
	isColumnExists(model: string, column: string): boolean;
	models: ModelRegistry<Schema>;
	plugin: PluginMeta;
	schema: Schema;
};

/**
 * Context passed to a plugin's `extendModel()` callback. Provides access
 * to the delegate, database instance, dialect, model info, and schema.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 */
export type PluginModelExtensionContext<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	Name extends BetterTableKey<Schema> = BetterTableKey<Schema>,
	Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> = {
	client: BetterDrizzleModelDelegate<Schema, Name, Meta, Plugins>;
	db: unknown;
	dialect: PluginDialect;
	model: PluginModelInfo<Schema, Name>;
	plugin: PluginMeta;
	schema: Schema;
};

/**
 * Context passed to a plugin's `extendClient()` callback. Provides access
 * to the full client, database instance, dialect, model registry, and schema.
 *
 * @typeParam Schema  - The Drizzle schema type.
 * @typeParam Meta    - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple. Defaults to `readonly Plugin[]`.
 */
export type PluginClientExtensionContext<
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> = {
	client: BetterDrizzleClient<Schema, Meta, Plugins>;
	db: unknown;
	dialect: PluginDialect;
	models: ModelRegistry<Schema>;
	plugin: PluginMeta;
	schema: Schema;
	/** This plugin's scope state on the client, when it declares a `scope`. */
	scope: unknown;
	/**
	 * Returns a client whose scope state for this plugin is `state`
	 * (`undefined` clears it), with `meta` merged into its default meta.
	 */
	withScope(
		state: unknown,
		meta?: Record<string, unknown>,
	): BetterDrizzleClient<Schema, Meta, Plugins>;
};

/**
 * A Better Drizzle plugin definition. Plugins extend the client with
 * additional properties, per-model methods, lifecycle hooks, and
 * operation transforms.
 *
 * @typeParam Options          - Plugin-specific options shape.
 * @typeParam ClientExtension  - Properties added to the client by `extendClient`.
 * @typeParam ModelExtension   - Properties added to each delegate by `extendModel`.
 * @typeParam State            - Plugin state type carried through hooks and transforms.
 */
export interface Plugin<
	Options = unknown,
	ClientExtension extends PluginExtension = Record<never, never>,
	ModelExtension extends PluginExtension = Record<never, never>,
	State extends PluginState = PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap> = Record<
		never,
		never
	>,
	ModelExtensionResolver = never,
	ClientExtensionResolver = never,
> extends PluginMeta<Options> {
	/** Static configuration controlling dialect support and model requirements. */
	config?: PluginConfig;
	/** Columns filled on create; they become optional in create input types. */
	generated?: PluginGeneratedColumns;
	/** Extends the client with additional methods and properties. */
	extendClient?<
		Schema extends AnySchema,
		Meta,
		Plugins extends readonly AnyPlugin[],
	>(
		context: PluginClientExtensionContext<Schema, Meta, Plugins>,
	):
		| ClientExtension
		| ClientExtensionOfResolver<
				ClientExtensionResolver,
				Schema,
				Meta,
				Plugins
		  >
		| undefined;
	/** Model scope applied by the core to every statement on scoped models. */
	scope?: PluginScopeDefinition;
	/** Type-only: carries the client extension resolver; never read at runtime. */
	readonly clientExtensionResolver?: ClientExtensionResolver;
	/** Extends each model delegate with additional methods and properties. */
	extendModel?<
		Schema extends AnySchema,
		Name extends BetterTableKey<Schema>,
		Meta,
		Plugins extends readonly AnyPlugin[],
	>(
		context: PluginModelExtensionContext<Schema, Meta, Name, Plugins>,
	):
		| ModelExtension
		| ModelExtensionOfResolver<
				ModelExtensionResolver,
				Schema,
				Name,
				Meta,
				Plugins
		  >
		| undefined;
	/** Lifecycle hooks for intercepting CRUD, query, transaction, and raw operations. */
	hooks?: PluginHooks<AnySchema, BetterMeta, State, NoInfer<OperationArgs>>;
	/** Wraps operation execution; runs in plugin array order, outermost first. */
	intercept?: PluginIntercept<
		AnySchema,
		BetterMeta,
		State,
		NoInfer<OperationArgs>
	>;
	/** Custom operation args fields added to every delegate method call. */
	operationArgs?: OperationArgs;
	/** Runs once during client initialization. Used to register hooks and transforms. */
	setup?<Schema extends AnySchema, Meta>(
		context: PluginSetupContext<
			Schema,
			Meta,
			State,
			NoInfer<OperationArgs>
		>,
	): void;
	/** Transforms every operation before it reaches Drizzle. */
	transform?: PluginTransform<
		AnySchema,
		BetterMeta,
		State,
		NoInfer<OperationArgs>
	>;
}

/**
 * Erased plugin type used as a constraint in generic tuples. All plugin
 * generics are widened to `any` so that `readonly AnyPlugin[]` accepts
 * any combination of plugins.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- Intentionally erase plugin generics for constraints.
type Any = any;
export type AnyPlugin = Plugin<Any, Any, Any, Any, Any, Any, Any>;

type PluginDefinition<
	Options,
	ClientExtension extends PluginExtension,
	ModelExtension extends PluginExtension,
	State extends PluginState,
	OperationArgs extends Partial<PluginOperationArgsExtensionMap>,
	ModelExtensionResolver,
	ClientExtensionResolver,
> = Omit<
	Plugin<
		Options,
		ClientExtension,
		ModelExtension,
		State,
		OperationArgs,
		ModelExtensionResolver,
		ClientExtensionResolver
	>,
	'hooks' | 'operationArgs' | 'setup' | 'transform'
> & {
	hooks?: PluginHooks<AnySchema, BetterMeta, State, NoInfer<OperationArgs>>;
	operationArgs?: OperationArgs;
	setup?<Schema extends AnySchema, Meta>(
		context: PluginSetupContext<
			Schema,
			Meta,
			State,
			NoInfer<OperationArgs>
		>,
	): void;
	transform?: PluginTransform<
		AnySchema,
		BetterMeta,
		State,
		NoInfer<OperationArgs>
	>;
};

/**
 * Type-level resolver for per-table model extensions. A plugin declares an
 * interface extending this one and computes `extension` from `this['schema']`
 * and `this['name']`; Better Drizzle fills both in for every table. Unlike a
 * generic function resolver, it is evaluated without inferring against the
 * delegate type, so it cannot recurse through the model extensions it
 * produces.
 *
 * @example
 * ```ts
 * interface AuditExtension extends ModelExtensionTypeResolver {
 *   readonly extension: { table: this['name'] };
 * }
 * const audit = definePlugin<unknown, {}, {}, PluginState, {}, AuditExtension>({
 *   id: 'audit',
 *   extendModel: ({ model }) => ({ table: model.name }) as never,
 * });
 * ```
 */
export interface ModelExtensionTypeResolver {
	readonly schema: unknown;
	readonly name: unknown;
	readonly extension: unknown;
}

/**
 * Type-level resolver for client extensions, like
 * {@link ModelExtensionTypeResolver}. Better Drizzle fills in `schema`,
 * `meta`, and `plugins` for the client; `extension` computes the properties
 * the plugin adds. `hidden`, when set, names table keys removed from the
 * client returned by `better()` (clients the plugin derives keep them).
 *
 * @example
 * ```ts
 * interface TablesExtension extends ClientExtensionTypeResolver {
 *   readonly extension: { tables: readonly (keyof this['schema'])[] };
 * }
 * ```
 */
export interface ClientExtensionTypeResolver {
	readonly schema: unknown;
	readonly meta: unknown;
	readonly plugins: unknown;
	readonly extension: unknown;
	readonly hidden?: unknown;
}

type HiddenOfResolver<Resolver, Schema extends AnySchema> = [Resolver] extends [
	never,
]
	? never
	: Resolver extends ClientExtensionTypeResolver
		? Extract<
				(Resolver & { readonly schema: Schema })['hidden'],
				TableKey<Schema>
			>
		: never;

/**
 * Table keys that plugin client resolvers hide from the client returned by
 * `better()`.
 *
 * @typeParam Plugins - The plugin tuple.
 * @typeParam Schema  - The Drizzle schema type.
 */
export type HiddenModelsOf<
	Plugins extends readonly AnyPlugin[],
	Schema extends AnySchema,
> = Plugins[number] extends infer PluginDef
	? PluginDef extends { readonly clientExtensionResolver?: infer Resolver }
		? HiddenOfResolver<NonNullable<Resolver>, Schema>
		: never
	: never;

type ClientExtensionOfResolver<
	Resolver,
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
> = [Resolver] extends [never]
	? Record<never, never>
	: Resolver extends ClientExtensionTypeResolver
		? (Resolver & {
				readonly schema: Schema;
				readonly meta: Meta;
				readonly plugins: Plugins;
			})['extension'] extends infer Extension
			? Extension extends Record<string, unknown>
				? Extension
				: Record<never, never>
			: Record<never, never>
		: Record<never, never>;

type ModelExtensionOfResolver<
	Resolver,
	Schema extends AnySchema,
	Name extends BetterTableKey<Schema>,
	Meta,
	Plugins extends readonly AnyPlugin[],
> = [Resolver] extends [never]
	? Record<never, never>
	: Resolver extends ModelExtensionTypeResolver
		? (Resolver & {
				readonly schema: Schema;
				readonly name: Name;
			})['extension'] extends infer Extension
			? Extension extends Record<string, unknown>
				? Extension
				: Record<never, never>
			: Record<never, never>
		: Resolver extends <
					TContext extends PluginModelExtensionContext<
						Schema,
						Meta,
						Name,
						Plugins
					>,
			  >(
					context: TContext,
			  ) => infer Extension
			? Extension extends Record<string, unknown>
				? Extension
				: Record<never, never>
			: Record<never, never>;

/**
 * Extracts the client-level extension type from a plugin definition.
 *
 * @typeParam PluginDef - The plugin type to extract from.
 */
export type ClientExtensionOf<
	PluginDef,
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
	Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> =
	PluginDef extends Plugin<
		infer _Options,
		infer Extension,
		infer _ModelExtension,
		infer _State,
		infer _OperationArgs,
		infer _Resolver,
		infer Resolver
	>
		? [Resolver] extends [never]
			? Extension
			: ClientExtensionOfResolver<Resolver, Schema, Meta, Plugins>
		: Record<never, never>;

/**
 * Extracts the model-level extension type from a plugin definition.
 *
 * @typeParam PluginDef - The plugin type to extract from.
 */
export type ModelExtensionOf<
	PluginDef,
	Schema extends AnySchema = AnySchema,
	Name extends BetterTableKey<Schema> = BetterTableKey<Schema>,
	Meta = BetterMeta,
	Plugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> =
	PluginDef extends Plugin<
		infer _Options,
		infer _ClientExtension,
		infer Extension,
		infer _State,
		infer _OperationArgs,
		infer Resolver,
		infer _ClientResolver
	>
		? (Extension extends Record<string, unknown>
				? Extension
				: Record<never, never>) &
				ModelExtensionOfResolver<Resolver, Schema, Name, Meta, Plugins>
		: Record<never, never>;

/**
 * Extracts the operation-args extension map from a plugin definition.
 * Returns `Record<never, never>` when the plugin does not declare any
 * custom operation arguments.
 *
 * @typeParam PluginDef - The plugin type to extract from.
 */
export type OperationArgsOf<PluginDef> =
	PluginDef extends Plugin<
		infer _Options,
		infer _ClientExtension,
		infer _ModelExtension,
		infer _State,
		infer OperationArgs
	>
		? OperationArgs
		: Record<never, never>;

type ColumnKeys<Column> = Column extends readonly (infer Key)[] ? Key : Column;

type GeneratedColumnOf<Generated, Name extends string, Insert> =
	Generated extends PluginGeneratedColumns<
		infer Column,
		infer Models,
		infer Value
	>
		? Extract<
				string extends keyof Models
					? string extends ColumnKeys<Column>
						? never
						: ColumnKeys<Column>
					: Name extends keyof Models
						? Models[Name] extends false
							? never
							: ColumnKeys<Models[Name]>
						: string extends ColumnKeys<Column>
							? never
							: ColumnKeys<Column>,
				{
					[K in keyof Insert]-?: NonNullable<Insert[K]> extends Value
						? K
						: never;
				}[keyof Insert]
			>
		: never;

/**
 * Union of the column keys that plugins in a tuple fill on create for one
 * table. Plugins without a literal `generated` declaration contribute none.
 *
 * @typeParam Plugins - The plugin tuple.
 * @typeParam Schema  - The Drizzle schema type.
 * @typeParam Name    - The table key within the schema.
 */
export type GeneratedColumnsOf<
	Plugins extends readonly AnyPlugin[],
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
> = Plugins[number] extends infer PluginDef
	? PluginDef extends { generated?: infer Generated }
		? GeneratedColumnOf<
				NonNullable<Generated>,
				Name & string,
				InsertModelFor<Schema, Name>
			>
		: never
	: never;

/**
 * Converts a union type `A | B` into an intersection type `A & B`.
 * Used internally to merge extension types from multiple plugins.
 *
 * @typeParam Value - The union type to convert.
 */
export type UnionToIntersection<Value> = (
	Value extends unknown ? (input: Value) => void : never
) extends (input: infer Intersection) => void
	? Intersection
	: never;

/**
 * Merges the client-level extension types from all plugins in a tuple
 * into a single intersection type.
 *
 * @typeParam Plugins - The plugin tuple.
 */
export type ClientExtensionsOf<
	Plugins extends readonly AnyPlugin[],
	Schema extends AnySchema = AnySchema,
	Meta = BetterMeta,
> =
	UnionToIntersection<
		ClientExtensionOf<Plugins[number], Schema, Meta, Plugins>
	> extends infer Extension
		? Extension extends Record<string, unknown>
			? Extension
			: Record<never, never>
		: Record<never, never>;

/**
 * Merges the operation-args extension types from all plugins in a tuple
 * for a specific operation kind into a single intersection type.
 *
 * @typeParam Plugins - The plugin tuple.
 * @typeParam Kind    - The operation kind to merge args for.
 */
export type PluginOperationArgsFor<
	Plugins extends readonly AnyPlugin[],
	Kind extends PluginHookKind,
> =
	UnionToIntersection<
		OperationArgsForKind<OperationArgsOf<Plugins[number]>, Kind>
	> extends infer Extension
		? Extension extends Record<string, unknown>
			? Extension
			: Record<never, never>
		: Record<never, never>;

/**
 * Builds the full operation-args extension map for all plugins in a
 * tuple, keyed by {@link PluginHookKind}. Used to type the extra fields
 * that plugins inject into delegate method arguments.
 *
 * @typeParam Plugins - The plugin tuple.
 */
export type OperationArgsExtensionsOf<Plugins extends readonly AnyPlugin[]> = {
	[K in PluginHookKind]: PluginOperationArgsFor<Plugins, K>;
};

/**
 * Intersects a base operation-args type with the plugin-declared
 * operation-args extensions for a given operation kind. The result is
 * the full args type that delegates expose for that operation.
 *
 * @typeParam Args    - The base operation arguments type.
 * @typeParam Plugins - The plugin tuple.
 * @typeParam Kind    - The operation kind.
 */
export type OperationArgsWithPlugins<
	Args,
	Plugins extends readonly AnyPlugin[],
	Kind extends PluginHookKind,
> = Args & PluginOperationArgsFor<Plugins, Kind>;

/**
 * Merges the model-level extension types from all plugins in a tuple
 * into a single intersection type.
 *
 * @typeParam Plugins - The plugin tuple.
 */
export type ModelExtensionsOf<
	Plugins extends readonly AnyPlugin[],
	Schema extends AnySchema = AnySchema,
	Name extends BetterTableKey<Schema> = BetterTableKey<Schema>,
	Meta = BetterMeta,
> =
	UnionToIntersection<
		ModelExtensionOf<Plugins[number], Schema, Name, Meta, Plugins>
	> extends infer Extension
		? Extension extends Record<string, unknown>
			? Extension
			: Record<never, never>
		: Record<never, never>;

/**
 * Helper that creates a well-typed plugin definition. Use this to get
 * full type inference for hooks, transforms, extensions, and state.
 *
 * @typeParam PluginDef - The concrete plugin definition.
 * @param plugin - The plugin definition object.
 * @returns The same plugin object, narrowed to its literal types.
 *
 * @example
 * ```ts
 * import { definePlugin } from 'better-drizzle';
 *
 * const myPlugin = definePlugin({
 *   id: 'soft-delete',
 *   name: 'Soft Delete',
 *   version: '1.0.0',
 *   setup(ctx) {
 *     ctx.addHook({ beforeDelete(c) { c.args; } });
 *   },
 * });
 * ```
 */
export const definePlugin = <
	const Options = unknown,
	const ClientExtension extends PluginExtension = Record<never, never>,
	const ModelExtension extends PluginExtension = Record<never, never>,
	const State extends PluginState = PluginState,
	const OperationArgs extends Partial<PluginOperationArgsExtensionMap> =
		Record<never, never>,
	const ModelExtensionResolver = never,
	const ClientExtensionResolver = never,
>(
	plugin: PluginDefinition<
		Options,
		ClientExtension,
		ModelExtension,
		State,
		OperationArgs,
		ModelExtensionResolver,
		ClientExtensionResolver
	>,
) =>
	plugin as Plugin<
		Options,
		ClientExtension,
		ModelExtension,
		State,
		OperationArgs,
		ModelExtensionResolver,
		ClientExtensionResolver
	>;
