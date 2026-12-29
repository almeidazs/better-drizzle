import {
	type AnyColumn,
	and,
	asc,
	desc,
	eq,
	gt,
	gte,
	isNull,
	lt,
	lte,
	Placeholder,
	type SQL,
	sql,
} from 'drizzle-orm';
import { getTableConfig as getMysqlTableConfig } from 'drizzle-orm/mysql-core';
import { isSQLWrapper } from 'drizzle-orm/sql';

import type {
	AnySchema,
	BatchResult,
	BetterTableKey,
	CompilableWhere,
	CreateArgs,
	CreateManyArgs,
	CursorArgs,
	DeleteArgs,
	DeleteManyArgs,
	PaginationArgs,
	QueryArgs,
	RuntimeContext,
	SelectQueryLike,
	SkipDuplicatesOption,
	TableRuntime,
	UpdateArgs,
	UpdateEachArgs,
	UpdateManyArgs,
	UpsertArgs,
	UpsertManyArgs,
	UpsertManyUpdateValue,
	WhereArg,
	WhereCompilerContext,
} from '../../types';
import {
	BetterDrizzleError,
	BetterDrizzleErrorCode,
	getDatabaseErrorInfo,
} from '../errors';
import {
	buildCursorPaginationQuery,
	buildOffsetPaginationQuery,
	compileCursorWhere,
	compileOrderBy,
	compileWhereInput,
	countRows,
	CURSOR_TIEBREAKER,
	cursorParam,
	isUnsafeCursorInteger,
	lossyCursorError,
	getPgArrayDimensions,
	getPgArrayElementColumn,
	orderDirection,
	orderNulls,
	relationCursorError,
} from '../query';
import { getPrimaryKeyWhere, getTableRuntime, isSimpleRecord } from './context';
import { warnOnce } from './driver';
import {
	applyRelationWrites,
	buildLinkPredicates,
	getCountKey,
	getRelationCountSelection,
	hydrateRelations,
	prepareRelationalRead,
	prepareRelationWrite,
	rowKey,
	splitRelationData,
	validateProjection,
} from './relations';
import {
	assertImmutable,
	conflictMismatch,
	isImmutableColumn,
	scopeConflictWhere,
	scopePredicate,
	stampInsert,
	upsertContext,
	writeContext,
} from './scopes';

type ResolvedSkipDuplicates = {
	enabled: boolean;
	targets?: string[];
};

type LockStrength = 'update' | 'share' | 'no key update' | 'key share';

type ResolvedLockOption = {
	noWait?: true;
	skipLocked?: true;
	strength: LockStrength;
	tables?: TableRuntime[];
};

const LOCK_STRENGTH_MAP = {
	keyShare: 'key share',
	noKeyUpdate: 'no key update',
	share: 'share',
	update: 'update',
} as const satisfies Record<string, LockStrength>;

type PgArrayColumn = AnyColumn & {
	dimensions: number;
	getSQLType(): string;
};

type ArrayMutationName =
	| 'addUnique'
	| 'append'
	| 'prepend'
	| 'remove'
	| 'replace';

const ARRAY_MUTATION_NAMES = new Set<ArrayMutationName>([
	'addUnique',
	'append',
	'prepend',
	'remove',
	'replace',
]);

const compiledUpdateSets = new WeakMap<
	object,
	Readonly<Record<string, unknown>>
>();

const rememberCompiledUpdate = <T extends Record<string, unknown>>(
	input: object,
	compiled: T,
	changed: boolean,
) => {
	if (changed) compiledUpdateSets.set(input, compiled);
	return compiled;
};

const hasUpdateValues = (set: Record<string, unknown>) => {
	for (const key in set) if (set[key] !== undefined) return true;
	return false;
};

const unknownFieldError = (
	runtime: TableRuntime,
	operation: string,
	field: string,
	index?: number,
) =>
	new BetterDrizzleError({
		code: BetterDrizzleErrorCode.InvalidArgs,
		details: index === undefined ? { field } : { field, index },
		message: `Unknown field "${field}" in ${operation} data for table "${runtime.dbName}".`,
		operation,
		table: runtime.dbName,
	});

/**
 * Whether `data` writes a relation. Throws on a defined key that is neither a
 * column nor a relation: Drizzle drops it on insert and leaves an empty `SET`
 * on update.
 */
const hasRelationData = (
	runtime: TableRuntime,
	data: unknown,
	operation: string,
) => {
	if (!isSimpleRecord(data)) return false;
	let relational = false;
	for (const key in data) {
		if (runtime.columns[key] !== undefined || data[key] === undefined)
			continue;
		if (!runtime.relationNames.has(key))
			throw unknownFieldError(runtime, operation, key);
		relational = true;
	}
	return relational;
};

/** Throws on a defined key that is not a column; bulk writes take no relations. */
const assertColumnData = (
	runtime: TableRuntime,
	data: Record<string, unknown>,
	operation: string,
	index?: number,
) => {
	for (const key in data)
		if (runtime.columns[key] === undefined && data[key] !== undefined)
			throw unknownFieldError(runtime, operation, key, index);
};

const assertColumnRows = (
	runtime: TableRuntime,
	rows: readonly Record<string, unknown>[],
	operation: string,
) => {
	for (let index = 0; index < rows.length; index += 1)
		assertColumnData(runtime, rows[index]!, operation, index);
};

export const getCompiledUpdateSet = (input: unknown) =>
	typeof input === 'object' && input !== null
		? compiledUpdateSets.get(input)
		: undefined;

const isPgArrayColumn = (column: AnyColumn): column is PgArrayColumn =>
	getPgArrayDimensions(column) > 0;

const arrayMutationError = (
	runtime: TableRuntime,
	column: string,
	operation: string,
	message: string,
	details?: Record<string, unknown>,
) =>
	new BetterDrizzleError({
		code: BetterDrizzleErrorCode.InvalidArgs,
		column,
		details,
		message,
		operation,
		table: runtime.dbName,
	});

const hasNullArrayElement = (value: unknown): boolean => {
	if (value === null || value === undefined) return true;
	if (!Array.isArray(value)) return false;

	for (const entry of value) if (hasNullArrayElement(entry)) return true;

	return false;
};

const getArrayMutationValues = (
	runtime: TableRuntime,
	columnName: string,
	column: PgArrayColumn,
	operation: string,
	name: ArrayMutationName,
	value: unknown,
) => {
	const elementDepth = column.dimensions - 1;
	let current = value;

	for (let index = 0; index < elementDepth; index += 1) {
		if (!Array.isArray(current)) break;
		current = current[0];
	}

	const values: unknown[] = Array.isArray(current)
		? (value as unknown[])
		: [value];
	if (!values.length)
		throw arrayMutationError(
			runtime,
			columnName,
			operation,
			`${name} requires at least one array element.`,
		);
	if (values.some(hasNullArrayElement))
		throw arrayMutationError(
			runtime,
			columnName,
			operation,
			`${name} does not support null array elements.`,
		);

	return values;
};

const getArrayMutationPairs = (
	runtime: TableRuntime,
	columnName: string,
	operation: string,
	value: unknown,
) => {
	const pairs = Array.isArray(value) ? value : [value];
	if (!pairs.length)
		throw arrayMutationError(
			runtime,
			columnName,
			operation,
			'replace requires at least one { from, to } pair.',
		);

	const result = new Array<{ from: unknown; to: unknown }>(pairs.length);
	for (let index = 0; index < pairs.length; index += 1) {
		const pair = pairs[index];
		if (
			!isSimpleRecord(pair) ||
			Object.keys(pair).length !== 2 ||
			!('from' in pair) ||
			!('to' in pair) ||
			hasNullArrayElement(pair.from) ||
			hasNullArrayElement(pair.to)
		)
			throw arrayMutationError(
				runtime,
				columnName,
				operation,
				'replace requires non-null { from, to } pairs.',
				{ index },
			);

		result[index] = { from: pair.from, to: pair.to };
	}

	return result;
};

const compileArrayMutation = (
	runtime: TableRuntime,
	columnName: string,
	column: PgArrayColumn,
	dialect: string,
	operation: string,
	value: Record<string, unknown>,
) => {
	const keys = Object.keys(value);
	const name = keys.find((key): key is ArrayMutationName =>
		ARRAY_MUTATION_NAMES.has(key as ArrayMutationName),
	);

	if (!name)
		throw arrayMutationError(
			runtime,
			columnName,
			operation,
			`Invalid PostgreSQL array mutation for column "${columnName}".`,
		);
	if (keys.length !== 1)
		throw arrayMutationError(
			runtime,
			columnName,
			operation,
			'PostgreSQL array mutations must specify exactly one operation.',
		);
	if (dialect !== 'pg')
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.ArrayMutationUnsupported,
			column: columnName,
			dialect,
			message:
				'Native PostgreSQL array mutations are only supported by PostgreSQL.',
			operation,
			table: runtime.dbName,
		});

	const input = value[name];
	const baseColumn = getPgArrayElementColumn(column, column.dimensions - 1);
	if (name === 'replace') {
		let expression = sql`${column}`;
		for (const pair of getArrayMutationPairs(
			runtime,
			columnName,
			operation,
			input,
		))
			expression = sql`array_replace(${expression}, ${sql.param(
				pair.from,
				baseColumn,
			)}, ${sql.param(pair.to, baseColumn)})`;
		return expression;
	}

	const values = getArrayMutationValues(
		runtime,
		columnName,
		column,
		operation,
		name,
		input,
	);
	if (name === 'append')
		return values.length === 1
			? sql`array_append(${column}, ${sql.param(values[0], baseColumn)})`
			: sql`array_cat(${column}, ${sql.param(values, column)})`;
	if (name === 'prepend')
		return values.length === 1
			? sql`array_prepend(${sql.param(values[0], baseColumn)}, ${column})`
			: sql`array_cat(${sql.param(values, column)}, ${column})`;

	if (name === 'addUnique') {
		const items = sql.raw('array_mutation_item');
		const positions = sql.raw('array_mutation_position');
		const input = sql.raw('array_mutation_input');
		const missing = sql.raw('array_mutation_missing');
		const empty = sql`${column}[0:0]`;
		const enumType = (
			column as PgArrayColumn & {
				enum?: { enumName: string; schema?: string };
			}
		).enum;
		const arrayType = enumType
			? sql`${enumType.schema ? sql`${sql.identifier(enumType.schema)}.` : sql.empty()}${sql.identifier(enumType.enumName)}${sql.raw('[]'.repeat(column.dimensions))}`
			: sql.raw(
					`${column.getSQLType()}${'[]'.repeat(column.dimensions)}`,
				);
		const parameter = sql`${sql.param(values, column)}::${arrayType}`;
		const additions = sql`(select array_agg(${items} order by ${positions}) from (select ${items}, min(${positions}) as ${positions} from unnest(${parameter}) with ordinality as ${input}(${items}, ${positions}) where not (${column} @> array[${items}]) group by ${items}) as ${missing})`;

		return sql`case when ${column} is null then ${column} else array_cat(${column}, coalesce(${additions}, ${empty})) end`;
	}

	let expression = sql`${column}`;
	for (const entry of values) {
		expression = sql`array_remove(${expression}, ${sql.param(
			entry,
			baseColumn,
		)})`;
	}

	return expression;
};

const isPgJsonbColumn = (column: AnyColumn) =>
	(column as { columnType?: string }).columnType === 'PgJsonb';

const jsonbMutationError = (
	runtime: TableRuntime,
	column: string,
	operation: string,
	message: string,
	details?: Record<string, unknown>,
) =>
	new BetterDrizzleError({
		code: BetterDrizzleErrorCode.InvalidArgs,
		column,
		details,
		message,
		operation,
		table: runtime.dbName,
	});

type JsonbMutationNode = {
	children?: Map<string, JsonbMutationNode>;
	value?: SQL;
};

const compileJsonbPathNode = (base: SQL, node: JsonbMutationNode): SQL => {
	if (!node.children) return node.value!;
	const object = sql`case when jsonb_typeof(${base}) = 'object' then ${base} else '{}'::jsonb end`;
	let expression = object;

	for (const [key, child] of node.children) {
		const value =
			child.value ??
			compileJsonbPathNode(sql`(${object} -> ${key})`, child);
		expression = sql`jsonb_set(${expression}, ARRAY[${key}]::text[], ${value}, true)`;
	}
	return expression;
};

const getJsonbMutationPaths = (
	runtime: TableRuntime,
	columnName: string,
	operation: string,
	value: Record<string, unknown>,
) => {
	let keyCount = 0;
	let hasDottedKey = false;
	let allKeysDotted = true;
	let hasJsonKey = false;
	for (const key in value) {
		if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
		keyCount += 1;
		if (key.includes('.')) hasDottedKey = true;
		else allKeysDotted = false;
		if (key === 'json') hasJsonKey = true;
	}
	if (!keyCount) return;

	if (hasJsonKey) {
		const paths = value.json;
		if (isSimpleRecord(paths) && !isSQLWrapper(paths)) {
			if (keyCount !== 1)
				throw jsonbMutationError(
					runtime,
					columnName,
					operation,
					`Invalid JSONB mutation for column "${columnName}": the "json" wrapper must be the only key.`,
				);
			let pathCount = 0;
			for (const path in paths)
				if (Object.prototype.hasOwnProperty.call(paths, path))
					pathCount += 1;
			if (!pathCount)
				throw jsonbMutationError(
					runtime,
					columnName,
					operation,
					`JSONB mutation for column "${columnName}" requires at least one path.`,
				);
			return paths as Record<string, unknown>;
		}
	}

	if (!hasDottedKey) return;
	if (!allKeysDotted)
		throw jsonbMutationError(
			runtime,
			columnName,
			operation,
			`Invalid JSONB mutation for column "${columnName}": mix full-document keys with dotted paths via separate updates, or use the "json" wrapper for single-level paths.`,
			{ keys: Object.keys(value) },
		);
	return value;
};

const compileJsonbMutation = (
	runtime: TableRuntime,
	columnName: string,
	column: AnyColumn,
	dialect: string,
	operation: string,
	paths: Record<string, unknown>,
) => {
	if (dialect !== 'pg')
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.JsonbMutationUnsupported,
			column: columnName,
			dialect,
			message: 'JSONB path mutations are only supported by PostgreSQL.',
			operation,
			table: runtime.dbName,
		});

	const root: JsonbMutationNode = { children: new Map() };
	for (const path of Object.keys(paths)) {
		const entry = paths[path];
		if (entry === undefined)
			throw jsonbMutationError(
				runtime,
				columnName,
				operation,
				`JSONB mutation path "${path}" cannot be undefined.`,
				{ path },
			);
		const parts = path.split('.');
		if (!path.length || parts.some((part) => !part.length))
			throw jsonbMutationError(
				runtime,
				columnName,
				operation,
				`Invalid JSONB mutation path "${path}".`,
				{ path },
			);
		let node = root;
		for (let index = 0; index < parts.length; index += 1) {
			if (node.value)
				throw jsonbMutationError(
					runtime,
					columnName,
					operation,
					`JSONB mutation paths cannot overlap: "${path}" has an ancestor path.`,
					{ path },
				);
			const part = parts[index]!;
			let child = node.children?.get(part);
			if (!child) {
				child = {};
				(node.children ??= new Map()).set(part, child);
			}
			node = child;
		}
		if (node.value || node.children?.size)
			throw jsonbMutationError(
				runtime,
				columnName,
				operation,
				`JSONB mutation paths cannot overlap: "${path}" has a descendant path.`,
				{ path },
			);

		let valueSql: SQL;
		if (isSQLWrapper(entry)) valueSql = sql`${entry}`;
		else {
			let encoded: string;
			let containsUndefined = false;
			try {
				const json = JSON.stringify(entry, (_key, value) => {
					if (value === undefined) {
						containsUndefined = true;
						throw undefined;
					}
					return value;
				});
				if (json === undefined) throw new Error('unencodable');
				encoded = json;
			} catch {
				if (containsUndefined)
					throw jsonbMutationError(
						runtime,
						columnName,
						operation,
						`JSONB mutation path "${path}" cannot contain undefined.`,
						{ path },
					);
				throw jsonbMutationError(
					runtime,
					columnName,
					operation,
					`JSONB mutation path "${path}" holds a value that cannot be encoded as JSON.`,
					{ path },
				);
			}
			// Bound as text: a `jsonb`-typed param is encoded again by postgres-js.
			valueSql = sql`${sql.param(encoded)}::text::jsonb`;
		}
		node.value = valueSql;
	}
	return compileJsonbPathNode(sql`${column}`, root);
};

const compileJsonbMutationValue = (
	runtime: TableRuntime,
	columnName: string,
	column: AnyColumn,
	dialect: string,
	operation: string,
	value: Record<string, unknown>,
) => {
	if (dialect !== 'pg') {
		let hasPath = false;
		for (const key in value) {
			if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
			if (key.includes('.')) hasPath = true;
			if (
				key === 'json' &&
				isSimpleRecord(value.json) &&
				!isSQLWrapper(value.json)
			)
				hasPath = true;
		}
		if (hasPath)
			compileJsonbMutation(
				runtime,
				columnName,
				column,
				dialect,
				operation,
				Object.create(null),
			);
		return;
	}

	const paths = getJsonbMutationPaths(runtime, columnName, operation, value);
	return paths
		? compileJsonbMutation(
				runtime,
				columnName,
				column,
				dialect,
				operation,
				paths,
			)
		: undefined;
};

const NUMERIC_MUTATION_NAMES = [
	'set',
	'increment',
	'decrement',
	'multiply',
	'divide',
] as const;

const numericMutationError = (
	runtime: TableRuntime,
	column: string,
	operation: string,
	message: string,
) =>
	new BetterDrizzleError({
		code: BetterDrizzleErrorCode.InvalidArgs,
		column,
		message,
		operation,
		table: runtime.dbName,
	});

// GREATEST / LEAST follow PostgreSQL on every dialect: a NULL column becomes the
// operand. MySQL and SQLite return NULL when any argument is NULL, so the
// column is wrapped in COALESCE there; SQLite spells them MAX / MIN.
const compileBoundMutation = (
	runtime: TableRuntime,
	columnName: string,
	column: AnyColumn,
	dialect: string,
	operation: string,
	value: Record<string, unknown>,
	keys: string[],
) => {
	const name = value.max !== undefined ? 'max' : 'min';
	let defined = 0;
	for (const key of keys) if (value[key] !== undefined) defined++;
	if (defined !== 1)
		throw numericMutationError(
			runtime,
			columnName,
			operation,
			`${name} cannot be combined with other numeric mutations.`,
		);
	const input = value[name];
	if (typeof input !== 'number' || !Number.isFinite(input))
		throw numericMutationError(
			runtime,
			columnName,
			operation,
			`${name} must be a finite number.`,
		);

	const parameter = sql.param(input, column);
	const fn = (dialect === 'sqlite' ? SQLITE_BOUNDS : SQL_BOUNDS)[name];
	return dialect === 'pg'
		? sql`${fn}(${column}, ${parameter})`
		: sql`${fn}(coalesce(${column}, ${parameter}), ${parameter})`;
};

const SQL_BOUNDS = { max: sql.raw('greatest'), min: sql.raw('least') };
const SQLITE_BOUNDS = { max: sql.raw('max'), min: sql.raw('min') };

const compileScalarMutation = (
	runtime: TableRuntime,
	columnName: string,
	column: AnyColumn,
	dialect: string,
	operation: string,
	value: Record<string, unknown>,
) => {
	if (column.dataType === 'boolean') {
		const keys = Object.keys(value);
		if (keys.length !== 1 || value.toggle !== true)
			throw numericMutationError(
				runtime,
				columnName,
				operation,
				'Boolean mutations must specify only toggle: true.',
			);
		return sql`not ${column}`;
	}

	const keys = Object.keys(value);
	if (!keys.length)
		throw numericMutationError(
			runtime,
			columnName,
			operation,
			'Numeric mutations must specify at least one operation.',
		);
	if (value.max !== undefined || value.min !== undefined)
		return compileBoundMutation(
			runtime,
			columnName,
			column,
			dialect,
			operation,
			value,
			keys,
		);
	for (const key of keys)
		if (!NUMERIC_MUTATION_NAMES.includes(key as never))
			throw numericMutationError(
				runtime,
				columnName,
				operation,
				`Invalid numeric mutation operation "${key}".`,
			);

	let expression: SQL = sql`${column}`;
	let hasOperation = false;
	for (const name of NUMERIC_MUTATION_NAMES) {
		const input = value[name];
		if (input === undefined) continue;
		hasOperation = true;
		if (typeof input !== 'number' || !Number.isFinite(input))
			throw numericMutationError(
				runtime,
				columnName,
				operation,
				`${name} must be a finite number.`,
			);
		if (name === 'divide' && input === 0)
			throw numericMutationError(
				runtime,
				columnName,
				operation,
				'divide cannot be zero.',
			);

		const parameter = sql.param(input, column);
		if (name === 'set') expression = sql`${parameter}`;
		else if (name === 'increment')
			expression = sql`${expression} + ${parameter}`;
		else if (name === 'decrement')
			expression = sql`${expression} - ${parameter}`;
		else if (name === 'multiply')
			expression = sql`${expression} * ${parameter}`;
		else expression = sql`${expression} / ${parameter}`;
	}
	if (!hasOperation)
		throw numericMutationError(
			runtime,
			columnName,
			operation,
			'Numeric mutations must specify at least one operation.',
		);

	return expression;
};

export const compileUpdateMutations = (
	runtime: TableRuntime,
	dialect: string,
	operation: string,
	data: Record<string, unknown>,
	context?: RuntimeContext<AnySchema, unknown>,
) => {
	if (context) assertImmutable(context, runtime, data);
	let result: Record<string, unknown> | undefined;

	for (const key in data) {
		if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
		const value = data[key];
		if (!isSimpleRecord(value) || isSQLWrapper(value)) continue;
		const column = runtime.columns[key];
		if (!column) continue;
		const mutation = isPgArrayColumn(column)
			? compileArrayMutation(
					runtime,
					key,
					column,
					dialect,
					operation,
					value,
				)
			: isPgJsonbColumn(column)
				? compileJsonbMutationValue(
						runtime,
						key,
						column,
						dialect,
						operation,
						value,
					)
				: column.dataType.startsWith('number') ||
					  column.dataType === 'boolean'
					? compileScalarMutation(
							runtime,
							key,
							column,
							dialect,
							operation,
							value,
						)
					: undefined;
		if (!mutation) continue;
		if (!result) result = { ...data };
		result[key] = mutation;
	}

	return rememberCompiledUpdate(data, result ?? data, Boolean(result));
};

const getSkipDuplicatesConfig = <Schema extends AnySchema>(
	skipDuplicates?: SkipDuplicatesOption<Schema, BetterTableKey<Schema>>,
): ResolvedSkipDuplicates => {
	if (!skipDuplicates) return { enabled: false };
	if (skipDuplicates === true) return { enabled: true };

	return { enabled: true, targets: [...skipDuplicates] };
};

const getSkipDuplicateTargetColumns = (
	runtime: TableRuntime,
	targets: string[] | undefined,
) => {
	if (!targets?.length) return;

	const columns = [];

	for (const target of targets) {
		const column = runtime.columns[target];

		if (column) {
			columns.push(column);
			continue;
		}

		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			details: { target },
			message: `Invalid skipDuplicates target "${target}" for table "${runtime.dbName}"`,
			operation: 'create',
			table: runtime.dbName,
		});
	}

	return columns;
};

const getConflictTarget = (columns: AnyColumn[] | undefined) => {
	if (!columns?.length) return;
	return columns.length === 1 ? columns[0] : columns;
};

const getBatchSize = (
	batchSize: number | undefined,
	operation: 'createMany' | 'upsertMany',
) => {
	if (batchSize === undefined) return;
	if (!Number.isInteger(batchSize) || batchSize <= 0)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			details: { batchSize },
			message: 'batchSize must be a positive integer.',
			operation,
		});

	return batchSize;
};

// Batches run sequentially and are not wrapped in an implicit transaction.
const runBatches = async <Args extends { data: readonly unknown[] }>(
	args: Args,
	batchSize: number,
	run: (chunk: Args) => Promise<BatchResult<Record<string, unknown>>>,
): Promise<BatchResult<Record<string, unknown>>> => {
	let count = 0;
	let data: Record<string, unknown>[] | undefined;

	for (let start = 0; start < args.data.length; start += batchSize) {
		const chunk = await run({
			...args,
			batchSize: undefined,
			data: args.data.slice(start, start + batchSize),
		});

		count += chunk.count;
		if (chunk.data?.length) {
			if (!data) data = [];
			data.push(...chunk.data);
		}
	}

	return { count, data };
};

// Cloudflare D1 accepts 100 bind parameters per statement, so a multi-row
// write is split into the largest chunks that fit. `reserved` counts the
// parameters of the rest of the statement (the upsert `SET` clause).
const fitD1Batch = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	rows: readonly Record<string, unknown>[],
	batchSize: number | undefined,
	reserved: number,
	operation: 'createMany' | 'upsertMany',
) => {
	let perRow = 1;
	for (const row of rows) {
		let params = 0;
		for (const field in runtime.columns) {
			const column = runtime.columns[field] as AnyColumn;
			// Drizzle fills an omitted value from the default, `$default` or
			// `$onUpdate`, and each of those binds a parameter.
			if (
				row[field] !== undefined ||
				column.default !== undefined ||
				column.defaultFn ||
				column.onUpdateFn
			)
				params += 1;
		}
		if (params > perRow) perRow = params;
	}
	const limit = context.driver.maxParams;
	const fit = Math.floor((limit - reserved) / perRow);
	if (fit < 1)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			details: { limit, parametersPerRow: perRow + reserved },
			message: `One row needs ${perRow + reserved} bind parameters, but Cloudflare D1 accepts ${limit} per statement.`,
			operation,
			table: runtime.dbName,
		});
	if (rows.length <= fit || (batchSize !== undefined && batchSize <= fit))
		return batchSize;

	warnOnce(
		'd1-split',
		`${operation} on Cloudflare D1 is split into statements of at most ${limit} bind parameters, so it is not atomic. Pass a smaller batchSize to choose the chunk size.`,
	);

	return fit;
};

const countSqlParams = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	value: unknown,
) =>
	isSQLWrapper(value)
		? (
				context.db as unknown as {
					dialect: {
						sqlToQuery(query: SQL): { params: unknown[] };
					};
				}
			).dialect.sqlToQuery(value.getSQL()).params.length
		: value === undefined
			? 0
			: 1;

const getTargetColumns = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	target: UpsertManyArgs<Schema, BetterTableKey<Schema>, Meta>['target'],
) => {
	const targets = Array.isArray(target) ? [...target] : [target];
	if (!targets.length)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			message: 'upsertMany requires at least one target column.',
			operation: 'upsertMany',
			table: runtime.dbName,
		});

	const columns = [];

	for (const targetName of targets as readonly string[]) {
		const column = runtime.columns[targetName];
		if (column) {
			columns.push(column);
			continue;
		}

		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			details: { target: targetName },
			message: `Invalid upsertMany target "${targetName}" for table "${runtime.dbName}"`,
			operation: 'upsertMany',
			table: runtime.dbName,
		});
	}

	return columns;
};

const getExcludedReference = (column: AnyColumn, dialect: string) =>
	dialect === 'mysql'
		? sql`values(${sql.identifier(column.name)})`
		: sql`${sql.identifier('excluded')}.${sql.identifier(column.name)}`;

const getUpsertManyUpdateContext = <Schema extends AnySchema>(
	runtime: TableRuntime,
	dialect: string,
) => {
	const excluded = Object.create(null) as Record<string, SQL>;
	const table = Object.create(null) as Record<string, AnyColumn>;

	for (const key in runtime.columns) {
		const column = runtime.columns[key];
		if (!column) continue;

		excluded[key] = getExcludedReference(column, dialect);
		table[key] = column;
	}

	return {
		excluded,
		sql,
		table,
	} as unknown as import('../../types').UpsertManyUpdateContext<
		Schema,
		BetterTableKey<Schema>
	>;
};

const isPlainUpdateObject = (value: unknown) =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const validateUpsertManyUpdateObject = (
	runtime: TableRuntime,
	update: unknown,
) => {
	if (!isPlainUpdateObject(update))
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			message: 'upsertMany update must resolve to an object.',
			operation: 'upsertMany',
			table: runtime.dbName,
		});

	const source = update as Record<string, unknown>;
	const result = Object.create(null) as Record<string, unknown>;

	for (const key in source) {
		if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
		const column = runtime.columns[key];
		if (!column)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.InvalidArgs,
				details: { column: key },
				message: `Invalid upsertMany update column "${key}" for table "${runtime.dbName}"`,
				operation: 'upsertMany',
				table: runtime.dbName,
			});

		const value = source[key];
		if (value !== undefined) result[key] = value;
	}

	return result;
};

const buildUpsertManySet = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	args: UpsertManyArgs<Schema, BetterTableKey<Schema>, Meta>,
	targetColumns: AnyColumn[],
) => {
	const { dialect } = context;
	const targetNames = new Set(targetColumns.map((column) => column.name));
	// Immutable scope columns never join generated update sets.
	const scoped = context.scopes !== undefined && runtime.scopes.length > 0;

	if (args.update === 'all') {
		const result = Object.create(null) as Record<string, unknown>;

		for (const key in runtime.columns) {
			const column = runtime.columns[key];
			if (!column || targetNames.has(column.name)) continue;
			if (scoped && isImmutableColumn(context, runtime, key)) continue;

			result[key] = getExcludedReference(column, dialect);
		}

		return result;
	}

	if (Array.isArray(args.update)) {
		const result = Object.create(null) as Record<string, unknown>;

		for (const key of args.update) {
			const column = runtime.columns[key];
			if (!column)
				throw new BetterDrizzleError({
					code: BetterDrizzleErrorCode.InvalidArgs,
					details: { column: key },
					message: `Invalid upsertMany update column "${key}" for table "${runtime.dbName}"`,
					operation: 'upsertMany',
					table: runtime.dbName,
				});
			if (scoped && isImmutableColumn(context, runtime, key)) continue;

			result[key] = getExcludedReference(column, dialect);
		}

		return result;
	}

	if (typeof args.update === 'function')
		return validateUpsertManyUpdateObject(
			runtime,
			args.update(getUpsertManyUpdateContext<Schema>(runtime, dialect)),
		);

	return validateUpsertManyUpdateObject(
		runtime,
		args.update as UpsertManyUpdateValue<Schema, BetterTableKey<Schema>>,
	);
};

const getReturningSelection = (
	runtime: TableRuntime,
	select?: Record<string, unknown>,
	operation = 'upsertMany',
) => {
	if (!select) return;
	if (hasRelationSelection(runtime, select))
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			message: `${operation} does not support relation selects.`,
			operation,
			table: runtime.dbName,
		});

	return getDirectSelection(runtime, select);
};

const getColumnKeyByInstance = (
	runtime: TableRuntime,
	column: AnyColumn,
	operation: string,
) => {
	for (const key in runtime.columns)
		if (runtime.columns[key] === column) return key;

	for (const key in runtime.columns)
		if (runtime.columns[key]?.name === column.name) return key;

	throw new BetterDrizzleError({
		code: BetterDrizzleErrorCode.InvalidArgs,
		details: { column: column.name },
		message: `Invalid ${operation} "by" column for table "${runtime.dbName}"`,
		operation,
		table: runtime.dbName,
	});
};

const getUpdateEachWhere = <Schema extends AnySchema>(
	byKey: string,
	values: unknown[],
	where?: WhereArg<Schema, BetterTableKey<Schema>>,
) =>
	(where
		? {
				AND: [
					where,
					{
						[byKey]: {
							in: values,
						},
					},
				],
			}
		: {
				[byKey]: {
					in: values,
				},
			}) as WhereArg<Schema, BetterTableKey<Schema>>;

const getUpdateEachRows = <Schema extends AnySchema, Meta>(
	runtime: TableRuntime,
	args: UpdateEachArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	if (!args.data.length) {
		if (args.onEmpty === 'throw')
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.InvalidArgs,
				message: 'updateEach requires at least one input row.',
				operation: 'updateEach',
				table: runtime.dbName,
			});

		return;
	}

	const byKey = getColumnKeyByInstance(runtime, args.by, 'updateEach');
	const values = new Array(args.data.length);
	const seen = new Set<unknown>();

	for (let index = 0; index < args.data.length; index += 1) {
		const row = args.data[index] as Record<string, unknown>;
		const byValue = row[byKey];

		if (byValue === undefined)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.InvalidArgs,
				details: { by: byKey, index },
				message: `updateEach row at index ${index} is missing "${byKey}".`,
				operation: 'updateEach',
				table: runtime.dbName,
			});

		if (seen.has(byValue))
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.InvalidArgs,
				details: { by: byKey, value: byValue },
				message: `updateEach received duplicate "${byKey}" values.`,
				operation: 'updateEach',
				table: runtime.dbName,
			});

		seen.add(byValue);
		values[index] = byValue;
	}

	return { byKey, values };
};

const buildUpdateEachSet = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	byKey: string,
	args: UpdateEachArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const byColumn = runtime.columns[byKey];
	const updates = args.update as Record<string, unknown>;
	const set = Object.create(null) as Record<string, unknown>;
	let hasColumns = false;
	let hasMutations = false;

	for (const key in updates) {
		if (!Object.prototype.hasOwnProperty.call(updates, key)) continue;
		const resolve = updates[key];
		if (typeof resolve !== 'function') continue;

		const column = runtime.columns[key];
		if (!column)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.InvalidArgs,
				details: { column: key },
				message: `Invalid updateEach update column "${key}" for table "${runtime.dbName}"`,
				operation: 'updateEach',
				table: runtime.dbName,
			});

		const immutable = isImmutableColumn(context, runtime, key);
		const branches = new Array<SQL>(args.data.length);
		for (let index = 0; index < args.data.length; index += 1) {
			const row = args.data[index] as Record<string, unknown>;
			const nextValue = resolve(row as never);
			if (nextValue === undefined)
				throw new BetterDrizzleError({
					code: BetterDrizzleErrorCode.InvalidArgs,
					details: { column: key, index },
					message: `updateEach "${key}" resolver returned undefined at row ${index}.`,
					operation: 'updateEach',
					table: runtime.dbName,
				});
			if (immutable)
				assertImmutable(context, runtime, { [key]: nextValue });

			const arrayMutation =
				isPgArrayColumn(column) &&
				isSimpleRecord(nextValue) &&
				!isSQLWrapper(nextValue)
					? compileArrayMutation(
							runtime,
							key,
							column,
							context.dialect,
							'updateEach',
							nextValue,
						)
					: undefined;
			const scalarMutation =
				!arrayMutation &&
				isSimpleRecord(nextValue) &&
				!isSQLWrapper(nextValue) &&
				!isPgArrayColumn(column) &&
				!isPgJsonbColumn(column) &&
				(column.dataType.startsWith('number') ||
					column.dataType === 'boolean')
					? compileScalarMutation(
							runtime,
							key,
							column,
							context.dialect,
							'updateEach',
							nextValue,
						)
					: undefined;
			const jsonbMutation =
				!arrayMutation &&
				!scalarMutation &&
				isPgJsonbColumn(column) &&
				isSimpleRecord(nextValue) &&
				!isSQLWrapper(nextValue)
					? compileJsonbMutationValue(
							runtime,
							key,
							column,
							context.dialect,
							'updateEach',
							nextValue,
						)
					: undefined;
			if (arrayMutation || scalarMutation || jsonbMutation)
				hasMutations = true;
			branches[index] = sql`when ${byColumn} = ${row[byKey]} then ${
				arrayMutation ??
				scalarMutation ??
				jsonbMutation ??
				(isSQLWrapper(nextValue)
					? nextValue
					: sql.param(nextValue, column))
			}`;
		}

		set[key] = sql.join(
			[
				sql.raw('case'),
				sql.join(branches, sql.raw(' ')),
				sql.raw('else'),
				sql`${column}`,
				sql.raw('end'),
			],
			sql.raw(' '),
		);
		hasColumns = true;
	}

	if (!hasColumns)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			message: 'updateEach update must affect at least one column.',
			operation: 'updateEach',
			table: runtime.dbName,
		});

	return rememberCompiledUpdate(args.update as object, set, hasMutations);
};

const getAffectedCount = (result: unknown) => {
	const value = Array.isArray(result) ? result[0] : result;
	if (typeof value !== 'object' || value === null) return;

	for (const key of ['affectedRows', 'changes', 'rowCount']) {
		const count = (value as Record<string, unknown>)[key];
		if (typeof count === 'number' && Number.isFinite(count)) return count;
	}

	// Cloudflare D1 reports the count as `meta.changes`.
	const changes = (value as { meta?: { changes?: unknown } }).meta?.changes;
	if (typeof changes === 'number' && Number.isFinite(changes)) return changes;

	const rowsAffected = (value as Record<string, unknown>).rowsAffected;
	if (typeof rowsAffected === 'number' && Number.isFinite(rowsAffected))
		return rowsAffected;
	if (Array.isArray(rowsAffected)) {
		let total = 0;
		let hasValue = false;

		for (const value of rowsAffected) {
			if (typeof value !== 'number' || !Number.isFinite(value)) continue;
			total += value;
			hasValue = true;
		}

		if (hasValue) return total;
	}
};

const getCreateOperationName = (
	args:
		| CreateArgs<AnySchema, BetterTableKey<AnySchema>, unknown>
		| CreateManyArgs<AnySchema, BetterTableKey<AnySchema>, unknown>,
) => (Array.isArray(args.data) ? 'createMany' : 'create');

const applyInsertOnConflict = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	args:
		| CreateArgs<Schema, BetterTableKey<Schema>, Meta>
		| CreateManyArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const operation = getCreateOperationName(
		args as CreateArgs<AnySchema, BetterTableKey<AnySchema>, unknown>,
	);
	const skipDuplicates = getSkipDuplicatesConfig(args.skipDuplicates);
	const baseBuilder = context.db.insert(runtime.table);
	const targetColumns = getSkipDuplicateTargetColumns(
		runtime,
		skipDuplicates.targets,
	);

	if (!skipDuplicates.enabled)
		return {
			builder: baseBuilder.values(args.data),
			skipDuplicates,
		};

	if (targetColumns?.length && context.dialect === 'mysql')
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.OperationError,
			details: { targets: skipDuplicates.targets },
			message: `skipDuplicates targets are not supported on ${context.dialect}`,
			operation,
			table: runtime.dbName,
		});

	if (typeof baseBuilder.ignore === 'function' && !targetColumns?.length)
		return {
			builder: baseBuilder.ignore().values(args.data),
			skipDuplicates,
		};

	const builder = baseBuilder.values(args.data);
	if (typeof builder.onConflictDoNothing === 'function')
		return {
			builder: builder.onConflictDoNothing({
				target: getConflictTarget(targetColumns),
			}),
			skipDuplicates,
		};

	throw new BetterDrizzleError({
		code: BetterDrizzleErrorCode.OperationError,
		details: { targets: skipDuplicates.targets },
		message: `skipDuplicates is not supported for ${context.dialect}`,
		operation,
		table: runtime.dbName,
	});
};

const hasProjection = (
	args: { include?: unknown; select?: unknown } | undefined,
) => Boolean(args?.select || args?.include);

// Stamps scope columns on insert rows; returns `rows` when nothing changes.
const stampRows = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	rows: readonly Record<string, unknown>[],
) => {
	let result: Record<string, unknown>[] | undefined;
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index] as Record<string, unknown>;
		const stamped = stampInsert(context, runtime, row);
		if (stamped !== row) (result ??= rows.slice())[index] = stamped;
	}
	return result ?? rows;
};

const insertsWhere = (
	fields: readonly string[],
	where: Record<string, unknown>,
	create: Record<string, unknown>,
) => {
	for (const field of fields) {
		const value = where[field];
		if (value == null || value !== create[field]) return false;
	}
	return true;
};

// The key whose conflict hits the row `where` finds: the primary key or a
// unique key that `where` alone pins to the `create` values. Any other
// condition in `where` takes the read-then-write path.
const getConflictFields = (
	runtime: TableRuntime,
	where: unknown,
	create: Record<string, unknown>,
): readonly string[] | undefined => {
	if (!isSimpleRecord(where)) return;
	let size = 0;
	let first = '';
	for (const key in where) if (size++ === 0) first = key;
	if (size === 0) return;
	const primaryKey = runtime.primaryKeyFields;
	if (primaryKey.length === size && insertsWhere(primaryKey, where, create))
		return primaryKey;
	if (size === 1 && runtime.columns[first]?.isUnique) {
		const value = where[first];
		if (value != null && value === create[first]) return [first];
	}
	for (const key of runtime.uniqueKeys)
		if (key.length === size && insertsWhere(key, where, create)) return key;
};

// ON DUPLICATE KEY UPDATE fires on any unique key: the conflict key must be
// the only one that can match, so a unique key target also needs a primary
// key that the insert neither sets nor fills with a static default.
const isOnlyMysqlKey = (
	runtime: TableRuntime,
	fields: readonly string[],
	create: Record<string, unknown>,
) => {
	const config = getMysqlTableConfig(runtime.table as never);
	let count = config.uniqueConstraints.length;
	for (const column of config.columns)
		if (column.isUnique && !runtime.primaryKey.includes(column)) count++;
	for (const index of config.indexes) if (index.config.unique) count++;
	if (fields === runtime.primaryKeyFields) return count === 0;
	if (count !== 1) return false;
	for (const column of runtime.primaryKey)
		if (column.default !== undefined) return false;
	for (const field of runtime.primaryKeyFields)
		if (create[field] !== undefined) return false;
	return true;
};

/**
 * MySQL's ON DUPLICATE KEY UPDATE fires on any unique key, not on a chosen
 * target. The native batch path is only safe when the target is one of the
 * table's unique keys and no other unique key can collide: none of its
 * columns is set by the rows or filled by a static default.
 */
const assertMysqlUpsertTarget = (
	runtime: TableRuntime,
	targetColumns: AnyColumn[],
	rows: readonly Record<string, unknown>[],
) => {
	const config = getMysqlTableConfig(runtime.table as never);
	const keys: unknown[][] = runtime.primaryKey.length
		? [runtime.primaryKey]
		: [];
	for (const column of config.columns)
		if (column.isUnique) keys.push([column]);
	for (const constraint of config.uniqueConstraints)
		keys.push(constraint.columns);
	for (const index of config.indexes)
		if (index.config.unique) keys.push(index.config.columns);

	const isTarget = (key: unknown[]) =>
		key.length === targetColumns.length &&
		key.every((column) => targetColumns.includes(column as AnyColumn));
	const fail = (message: string, details?: Record<string, unknown>) => {
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			details: {
				target: targetColumns.map((column) => column.name),
				...details,
			},
			message,
			operation: 'upsertMany',
			table: runtime.dbName,
		});
	};

	if (!keys.some(isTarget))
		fail(
			'upsertMany target must be the primary key or a unique key on MySQL.',
		);

	for (const key of keys) {
		if (isTarget(key)) continue;
		for (const column of key) {
			const field = Object.keys(runtime.columns).find(
				(name) => runtime.columns[name] === column,
			);
			if (
				!field ||
				(column as AnyColumn).default !== undefined ||
				rows.some((row) => row[field] !== undefined)
			)
				fail(
					`upsertMany on MySQL cannot target (${targetColumns.map((target) => target.name).join(', ')}) while another unique key can match: ON DUPLICATE KEY UPDATE would update the row that key matches.`,
					{ column: field ?? String(column) },
				);
		}
	}
};

const hasRelationSelection = (
	runtime: TableRuntime,
	select?: Record<string, unknown>,
) => {
	if (!select) return false;

	for (const key in select) if (runtime.relationNames.has(key)) return true;

	return false;
};

const getDirectSelection = (
	runtime: TableRuntime,
	select?: Record<string, unknown>,
	context?: RuntimeContext<AnySchema, unknown>,
	include?: unknown,
) => {
	const counts = context
		? getRelationCountSelection(context, runtime, { include })
		: undefined;
	if (!select && !counts) return;

	const selection = Object.create(null) as Record<string, unknown>;
	let hasSelection = false;
	if (!select)
		for (const key in runtime.columns) {
			selection[key] = runtime.columns[key];
			hasSelection = true;
		}

	if (select)
		for (const key in select) {
			if (
				!Object.hasOwn(runtime.columns, key) &&
				!runtime.relationNames.has(key)
			)
				throw new BetterDrizzleError({
					code: BetterDrizzleErrorCode.InvalidArgs,
					details: { field: key },
					message: `Unknown relation or column "${key}" on "${runtime.dbName}".`,
					operation: 'relation',
					table: runtime.dbName,
				});
			if (select[key] !== true || runtime.relationNames.has(key))
				continue;

			const column = runtime.columns[key];
			selection[key] = column;
			hasSelection = true;
		}

	if (counts) {
		selection[getCountKey(runtime, include) as string] = counts;

		hasSelection = true;
	}

	return hasSelection ? selection : undefined;
};

const canUseDirectRead = (
	runtime: TableRuntime,
	args?: { include?: unknown; select?: unknown },
) =>
	(!args?.include ||
		Object.keys(args.include as Record<string, unknown>).every(
			(key) => key === 'count' || key === '_count',
		)) &&
	!hasRelationSelection(
		runtime,
		args?.select as Record<string, unknown> | undefined,
	);

const compileFastWhere = (runtime: TableRuntime, where: unknown) => {
	if (!isSimpleRecord(where)) return;

	const conditions = [];

	for (const key in where) {
		const value = where[key];
		if (value === undefined || runtime.relationNames.has(key)) return;

		const column = runtime.columns[key];
		if (!column || Array.isArray(value)) return;
		if (isSimpleRecord(value) && !(value instanceof Uint8Array)) {
			if (!(value instanceof Placeholder)) return;
			conditions.push(eq(column, sql.param(value, column)));
			continue;
		}

		conditions.push(value === null ? isNull(column) : eq(column, value));
	}

	return conditions.length ? and(...conditions) : undefined;
};

// A `param()` placeholder counts: only prepared reads accept it.
const isPinnedValue = (value: unknown): boolean => {
	if (value === null || value === undefined) return false;
	if (
		typeof value !== 'object' ||
		value instanceof Date ||
		value instanceof Uint8Array ||
		value instanceof Placeholder
	)
		return true;
	// `{ equals: v }` is the same equality as `v`.
	for (const key in value) if (key !== 'equals') return false;
	return isPinnedValue((value as { equals?: unknown }).equals);
};

// True when `where` holds an equality on the whole primary key or on every
// column of a unique key, so the statement cannot touch more than one row.
const pinsOneRow = (runtime: TableRuntime, where: unknown): boolean => {
	if (!isSimpleRecord(where)) return false;
	const fields = runtime.primaryKeyFields;
	let pinned = fields.length > 0;
	for (const field of fields)
		if (!isPinnedValue(where[field])) {
			pinned = false;
			break;
		}
	if (pinned) return true;
	for (const key in where)
		if (runtime.columns[key]?.isUnique && isPinnedValue(where[key]))
			return true;
	for (const key of runtime.uniqueKeys) {
		pinned = true;
		for (const field of key)
			if (!isPinnedValue(where[field])) {
				pinned = false;
				break;
			}
		if (pinned) return true;
	}
	// Any pinned conjunct pins the whole filter (e.g. soft delete's `AND` wrap).
	const all = where.AND;
	if (Array.isArray(all)) {
		for (const item of all) if (pinsOneRow(runtime, item)) return true;
		return false;
	}
	return all !== undefined && pinsOneRow(runtime, all);
};

const assertUniqueWhere = (runtime: TableRuntime, where: unknown) => {
	if (pinsOneRow(runtime, where)) return;
	throw new BetterDrizzleError({
		code: BetterDrizzleErrorCode.UniqueWhereRequired,
		details: { where },
		message: `findUnique on "${runtime.dbName}" needs a where that pins one row: equality on the whole primary key or on every column of a unique key.`,
		operation: 'findUnique',
		table: runtime.dbName,
	});
};

type SingleRowBuilder = {
	limit(limit: number): Promise<unknown>;
	orderBy(...columns: unknown[]): SingleRowBuilder;
};

// MySQL: native `ORDER BY pk LIMIT 1`, matching `getSingleRowOrder` reads.
const limitMysqlBuilder = (runtime: TableRuntime, builder: unknown) => {
	const target = builder as SingleRowBuilder;
	return (
		runtime.primaryKey.length
			? target.orderBy(...runtime.primaryKey)
			: target
	).limit(1);
};

// MySQL has no RETURNING, so an update/delete whose where does not pin one row
// reads, locks, and writes that row inside a transaction (implicit if needed).
export const needsLockedSingleRowWrite = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	where: unknown,
) =>
	context.dialect === 'mysql' &&
	runtime.primaryKey.length > 0 &&
	!pinsOneRow(runtime, where);

const getSingleRowOrder = (runtime: TableRuntime) =>
	runtime.primaryKeyFields.length
		? runtime.primaryKeyFields.map((field) => ({ [field]: 'asc' }))
		: undefined;

// PostgreSQL/SQLite: `predicate AND key IN (SELECT key ... WHERE predicate
// LIMIT 1)`, keyed by the primary key, or rowid/ctid for tables without one.
// The outer predicate is rechecked against the latest row version when a
// concurrent write locked it first, so guards like `count > 0` still hold.
const restrictToOneRow = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	predicate: SQL,
) => {
	const keys: unknown[] = runtime.primaryKey.length
		? runtime.primaryKey
		: [sql.raw(context.dialect === 'sqlite' ? 'rowid' : 'ctid')];
	const selection = Object.create(null) as Record<string, unknown>;
	for (let index = 0; index < keys.length; index++)
		selection[`k${index}`] = keys[index];
	const subquery = context.db
		.select(selection)
		.from(runtime.table)
		.where(predicate)
		.limit(1);
	return and(
		predicate,
		keys.length === 1
			? sql`${keys[0]} in ${subquery}`
			: sql`(${sql.join(keys as SQL[], sql`, `)}) in ${subquery}`,
	) as SQL;
};

const getPredicate = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	tableName: BetterTableKey<Schema>,
	where: unknown,
) =>
	compileFastWhere(runtime, where) ??
	compileWhereInput(
		{
			...context,
			runtime,
			tableName: tableName as string,
		},
		where as CompilableWhere | undefined,
	);

/** Read predicate: the compiled `where` ANDed with the model scope. */
const getReadPredicate = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	tableName: BetterTableKey<Schema>,
	where: unknown,
	rootArgs?: object,
) => {
	const predicate = getPredicate(context, runtime, tableName, where);
	if (context.scopes === undefined) return predicate;
	const scope = scopePredicate(
		context,
		runtime,
		undefined,
		rootArgs as Record<string, unknown> | undefined,
		context.writeScope === runtime,
	);
	return scope && predicate ? and(predicate, scope) : (scope ?? predicate);
};

/**
 * Write predicate: an empty `where` stays a no-op (`undefined`); otherwise
 * the compiled `where` is ANDed with the strict model scope.
 */
const getWritePredicate = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	tableName: BetterTableKey<Schema>,
	where: unknown,
	rootArgs?: object,
) => {
	const predicate = getPredicate(context, runtime, tableName, where);
	if (!predicate || context.scopes === undefined) return predicate;
	const scope = scopePredicate(
		context,
		runtime,
		undefined,
		rootArgs as Record<string, unknown> | undefined,
		true,
	);
	return scope ? and(predicate, scope) : predicate;
};

const buildReadState = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(context, tableName as string);
	const where = getReadPredicate(
		context,
		runtime,
		tableName,
		args?.where,
		args,
	);
	const whereContext = {
		...context,
		runtime,
		tableName: tableName as string,
		rootArgs: args,
	} as WhereCompilerContext<Schema, Meta>;
	const cursorWhere = compileCursorWhere(
		whereContext,
		args?.cursor,
		args?.orderBy,
		args?.take,
	);

	return {
		limit:
			typeof args?.take === 'number' ? Math.abs(args.take) : args?.take,
		offset: args?.skip,
		orderBy: compileOrderBy(
			whereContext,
			args?.orderBy,
			args?.cursor,
			args?.take,
		),
		runtime,
		select: getDirectSelection(
			runtime,
			args?.select as Record<string, unknown> | undefined,
			context as RuntimeContext<AnySchema, unknown>,
			args?.include,
		),
		where: and(where, cursorWhere),
	};
};

const resolveLockTables = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	operation: string,
	targets: readonly string[] | undefined,
) => {
	if (!targets?.length) return;

	const resolved: TableRuntime[] = [];
	const seen = new Set<string>();

	for (const target of targets) {
		let tableRuntime = context.tables[target];

		if (!tableRuntime)
			for (const key in context.tables)
				if (context.tables[key]?.dbName === target) {
					tableRuntime = context.tables[key];
					break;
				}

		if (!tableRuntime)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.InvalidArgs,
				details: { target },
				message: `Invalid lock table "${target}" for table "${runtime.dbName}"`,
				operation,
				table: runtime.dbName,
			});

		if (seen.has(tableRuntime.dbName)) continue;

		seen.add(tableRuntime.dbName);
		resolved.push(tableRuntime);
	}

	return resolved;
};

const resolveReadLock = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	operation: string,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const lock = args?.lock;
	if (!lock) return;

	if (context.options.locks?.transactionsOnly && !context.transaction)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.LockRequiresTransaction,
			details: {
				lock,
				transactionsOnly: true,
			},
			message: 'Row locks can only be used inside a transaction.',
			operation,
			table: runtime.dbName,
		});

	if (context.dialect === 'sqlite')
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.LockNotSupported,
			details: { dialect: context.dialect, lock },
			dialect: context.dialect,
			message: 'Row locks are not supported on SQLite.',
			operation,
			table: runtime.dbName,
		});

	const normalized =
		typeof lock === 'string'
			? {
					mode: lock,
					noWait: undefined,
					skipLocked: undefined,
					tables: undefined,
				}
			: lock;

	if (normalized.noWait && normalized.skipLocked)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			details: { lock },
			message: 'lock cannot enable both noWait and skipLocked.',
			operation,
			table: runtime.dbName,
		});

	if (
		context.dialect === 'mysql' &&
		(normalized.mode === 'keyShare' || normalized.mode === 'noKeyUpdate')
	)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.LockNotSupported,
			details: { dialect: context.dialect, lock },
			dialect: context.dialect,
			message: `Lock mode "${normalized.mode}" is not supported on MySQL.`,
			operation,
			table: runtime.dbName,
		});

	if (normalized.tables?.length && context.dialect !== 'pg')
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.LockNotSupported,
			details: { dialect: context.dialect, lock },
			dialect: context.dialect,
			message: 'lock.tables is only supported on PostgreSQL.',
			operation,
			table: runtime.dbName,
		});

	return {
		noWait: normalized.noWait ? true : undefined,
		skipLocked: normalized.skipLocked ? true : undefined,
		strength: LOCK_STRENGTH_MAP[normalized.mode],
		tables: resolveLockTables(
			context,
			runtime,
			operation,
			normalized.tables,
		),
	} satisfies ResolvedLockOption;
};

const applyReadLock = (
	query: SelectQueryLike,
	runtime: TableRuntime,
	operation: string,
	lock: ResolvedLockOption,
) => {
	if (typeof query.for !== 'function')
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.LockNotSupported,
			details: { lock: lock.strength },
			message:
				'The current Drizzle select builder does not support row locks.',
			operation,
			table: runtime.dbName,
		});

	const config = Object.create(null) as Record<string, unknown>;
	if (lock.noWait) config.noWait = true;
	if (lock.skipLocked) config.skipLocked = true;
	if (lock.tables?.length)
		config.of = lock.tables.map((table) => table.table);

	return query.for(
		lock.strength,
		Object.keys(config).length ? config : undefined,
	);
};

export const normalizeLockError = (
	error: unknown,
	runtime: TableRuntime,
	operation: string,
	lock: unknown,
) => {
	if (error instanceof BetterDrizzleError) return error;

	const info = getDatabaseErrorInfo(error);
	const code = `${info.code ?? ''}`.toLowerCase();
	const errno = Number(info.errno);
	const message = info.message.toLowerCase();

	if (
		code === '55p03' ||
		errno === 1205 ||
		errno === 3572 ||
		message.includes('lock timeout') ||
		message.includes('could not obtain lock') ||
		message.includes('could not be acquired immediately') ||
		message.includes('nowait is set')
	)
		return BetterDrizzleError.from(error, {
			code: BetterDrizzleErrorCode.LockTimeout,
			details: { lock },
			message:
				error instanceof Error
					? error.message
					: 'Failed to acquire the requested row lock.',
			operation,
			table: runtime.dbName,
		});

	return error;
};

const executeReadQuery = async (
	query: SelectQueryLike,
	runtime: TableRuntime,
	operation: string,
	lock: unknown,
) => {
	try {
		return await query;
	} catch (error) {
		throw normalizeLockError(error, runtime, operation, lock);
	}
};

const buildDirectReadQuery = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const state = buildReadState(context, tableName, args);
	let query = context.db.select(state.select).from(state.runtime.table);

	if (state.where) query = query.where(state.where);
	if (state.orderBy?.length) query = query.orderBy(...state.orderBy);
	if (state.limit !== undefined) query = query.limit(state.limit);
	if (state.offset !== undefined) query = query.offset(state.offset);

	return query;
};

const getJoinedRelation = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const include = args?.include as Record<string, unknown> | undefined;
	if (!include || args?.select) return;

	const relationNames = Object.keys(include);
	if (relationNames.length !== 1) return;

	const relationName = relationNames[0];
	if (!relationName || include[relationName] !== true) return;

	const relationState = runtime.relations[relationName];
	if (!relationState || relationState.kind !== 'one') return;

	return {
		relationName,
		relationRuntime: getTableRuntime(context, relationState.tableName),
		relationState,
	};
};

const getJoinedRelationWhere = (
	runtime: TableRuntime,
	relationName: string,
	where: unknown,
) => {
	if (!isSimpleRecord(where)) return;

	const baseWhere = Object.create(null) as Record<string, unknown>;
	let hasBaseWhere = false;
	let relationWhere: Record<string, unknown> | undefined;

	for (const key in where) {
		const value = where[key];

		if (key === relationName) {
			if (
				!isSimpleRecord(value) ||
				value.is === null ||
				!isSimpleRecord(value.is)
			)
				return;

			for (const relationKey in value) if (relationKey !== 'is') return;

			relationWhere = value.is;
			continue;
		}

		if (runtime.relationNames.has(key)) return;
		baseWhere[key] = value;
		hasBaseWhere = true;
	}

	if (!relationWhere) return;

	return {
		baseWhere: hasBaseWhere ? baseWhere : undefined,
		relationWhere,
	};
};

export const buildJoinedOneRelationQuery = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(context, tableName as string);
	const joinedRelation = getJoinedRelation(context, runtime, args);
	if (!joinedRelation) return;

	const relationWhere = getJoinedRelationWhere(
		runtime,
		joinedRelation.relationName,
		args?.where,
	);
	if (!relationWhere) return;

	const selection = {
		...runtime.columns,
		[joinedRelation.relationName]: joinedRelation.relationRuntime.columns,
	};
	const joinConditions = [];

	for (
		let index = 0;
		index < joinedRelation.relationState.fields.length;
		index += 1
	) {
		const sourceField = joinedRelation.relationState.fields[index];
		const referenceField = joinedRelation.relationState.references[index];
		if (!sourceField || !referenceField) continue;
		joinConditions.push(eq(sourceField, referenceField));
	}

	const baseWhere = getReadPredicate(
		context,
		runtime,
		tableName,
		relationWhere.baseWhere,
		args,
	);
	const relationPredicate = compileWhereInput(
		{
			...context,
			runtime: joinedRelation.relationRuntime,
			tableName: joinedRelation.relationState.tableName,
		},
		relationWhere.relationWhere,
	);
	const whereContext = {
		...context,
		runtime,
		tableName: tableName as string,
		rootArgs: args,
	} as WhereCompilerContext<Schema, Meta>;
	const cursorWhere = compileCursorWhere(
		whereContext,
		args?.cursor,
		args?.orderBy,
		args?.take,
	);
	const orderBy = compileOrderBy(
		whereContext,
		args?.orderBy,
		args?.cursor,
		args?.take,
	);
	let query = context.db
		.select(selection)
		.from(runtime.table)
		.innerJoin(
			joinedRelation.relationRuntime.table,
			and(...joinConditions),
		);
	const where = and(
		baseWhere,
		relationPredicate,
		scopePredicate(context, joinedRelation.relationRuntime),
		cursorWhere,
	);

	if (where) query = query.where(where);
	if (orderBy?.length) query = query.orderBy(...orderBy);
	if (args?.take !== undefined)
		query = query.limit(
			typeof args.take === 'number' ? Math.abs(args.take) : args.take,
		);
	if (args?.skip !== undefined) query = query.offset(args.skip);

	return query;
};

/**
 * Finds multiple records matching the given query arguments. Uses a fast
 * direct-read path when no relation loading is needed, a joined single-relation
 * path for single one-relation includes, and the batched relation loader
 * otherwise.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to query.
 * @param args      - Query arguments (where, select, include, orderBy, take, skip, cursor).
 * @returns A promise resolving to an array of matching records.
 */
export const findManyRecords = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
	operation = 'findMany',
): Promise<Record<string, unknown>[]> => {
	const relational = prepareRelationalRead(context, tableName, args);
	if (relational && !args?.lock) {
		const rows = await buildDirectReadQuery(
			context,
			tableName,
			relational.args as QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
		);
		if (args?.cursor && typeof args.take === 'number' && args.take < 0)
			rows.reverse();
		return hydrateRelations(
			context,
			getTableRuntime(context, tableName as string),
			rows,
			args as QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
			relational.source,
		);
	}
	const query = buildFindManyQuery(context, tableName, args, operation);
	if (args?.cursor && typeof args.take === 'number' && args.take < 0) {
		const rows = await (args.lock
			? executeReadQuery(
					query as SelectQueryLike,
					getTableRuntime(context, tableName as string),
					operation,
					args.lock,
				)
			: query);
		return rows.reverse();
	}

	return (
		args?.lock
			? executeReadQuery(
					query as SelectQueryLike,
					getTableRuntime(context, tableName as string),
					operation,
					args.lock,
				)
			: query
	) as Promise<Record<string, unknown>[]>;
};

export const buildFindManyQuery = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
	operation = 'findMany',
) => {
	const runtime = getTableRuntime(context, tableName as string);
	const relational = prepareRelationalRead(context, tableName, args);
	if (relational && !args?.lock)
		return buildDirectReadQuery(
			context,
			tableName,
			relational.args as QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
		);
	const joinedQuery = buildJoinedOneRelationQuery(context, tableName, args);
	const lock = resolveReadLock(context, runtime, operation, args);
	if (joinedQuery)
		return lock
			? applyReadLock(joinedQuery, runtime, operation, lock)
			: joinedQuery;
	if (canUseDirectRead(runtime, args)) {
		const query = buildDirectReadQuery(context, tableName, args);
		return lock ? applyReadLock(query, runtime, operation, lock) : query;
	}

	if (lock)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.LockNotSupported,
			details: { dialect: context.dialect, lock: args?.lock },
			dialect: context.dialect,
			message:
				'Row locks are only supported on read queries without general relation loading.',
			operation,
			table: runtime.dbName,
		});

	return buildDirectReadQuery(context, tableName, args);
};

/**
 * Finds a single record matching the given query arguments. Uses the same
 * fast-path strategy as {@link findManyRecords} but limits the result to
 * one row and returns `null` when no match is found.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to query.
 * @param args      - Query arguments.
 * @returns A promise resolving to the first matching record or `null`.
 */
export const findFirstRecord = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
	operation = 'findFirst',
): Promise<Record<string, unknown> | null> => {
	const relational = prepareRelationalRead(context, tableName, args);
	if (relational && !args?.lock) {
		if (operation === 'findUnique')
			assertUniqueWhere(
				getTableRuntime(context, tableName as string),
				args?.where,
			);
		const rows = await findManyRecords(context, tableName, {
			...args,
			take: args?.take ?? 1,
		});
		return rows[0] ?? null;
	}
	const query = buildFindFirstQuery(context, tableName, args, operation);
	const runtime = getTableRuntime(context, tableName as string);
	const rows = await (args?.lock
		? executeReadQuery(
				query as SelectQueryLike,
				runtime,
				operation,
				args.lock,
			)
		: query);

	return (Array.isArray(rows) ? (rows[0] ?? null) : (rows ?? null)) as Record<
		string,
		unknown
	> | null;
};

export const buildFindFirstQuery = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
	operation = 'findFirst',
) => {
	const runtime = getTableRuntime(context, tableName as string);
	if (operation === 'findUnique') assertUniqueWhere(runtime, args?.where);
	const relational = prepareRelationalRead(context, tableName, args);
	if (relational && !args?.lock)
		return buildDirectReadQuery(context, tableName, {
			...relational.args,
			take: args?.take ?? 1,
		} as QueryArgs<Schema, BetterTableKey<Schema>, Meta>);
	const lock = resolveReadLock(context, runtime, operation, args);
	const joinedQuery = buildJoinedOneRelationQuery(context, tableName, {
		...args,
		take: args?.take ?? 1,
	});

	if (joinedQuery) {
		return lock
			? applyReadLock(joinedQuery, runtime, operation, lock)
			: joinedQuery;
	}

	if (canUseDirectRead(runtime, args)) {
		const query = buildDirectReadQuery(context, tableName, {
			...args,
			take: args?.take ?? 1,
		});
		return lock ? applyReadLock(query, runtime, operation, lock) : query;
	}

	if (lock)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.LockNotSupported,
			details: { dialect: context.dialect, lock: args?.lock },
			dialect: context.dialect,
			message:
				'Row locks are only supported on read queries without general relation loading.',
			operation,
			table: runtime.dbName,
		});

	return buildDirectReadQuery(context, tableName, {
		...args,
		take: args?.take ?? 1,
	});
};

/**
 * Checks whether at least one record matches the given where-clause.
 * Performs a `SELECT 1 … LIMIT 1` query for efficiency.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to check.
 * @param args      - Optional where-clause to filter by.
 * @returns A promise resolving to `true` if a matching record exists.
 */
export const existsRecord = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: {
		cursor?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>['cursor'];
		where?: WhereArg<Schema, BetterTableKey<Schema>>;
	},
) => {
	const rows = await buildExistsQuery(context, tableName, args).limit(1);

	return rows.length > 0;
};

export const buildExistsQuery = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: {
		cursor?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>['cursor'];
		where?: WhereArg<Schema, BetterTableKey<Schema>>;
	},
) => {
	const runtime = getTableRuntime(context, tableName as string);
	const predicate = getReadPredicate(
		context,
		runtime,
		tableName,
		args?.where,
		args,
	);
	const cursorPredicate = compileCursorWhere(
		{
			...context,
			runtime,
			tableName: tableName as string,
		},
		args?.cursor,
		undefined,
		undefined,
		args,
	);
	let query = context.db.select({ one: sql`1` }).from(runtime.table);

	if (predicate || cursorPredicate)
		query = query.where(and(predicate, cursorPredicate));

	return query;
};

/**
 * MySQL reports generated auto-increment values through `insertId`, including
 * inserts supplying zero unless NO_AUTO_VALUE_ON_ZERO is enabled.
 */
const withInsertId = (
	runtime: TableRuntime,
	data: Record<string, unknown>,
	result: unknown,
) => {
	const header = Array.isArray(result) ? result[0] : result;
	const id = (header as { insertId?: unknown } | null)?.insertId;
	for (const field of runtime.primaryKeyFields) {
		const autoIncrement = (
			runtime.columns[field] as { autoIncrement?: boolean }
		).autoIncrement;
		if (
			autoIncrement &&
			(((typeof id === 'number' || typeof id === 'bigint') && id > 0) ||
				(typeof id === 'string' && Number(id) > 0)) &&
			data[field] !== id
		)
			data = { ...data, [field]: id };
		if (
			data[field] == null ||
			(autoIncrement && id == null && Number(data[field]) === 0)
		)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.OperationError,
				message: 'MySQL insert did not return a primary key.',
				operation: 'create',
				table: runtime.dbName,
			});
	}
	return data;
};

/**
 * Reloads a single record from the database using its primary key values.
 * Falls back to all non-undefined fields when primary keys are not available.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to reload from.
 * @param record    - The record whose primary key values are used for lookup.
 * @param args      - Optional query arguments for projection and relation loading.
 * @returns A promise resolving to the reloaded record or `null`.
 */
export const reloadRecord = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	record: Record<string, unknown>,
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(context, tableName as string);
	const primaryKeyWhere = getPrimaryKeyWhere(runtime, record);
	const where =
		Object.keys(primaryKeyWhere).length > 0
			? primaryKeyWhere
			: Object.fromEntries(
					Object.entries(record).filter(
						([, value]) => value !== undefined,
					),
				);

	const rows = await findManyRecords(context, tableName, {
		...args,
		take: 1,
		where: where as WhereArg<Schema, BetterTableKey<Schema>>,
	});

	return (rows[0] ?? null) as Record<string, unknown> | null;
};

/**
 * Reloads records in bounded primary-key batches, preserving input order.
 * Filters out any records that could not be found after reload.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to reload from.
 * @param records   - The records to reload.
 * @param args      - Optional query arguments for projection and relation loading.
 * @returns A promise resolving to an array of successfully reloaded records.
 */
export const reloadRecords = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	records: Record<string, unknown>[],
	args?: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	if (!records.length) return [];
	const runtime = getTableRuntime(context, tableName as string);
	const fields = runtime.primaryKeyFields;
	const countKey = getCountKey(runtime, args?.include);
	// A relation count can replace the scalar key in the projected result.
	let batchable =
		fields.length > 0 && (!countKey || !fields.includes(countKey));
	for (const record of records)
		for (const field of fields) {
			const value = record[field];
			if (
				value == null ||
				(typeof value === 'object' &&
					!(value instanceof Date) &&
					!(value instanceof Uint8Array))
			)
				batchable = false;
		}
	if (!batchable) {
		const rows = await Promise.all(
			records.map((record) =>
				reloadRecord(context, tableName, record, args),
			),
		);
		return rows.filter(
			(row): row is Record<string, unknown> => row !== null,
		);
	}

	const select = args?.select as Record<string, unknown> | undefined;
	let selected = false;
	for (const field in select)
		if (select[field] === true || runtime.relationNames.has(field))
			selected = true;
	const hidden = selected
		? fields.filter((field) => select?.[field] !== true)
		: [];
	const readArgs = hidden.length
		? ({ ...args, select: { ...select } } as typeof args)
		: args;
	for (const field of hidden)
		(readArgs!.select as Record<string, unknown>)[field] = true;
	let maxParams = Math.min(10_000, context.driver.maxParams);
	if (
		context.scopes !== undefined ||
		args?.include ||
		context.driver.maxParams < 10_000
	) {
		const { params } = (
			buildDirectReadQuery(context, tableName, readArgs) as unknown as {
				toSQL(): { params: unknown[] };
			}
		).toSQL();
		maxParams = Math.min(
			maxParams,
			context.driver.maxParams - params.length,
		);
		if (maxParams < fields.length)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.InvalidArgs,
				message:
					'Reload filters leave no bind parameters for primary keys.',
				operation: 'createMany',
				table: runtime.dbName,
			});
	}
	const byKey = new Map<string, Record<string, unknown>>();
	for (const where of buildLinkPredicates(
		runtime,
		records,
		runtime.primaryKey,
		runtime.primaryKey,
		maxParams,
	)) {
		const rows = await findManyRecords(context, tableName, {
			...readArgs,
			where,
		});
		for (const row of rows)
			byKey.set(rowKey(runtime, row, runtime.primaryKey)!, row);
	}
	const ordered = [];
	for (const record of records) {
		const row = byKey.get(rowKey(runtime, record, runtime.primaryKey)!);
		if (!row) continue;
		for (const field of hidden) delete row[field];
		ordered.push(row);
	}
	return ordered;
};

/**
 * Inserts a single record and returns the created row. When the database
 * supports `RETURNING`, the row is returned directly; otherwise it is
 * reloaded from the database. When `select` or `include` is specified,
 * the record is reloaded with the requested projection.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to insert into.
 * @param args      - Create arguments including `data` and optional projection.
 * @returns A promise resolving to the created record or `null`.
 */
export const createRecord = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: CreateArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(context, tableName as string);
	if (hasProjection(args)) validateProjection(context, runtime, args);
	let data =
		context.scopes === undefined
			? (args.data as Record<string, unknown>)
			: stampInsert(
					context,
					runtime,
					args.data as Record<string, unknown>,
				);
	const relational = hasRelationData(runtime, data, 'create');
	const prepared = relational
		? await prepareRelationWrite(context, runtime, data, true)
		: undefined;
	if (prepared) data = prepared.scalar;
	if (context.dialect === 'mysql') {
		let completeKey = runtime.primaryKeyFields.length > 0;
		for (const field of runtime.primaryKeyFields) {
			const column = runtime.columns[field]!;
			let value = data[field];
			if (value === undefined) {
				value = column.defaultFn ? column.defaultFn() : column.default;
				if (value !== undefined && !isSQLWrapper(value)) {
					if (data === args.data) data = { ...data };
					data[field] = value;
				}
			}
			if (
				value == null &&
				(column as { autoIncrement?: boolean }).autoIncrement
			)
				continue;
			if (
				value == null ||
				isSQLWrapper(value) ||
				value instanceof Placeholder
			)
				completeKey = false;
		}
		if (!completeKey)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.InvalidArgs,
				message:
					'MySQL create requires a complete primary key or an auto-increment key.',
				operation: 'create',
				table: runtime.dbName,
			});
	}
	const writeArgs =
		data === args.data ? args : ({ ...args, data } as typeof args);
	const { builder, skipDuplicates } = applyInsertOnConflict(
		context,
		runtime,
		writeArgs,
	);

	if (typeof builder.returning === 'function') {
		const rows = await builder.returning();
		const created = rows[0] ?? null;
		if (!created) return null;
		if (prepared)
			await applyRelationWrites(
				context,
				runtime,
				created,
				prepared.relations,
				true,
			);
		if (!hasProjection(args) && !prepared) return created;
		return reloadRecord(context, tableName, created, args);
	}

	const result = await builder;
	if (skipDuplicates.enabled && (getAffectedCount(result) ?? 0) === 0)
		return null;

	const created = await reloadRecord(
		context,
		tableName,
		withInsertId(
			runtime,
			writeArgs.data as Record<string, unknown>,
			result,
		),
		prepared ? undefined : args,
	);
	if (!created) return null;
	if (prepared)
		await applyRelationWrites(
			context,
			runtime,
			created,
			prepared.relations,
			true,
		);
	return prepared ? reloadRecord(context, tableName, created, args) : created;
};

/**
 * Inserts multiple records in a single query. Returns a `BatchResult`
 * containing the count of inserted rows and, when supported, the
 * inserted data. When `select` or `include` is specified, the
 * inserted records are reloaded with the requested projection.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to insert into.
 * @param args      - CreateMany arguments including `data` array and optional projection.
 * @returns A promise resolving to a `BatchResult` with count and optional data.
 */
export const createManyRecords = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: CreateManyArgs<Schema, BetterTableKey<Schema>, Meta>,
	validated = false,
): Promise<BatchResult<Record<string, unknown>>> => {
	if (!args.data.length) return { count: 0 };
	const runtime = getTableRuntime(context, tableName as string);
	if (!validated)
		assertColumnRows(
			runtime,
			args.data as readonly Record<string, unknown>[],
			'createMany',
		);
	if (context.scopes !== undefined) {
		const data = stampRows(
			context,
			runtime,
			args.data as readonly Record<string, unknown>[],
		);
		if (data !== args.data) args = { ...args, data } as typeof args;
	}
	let batchSize = getBatchSize(args.batchSize, 'createMany');
	if (context.driver.d1)
		batchSize = fitD1Batch(
			context,
			runtime,
			args.data as readonly Record<string, unknown>[],
			batchSize,
			0,
			'createMany',
		);
	if (batchSize && args.data.length > batchSize)
		return runBatches(args, batchSize, (chunk) =>
			createManyRecords(context, tableName, chunk, true),
		);

	if (hasProjection(args)) validateProjection(context, runtime, args);
	const { builder, skipDuplicates } = applyInsertOnConflict(
		context,
		runtime,
		args,
	);

	if (typeof builder.returning !== 'function') {
		const result = await builder;
		const count =
			getAffectedCount(result) ??
			(skipDuplicates.enabled ? 0 : args.data.length);
		return { count };
	}

	let selection =
		hasProjection(args) && runtime.primaryKey.length
			? (Object.create(null) as Record<string, AnyColumn>)
			: undefined;
	if (selection)
		for (const field of runtime.primaryKeyFields) {
			const column = runtime.columns[field]!;
			// Custom decoders can erase the key needed by the reload fallback.
			if (column.dataType.startsWith('custom')) {
				selection = undefined;
				break;
			}
			selection[field] = column;
		}
	const rows = await builder.returning(selection);
	if (!rows.length) return { count: 0 };
	if (!hasProjection(args)) return { count: rows.length, data: rows };

	const data = await reloadRecords(context, tableName, rows, args);
	return { count: rows.length, data: data.length ? data : undefined };
};

const upsertManyChunk = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: UpsertManyArgs<Schema, BetterTableKey<Schema>, Meta>,
	compiledArgs = args,
): Promise<BatchResult<Record<string, unknown>>> => {
	const runtime = getTableRuntime(context, tableName as string);
	const targetColumns = getTargetColumns(context, runtime, args.target);
	const selection = getReturningSelection(
		runtime,
		args.select as Record<string, unknown> | undefined,
	);
	const update = buildUpsertManySet(context, runtime, args, targetColumns);
	const set = compileUpdateMutations(
		runtime,
		context.dialect,
		'upsertMany',
		update,
		context as RuntimeContext<AnySchema, unknown>,
	);
	if (getCompiledUpdateSet(update)) compiledUpdateSets.set(compiledArgs, set);

	if (!Object.keys(set).length)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			details: { target: args.target, update: args.update },
			message: 'upsertMany update must affect at least one column.',
			operation: 'upsertMany',
			table: runtime.dbName,
		});

	const builder = context.db.insert(runtime.table).values(args.data);
	if (
		context.dialect === 'mysql' &&
		typeof builder.onDuplicateKeyUpdate === 'function'
	) {
		if (args.where)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.OperationError,
				message: 'upsertMany where is not supported on MySQL.',
				operation: 'upsertMany',
				table: runtime.dbName,
			});
		assertMysqlUpsertTarget(
			runtime,
			targetColumns,
			args.data as readonly Record<string, unknown>[],
		);
		// ON DUPLICATE KEY UPDATE has no WHERE: a row outside the scope keeps
		// every value through `IF(scope, new, current)`.
		const scope = scopeConflictWhere(context, runtime);
		if (scope)
			for (const key in set) {
				const column = runtime.columns[key] as AnyColumn;
				const value = set[key];
				set[key] = sql`if(${scope}, ${
					isSQLWrapper(value) ? value : sql.param(value, column)
				}, ${column})`;
			}
		// MySQL reports 1 per insert and 2 per update, so count the rows sent.
		await builder.onDuplicateKeyUpdate({ set });
		return { count: args.data.length };
	}
	if (typeof builder.onConflictDoUpdate !== 'function')
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.OperationError,
			message: `upsertMany is not supported for ${context.dialect}.`,
			operation: 'upsertMany',
			table: runtime.dbName,
		});

	const where =
		args.where === undefined
			? undefined
			: getPredicate(context, runtime, tableName, args.where);
	const scope = scopeConflictWhere(context, runtime);
	const query = builder.onConflictDoUpdate({
		set,
		setWhere: scope && where ? and(where, scope) : (scope ?? where),
		target: getConflictTarget(targetColumns) ?? targetColumns,
	});

	if (typeof query.returning === 'function') {
		const rows = await query.returning(selection);
		return {
			count: rows.length,
			data: rows.length ? rows : undefined,
		};
	}

	const result = await query;
	return {
		count: getAffectedCount(result) ?? args.data.length,
	};
};

/**
 * Upserts multiple records in a native batch statement using an explicit
 * conflict target. Designed for the fastest supported path and intentionally
 * fails early when the request cannot be expressed efficiently.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to upsert into.
 * @param args      - Batch upsert arguments including `data`, `target`,
 *   `update`, and optional `select`, `batchSize`, and `where`.
 * @returns A promise resolving to a `BatchResult` with affected count and
 *   optional returned rows.
 */
export const upsertManyRecords = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: UpsertManyArgs<Schema, BetterTableKey<Schema>, Meta>,
): Promise<BatchResult<Record<string, unknown>>> => {
	if (!args.data.length) {
		getReturningSelection(
			getTableRuntime(context, tableName as string),
			args.select as Record<string, unknown> | undefined,
		);
		return { count: 0 };
	}

	assertColumnRows(
		getTableRuntime(context, tableName as string),
		args.data as readonly Record<string, unknown>[],
		'upsertMany',
	);
	let writeArgs = args;
	if (context.scopes !== undefined) {
		const data = stampRows(
			context,
			getTableRuntime(context, tableName as string),
			args.data as readonly Record<string, unknown>[],
		);
		if (data !== args.data) writeArgs = { ...args, data } as typeof args;
	}
	let batchSize = getBatchSize(args.batchSize, 'upsertMany');
	if (context.driver.d1) {
		const runtime = getTableRuntime(context, tableName as string);
		// The `SET`, `WHERE` and scope parameters repeat in every chunk.
		let reserved = 0;
		const set = compileUpdateMutations(
			runtime,
			context.dialect,
			'upsertMany',
			buildUpsertManySet(
				context,
				runtime,
				args,
				getTargetColumns(context, runtime, args.target),
			),
			context as RuntimeContext<AnySchema, unknown>,
		);
		for (const key in set) reserved += countSqlParams(context, set[key]);
		if (args.where !== undefined)
			reserved += countSqlParams(
				context,
				getPredicate(context, runtime, tableName, args.where),
			);
		reserved += countSqlParams(
			context,
			scopeConflictWhere(context, runtime),
		);
		batchSize = fitD1Batch(
			context,
			runtime,
			writeArgs.data as readonly Record<string, unknown>[],
			batchSize,
			reserved,
			'upsertMany',
		);
	}
	if (!batchSize || args.data.length <= batchSize)
		return upsertManyChunk(context, tableName, writeArgs, args);

	return runBatches(writeArgs, batchSize, (chunk) =>
		upsertManyChunk(context, tableName, chunk, args),
	);
};

/**
 * Updates a single record matching the where-clause and returns the updated row.
 * Uses `RETURNING` when available; otherwise reloads from the database. When
 * `select` or `include` is specified, the record is reloaded with the
 * requested projection.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to update.
 * @param args      - Update arguments including `data` and `where`.
 * @returns A promise resolving to the updated record or `null` if not found.
 */
export const updateRecord = async <Schema extends AnySchema, Meta>(
	baseContext: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: UpdateArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(baseContext, tableName as string);
	const context =
		baseContext.scopes === undefined
			? baseContext
			: writeContext(baseContext, runtime);
	if (hasProjection(args)) validateProjection(context, runtime, args);
	if (hasRelationData(runtime, args.data, 'update')) {
		const scalar = splitRelationData(
			runtime,
			args.data as Record<string, unknown>,
		).scalar;
		compileUpdateMutations(
			runtime,
			context.dialect,
			'update',
			scalar,
			context as RuntimeContext<AnySchema, unknown>,
		);
		const matches = await findManyRecords(context, tableName, {
			take: 2,
			where: args.where,
		});
		if (!matches.length) return null;
		if (matches.length > 1)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.OperationError,
				details: { matches: matches.length },
				message:
					'Relational update requires where to identify exactly one record.',
				operation: 'update',
				table: runtime.dbName,
			});
		let current = matches[0] as Record<string, unknown>;
		const prepared = await prepareRelationWrite(
			context,
			runtime,
			args.data as Record<string, unknown>,
			false,
			current,
		);
		if (hasUpdateValues(prepared.scalar)) {
			const primaryWhere = getPrimaryKeyWhere(runtime, current);
			const predicate = getWritePredicate(
				context,
				runtime,
				tableName,
				primaryWhere,
				args,
			);
			if (!predicate) return null;
			const set = compileUpdateMutations(
				runtime,
				context.dialect,
				'update',
				prepared.scalar,
			);
			if (getCompiledUpdateSet(prepared.scalar))
				compiledUpdateSets.set(args.data as object, set);
			await context.db.update(runtime.table).set(set).where(predicate);
			current =
				(await reloadRecord(context, tableName, current)) ?? current;
		}
		await applyRelationWrites(
			context,
			runtime,
			current,
			prepared.relations,
			false,
		);
		return reloadRecord(context, tableName, current, args);
	}
	const set = compileUpdateMutations(
		runtime,
		context.dialect,
		'update',
		args.data as Record<string, unknown>,
		context as RuntimeContext<AnySchema, unknown>,
	);
	const predicate = getWritePredicate(
		context,
		runtime,
		tableName,
		args.where,
		args,
	);
	if (!predicate) return null;
	if (!hasUpdateValues(set))
		return findFirstRecord(context, tableName, {
			...args,
			data: undefined,
		} as QueryArgs<Schema, BetterTableKey<Schema>, Meta>);
	const pinned = pinsOneRow(runtime, args.where);

	if (context.dialect !== 'mysql') {
		const rows = await context.db
			.update(runtime.table)
			.set(set)
			.where(
				pinned
					? predicate
					: restrictToOneRow(context, runtime, predicate),
			)
			.returning?.();
		const updated = rows?.[0] ?? null;
		if (!updated) return null;
		if (!hasProjection(args)) return updated;
		return reloadRecord(context, tableName, updated, args);
	}

	// Tables without a primary key keep `ORDER BY ... LIMIT 1`, unlocked.
	const locked =
		!pinned &&
		runtime.primaryKey.length > 0 &&
		Boolean(context.transaction);
	// Spreads `args` so scope root overrides see the same operation args.
	const existing = await findFirstRecord(context, tableName, {
		...args,
		data: undefined,
		include: undefined,
		lock: locked ? 'update' : undefined,
		orderBy: pinned ? undefined : getSingleRowOrder(runtime),
		select: undefined,
	} as QueryArgs<Schema, BetterTableKey<Schema>, Meta>);
	if (!existing) return null;

	const builder = context.db
		.update(runtime.table)
		.set(set)
		.where(
			locked
				? getWritePredicate(
						context,
						runtime,
						tableName,
						getPrimaryKeyWhere(runtime, existing),
						args,
					)
				: predicate,
		);
	await (pinned || locked ? builder : limitMysqlBuilder(runtime, builder));
	return reloadRecord(context, tableName, existing, args);
};

/**
 * Deletes a single record matching the where-clause and returns the deleted row.
 * Uses `RETURNING` when available; otherwise reloads before deletion. When
 * `select` or `include` is specified, the record is reloaded with the
 * requested projection.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to delete from.
 * @param args      - Delete arguments including `where`.
 * @returns A promise resolving to the deleted record or `null` if not found.
 */
export const deleteRecord = async <Schema extends AnySchema, Meta>(
	baseContext: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: DeleteArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(baseContext, tableName as string);
	const context =
		baseContext.scopes === undefined
			? baseContext
			: writeContext(baseContext, runtime);
	if (hasProjection(args)) validateProjection(context, runtime, args);
	const predicate = getWritePredicate(
		context,
		runtime,
		tableName,
		args.where,
		args,
	);
	if (!predicate) return null;
	const pinned = pinsOneRow(runtime, args.where);

	if (context.dialect !== 'mysql') {
		const rows = await context.db
			.delete(runtime.table)
			.where(
				pinned
					? predicate
					: restrictToOneRow(context, runtime, predicate),
			)
			.returning?.();
		const deleted = rows?.[0] ?? null;
		if (!deleted) return null;
		if (!hasProjection(args)) return deleted;
		return reloadRecord(context, tableName, deleted, args);
	}

	if (!pinned && runtime.primaryKey.length && context.transaction) {
		const locked = await findFirstRecord(context, tableName, {
			...args,
			include: undefined,
			lock: 'update',
			orderBy: getSingleRowOrder(runtime),
			select: undefined,
		} as QueryArgs<Schema, BetterTableKey<Schema>, Meta>);
		if (!locked) return null;
		const primaryWhere = getPrimaryKeyWhere(runtime, locked);
		const existing = hasProjection(args)
			? await findFirstRecord(context, tableName, {
					...args,
					where: primaryWhere,
				} as QueryArgs<Schema, BetterTableKey<Schema>, Meta>)
			: locked;
		await context.db
			.delete(runtime.table)
			.where(
				getWritePredicate(
					context,
					runtime,
					tableName,
					primaryWhere,
					args,
				),
			);
		return existing;
	}

	const existing = await findFirstRecord(
		context,
		tableName,
		(pinned
			? args
			: { ...args, orderBy: getSingleRowOrder(runtime) }) as QueryArgs<
			Schema,
			BetterTableKey<Schema>,
			Meta
		>,
	);
	if (!existing) return null;

	const builder = context.db.delete(runtime.table).where(predicate);
	await (pinned ? builder : limitMysqlBuilder(runtime, builder));
	return existing;
};

/**
 * Updates all records matching the where-clause and returns the affected
 * rows when the driver supports RETURNING.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to update.
 * @param args      - UpdateMany arguments including `data` and optional `where`.
 * @returns A promise resolving to a `BatchResult` with the affected count.
 */
export const updateManyRecords = async <Schema extends AnySchema, Meta>(
	baseContext: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: UpdateManyArgs<Schema, BetterTableKey<Schema>, Meta>,
): Promise<BatchResult<Record<string, unknown>>> => {
	const runtime = getTableRuntime(baseContext, tableName as string);
	const context =
		baseContext.scopes === undefined
			? baseContext
			: writeContext(baseContext, runtime);
	const selection = getReturningSelection(
		runtime,
		args.select as Record<string, unknown> | undefined,
		'updateMany',
	);
	assertColumnData(
		runtime,
		args.data as Record<string, unknown>,
		'updateMany',
	);
	const set = compileUpdateMutations(
		runtime,
		context.dialect,
		'updateMany',
		args.data as Record<string, unknown>,
		context as RuntimeContext<AnySchema, unknown>,
	);
	const predicate = getWritePredicate(
		context,
		runtime,
		tableName,
		args.where,
		args,
	);
	if (!predicate || !hasUpdateValues(set)) return { count: 0 };

	const builder = context.db.update(runtime.table).set(set).where(predicate);
	if (typeof builder.returning === 'function') {
		const data = await builder.returning(selection);
		return { count: data.length, data: data.length ? data : undefined };
	}
	const affectedCount = await countRows(
		context,
		tableName,
		args.where,
		undefined,
		args,
	);
	if (affectedCount > 0) await builder;

	return { count: affectedCount };
};

export const updateEachRecords = async <Schema extends AnySchema, Meta>(
	baseContext: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: UpdateEachArgs<Schema, BetterTableKey<Schema>, Meta>,
): Promise<BatchResult<Record<string, unknown>>> => {
	const runtime = getTableRuntime(baseContext, tableName as string);
	const context =
		baseContext.scopes === undefined
			? baseContext
			: writeContext(baseContext, runtime);
	const selection = getReturningSelection(
		runtime,
		args.select as Record<string, unknown> | undefined,
		'updateEach',
	);
	const rows = getUpdateEachRows(runtime, args);
	if (!rows) return { count: 0 };

	const where = getUpdateEachWhere<Schema>(
		rows.byKey,
		rows.values,
		args.where,
	);
	const predicate = getWritePredicate(
		context,
		runtime,
		tableName,
		where,
		args,
	);
	if (!predicate) return { count: 0 };

	const set = buildUpdateEachSet(context, runtime, rows.byKey, args);
	if (context.driver.d1) {
		// One CASE statement binds a few parameters per row, so a large
		// update is split into chunks that fit D1's limit.
		const limit = context.driver.maxParams;
		const params = (
			context.db
				.update(runtime.table)
				.set(set)
				.where(predicate) as unknown as {
				toSQL(): { params: unknown[] };
			}
		).toSQL().params.length;
		if (params > limit) {
			if (args.data.length === 1)
				throw new BetterDrizzleError({
					code: BetterDrizzleErrorCode.InvalidArgs,
					details: { limit, parametersPerRow: params },
					message: `One row needs ${params} bind parameters, but Cloudflare D1 accepts ${limit} per statement.`,
					operation: 'updateEach',
					table: runtime.dbName,
				});
			warnOnce(
				'd1-split:updateEach',
				`updateEach on Cloudflare D1 is split into statements of at most ${limit} bind parameters, so it is not atomic.`,
			);
			// The average cost per row sizes the chunks; a chunk that still
			// does not fit is split again.
			const size = Math.max(
				1,
				Math.floor((args.data.length * limit) / params),
			);
			let count = 0;
			let data: Record<string, unknown>[] | undefined;
			for (let start = 0; start < args.data.length; start += size) {
				const chunk = await updateEachRecords(baseContext, tableName, {
					...args,
					data: args.data.slice(start, start + size),
				} as typeof args);
				count += chunk.count;
				if (chunk.data?.length) {
					if (!data) data = [];
					data.push(...chunk.data);
				}
			}
			return { count, data };
		}
	}
	const affectedCount = await countRows(
		context,
		tableName,
		where,
		undefined,
		args,
	);
	if (affectedCount === 0) return { count: 0 };
	const builder = context.db.update(runtime.table).set(set).where(predicate);

	if (selection && typeof builder.returning === 'function') {
		const data = await builder.returning(selection);
		return { count: affectedCount, data };
	}

	await builder;
	if (!args.select) return { count: affectedCount };

	const data = await findManyRecords(context, tableName, {
		select: args.select,
		where,
	});

	return {
		count: affectedCount,
		data: data.length ? (data as Record<string, unknown>[]) : undefined,
	};
};

/**
 * Deletes all records matching the where-clause and returns the deleted
 * rows when the driver supports RETURNING.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to delete from.
 * @param args      - DeleteMany arguments including optional `where`.
 * @returns A promise resolving to a `BatchResult` with the affected count.
 */
export const deleteManyRecords = async <Schema extends AnySchema, Meta>(
	baseContext: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args?: DeleteManyArgs<Schema, BetterTableKey<Schema>, Meta>,
): Promise<BatchResult<Record<string, unknown>>> => {
	const runtime = getTableRuntime(baseContext, tableName as string);
	const context =
		baseContext.scopes === undefined
			? baseContext
			: writeContext(baseContext, runtime);
	const selection = getReturningSelection(
		runtime,
		args?.select as Record<string, unknown> | undefined,
		'deleteMany',
	);
	const predicate = getWritePredicate(
		context,
		runtime,
		tableName,
		args?.where,
		args,
	);
	if (!predicate) return { count: 0 };

	const builder = context.db.delete(runtime.table).where(predicate);
	if (typeof builder.returning === 'function') {
		const data = await builder.returning(selection);
		return { count: data.length, data: data.length ? data : undefined };
	}
	const affectedCount = await countRows(
		context,
		tableName,
		args?.where,
		undefined,
		args,
	);
	if (affectedCount > 0) await builder;

	return { count: affectedCount };
};

// A where that compiles to no condition would match an arbitrary row.
const assertUpsertWhere = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	tableName: BetterTableKey<Schema>,
	where: unknown,
) => {
	if (!getPredicate(context, runtime, tableName, where))
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			message: 'Upsert requires a where with at least one condition.',
			operation: 'upsert',
			table: runtime.dbName,
		});
};

/**
 * Upserts a record: inserts it if it does not exist, or updates it if
 * it does. When the database supports `ON CONFLICT DO UPDATE` and the
 * where-clause holds only the primary key or a unique key, a native
 * conflict-update is used.
 * Otherwise falls back to a read-then-write flow. An empty where throws
 * `INVALID_ARGS`, since it would match an arbitrary row.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to upsert into.
 * @param args      - Upsert arguments including `create`, `update`, and `where`.
 * @returns A promise resolving to the upserted record or `null`.
 */
export const upsertRecord = async <Schema extends AnySchema, Meta>(
	baseContext: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: UpsertArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	let context = baseContext;
	const runtime = getTableRuntime(context, tableName as string);
	if (hasProjection(args)) validateProjection(context, runtime, args);
	let createData = args.create as Record<string, unknown>;
	if (context.scopes !== undefined) {
		context = writeContext(upsertContext(context, runtime), runtime);
		createData = stampInsert(context, runtime, createData);
		assertImmutable(
			context,
			runtime,
			args.update as Record<string, unknown>,
		);
	}
	const relationalCreate = hasRelationData(runtime, createData, 'upsert');
	if (hasRelationData(runtime, args.update, 'upsert') || relationalCreate) {
		assertUpsertWhere(context, runtime, tableName, args.where);
		const matches = await findManyRecords(context, tableName, {
			take: 2,
			where: args.where,
		});
		if (matches.length > 1)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.OperationError,
				details: { matches: matches.length },
				message:
					'Relational upsert requires where to identify at most one record.',
				operation: 'upsert',
				table: runtime.dbName,
			});
		if (matches.length)
			return updateRecord(context, tableName, {
				data: args.update,
				include: args.include,
				meta: args.meta,
				select: args.select,
				where: getPrimaryKeyWhere(
					runtime,
					matches[0] ?? {},
				) as WhereArg<Schema, BetterTableKey<Schema>>,
			});
		return createRecord(context, tableName, {
			data: createData,
			include: args.include,
			meta: args.meta,
			select: args.select,
		} as CreateArgs<Schema, BetterTableKey<Schema>, Meta>);
	}
	const updateData = args.update as Record<string, unknown>;
	const insertBuilder = context.db.insert(runtime.table).values(createData);
	const duplicateKeyUpdate = (
		insertBuilder as { onDuplicateKeyUpdate?: unknown }
	).onDuplicateKeyUpdate;

	const conflictFields =
		typeof insertBuilder.onConflictDoUpdate === 'function' ||
		typeof duplicateKeyUpdate === 'function'
			? getConflictFields(runtime, args.where, createData)
			: undefined;
	// A conflict with a row outside the scope updates nothing. MySQL has no
	// conflict WHERE, so scoped upserts take the read-then-write path.
	const setWhere = conflictFields
		? scopeConflictWhere(context, runtime)
		: undefined;

	if (
		conflictFields &&
		hasUpdateValues(updateData) &&
		(context.dialect !== 'mysql' ||
			(!setWhere && isOnlyMysqlKey(runtime, conflictFields, createData)))
	) {
		const target = conflictFields
			.map((field) => runtime.columns[field])
			.filter(Boolean);
		const conflictTarget = target.length === 1 ? target[0] : target;
		if (!conflictTarget)
			return createRecord(context, tableName, {
				data: createData,
				include: args.include,
				meta: args.meta,
				select: args.select,
			} as CreateArgs<Schema, BetterTableKey<Schema>, Meta>);

		const set = compileUpdateMutations(
			runtime,
			context.dialect,
			'upsert',
			updateData,
		);
		if (getCompiledUpdateSet(updateData)) compiledUpdateSets.set(args, set);
		const builder =
			typeof insertBuilder.onConflictDoUpdate === 'function'
				? insertBuilder.onConflictDoUpdate({
						set,
						setWhere,
						target: conflictTarget,
					})
				: (
						duplicateKeyUpdate as (config: {
							set: Record<string, unknown>;
						}) => typeof insertBuilder
					).call(insertBuilder, { set });

		if (typeof builder.returning === 'function') {
			const rows = await builder.returning();
			const record = rows[0] ?? null;
			if (!record) {
				if (setWhere) throw conflictMismatch(runtime);
				return null;
			}
			if (!hasProjection(args)) return record;
			return reloadRecord(context, tableName, record, args);
		}

		await builder;
		return reloadRecord(
			context,
			tableName,
			conflictFields === runtime.primaryKeyFields
				? createData
				: (args.where as Record<string, unknown>),
			args,
		);
	}

	assertUpsertWhere(context, runtime, tableName, args.where);
	const existing = await findFirstRecord(context, tableName, {
		where: args.where,
	});

	if (existing)
		return updateRecord(context, tableName, {
			data: args.update,
			include: args.include,
			meta: args.meta,
			select: args.select,
			where: (runtime.primaryKeyFields.length
				? {
						...getPrimaryKeyWhere(runtime, existing),
						AND: [args.where],
					}
				: args.where) as WhereArg<Schema, BetterTableKey<Schema>>,
		});

	return createRecord(context, tableName, {
		data: createData,
		include: args.include,
		meta: args.meta,
		select: args.select,
	} as CreateArgs<Schema, BetterTableKey<Schema>, Meta>);
};

/**
 * Executes an offset paginated query, returning the data slice alongside
 * page metadata (`page`, `perPage`, `total`, `pageCount`, `hasNext`,
 * `hasPrevious`).
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type.
 * @param context   - The runtime context.
 * @param tableName - The table to paginate.
 * @param args      - Pagination arguments (`limit`, `take`, `skip`, `where`, `orderBy`).
 * @returns A promise resolving to `{ data, pagination }`.
 */
export const paginateRecords = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: PaginationArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const { take, query } = buildOffsetPaginationQuery(args);
	const [data, total] = await Promise.all([
		findManyRecords(context, tableName, query, 'paginate'),
		countRows(context, tableName, args.where, undefined, args),
	]);
	const skip = query.skip as number;
	const page = Math.floor(skip / take) + 1;
	const pageCount = total === 0 ? 0 : Math.ceil(total / take);

	return {
		data,
		pagination: {
			type: 'offset' as const,
			page,
			perPage: take,
			total,
			pageCount,
			hasNext: skip + data.length < total,
			hasPrevious: skip > 0,
		},
	};
};

export const getCursorFields = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: CursorArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(context, tableName as string);
	const entries = args.orderBy
		? Array.isArray(args.orderBy)
			? args.orderBy
			: [args.orderBy]
		: undefined;
	const fields: string[] = [];

	if (entries)
		for (const entry of entries)
			for (const key in entry as Record<string, unknown>) {
				if ((entry as Record<string, unknown>)[key] === undefined)
					continue;
				if (runtime.columns[key]) fields.push(key);
				else if (runtime.relations[key])
					throw relationCursorError(runtime, key);
			}
	if (fields.length) return fields;

	const cursorToken = (
		args.after && typeof args.after === 'object'
			? args.after
			: args.before && typeof args.before === 'object'
				? args.before
				: undefined
	) as Record<string, unknown> | undefined;
	if (cursorToken)
		for (const key in cursorToken)
			if (runtime.columns[key]) fields.push(key);
	if (fields.length) return fields;

	const primaryKey = runtime.primaryKeyFields[0];
	return primaryKey ? [primaryKey] : [];
};

const getCursorToken = (
	row: Record<string, unknown> | undefined,
	fields: readonly string[],
	tableName: string,
	operation: 'cursor',
) => {
	if (!row || !fields.length) return null;
	const token: Record<string, unknown> = {};
	for (const field of fields) {
		if (!(field in row))
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.InvalidArgs,
				details: { cursorField: field },
				message: `Cursor field "${field}" must be selected when using cursor pagination on table "${tableName}"`,
				operation,
				table: tableName,
			});
		token[field] = row[field];
	}
	return token;
};

const CURSOR_OPPOSITE_FLAG = '__betterDrizzleCursorOpposite';

export const buildFastCursorQuery = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: CursorArgs<Schema, BetterTableKey<Schema>, Meta>,
	queryArgs: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(context, tableName as string);
	const field = runtime.primaryKeyFields[0];
	const cursor = (args.after ?? args.before) as
		| Record<string, unknown>
		| undefined;
	const prepared = cursor instanceof Placeholder;
	if (
		runtime.primaryKeyFields.length !== 1 ||
		!field ||
		!cursor ||
		typeof cursor !== 'object' ||
		Array.isArray(cursor) ||
		(!prepared &&
			(Object.keys(cursor).length !== 1 || !(field in cursor))) ||
		args.skip !== undefined ||
		args.lock ||
		args.include ||
		runtime.columns[CURSOR_OPPOSITE_FLAG] ||
		hasRelationSelection(
			runtime,
			args.select as Record<string, unknown> | undefined,
		)
	)
		return;

	const entries = Array.isArray(args.orderBy)
		? args.orderBy
		: args.orderBy
			? [args.orderBy]
			: undefined;
	if (
		entries &&
		(entries.length !== 1 || Object.keys(entries[0]).length !== 1)
	)
		return;
	if (entries && !(field in entries[0])) return;
	const orderValue = entries
		? (entries[0] as Record<string, unknown>)[field]
		: undefined;
	if (
		orderValue !== undefined &&
		orderValue !== 'asc' &&
		orderValue !== 'desc' &&
		(!isSimpleRecord(orderValue) ||
			(orderValue.direction !== 'asc' && orderValue.direction !== 'desc'))
	)
		return;
	if (orderNulls(orderValue) && !runtime.columns[field]?.notNull) return;
	const direction = orderDirection(orderValue);

	const where = args.where
		? compileFastWhere(runtime, args.where)
		: undefined;
	if (args.where && !where) return;

	const column = runtime.columns[field];
	const value = prepared
		? cursorParam(runtime, cursor as unknown as Placeholder, field)
		: cursor[field];
	if (runtime.cursorPrecision?.[field] && isUnsafeCursorInteger(value))
		throw lossyCursorError(runtime, field);
	const opposite =
		(args.after && direction === 'asc') ||
		(args.before && direction === 'desc')
			? lte(column, value)
			: gte(column, value);
	const scope = scopePredicate(
		context,
		runtime,
		undefined,
		args as Record<string, unknown>,
	);
	const flag =
		sql`exists (select 1 from ${runtime.table} where ${and(where, scope, opposite)})`.mapWith(
			Boolean,
		);
	if (!args.where && !args.select) {
		const predicate =
			(args.after && direction === 'asc') ||
			(args.before && direction === 'desc')
				? gt(column, value)
				: lt(column, value);
		return context.db
			.select({ ...runtime.columns, [CURSOR_OPPOSITE_FLAG]: flag })
			.from(runtime.table)
			.where(scope ? and(predicate, scope) : predicate)
			.orderBy(
				(args.after && direction === 'asc') ||
					(args.before && direction === 'desc')
					? asc(column)
					: desc(column),
			)
			.limit(queryArgs.take ?? 10);
	}
	const state = buildReadState(context, tableName, queryArgs);
	let query = context.db
		.select({
			...(state.select ?? runtime.columns),
			[CURSOR_OPPOSITE_FLAG]: flag,
		})
		.from(runtime.table);
	if (state.where) query = query.where(state.where);
	if (state.orderBy?.length) query = query.orderBy(...state.orderBy);
	if (state.limit !== undefined) query = query.limit(state.limit);

	return query;
};

const hasCursorPage = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: CursorArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const result = buildCursorPaginationQuery(args, 1);
	if ('error' in result)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			message:
				result.error === 'AMBIGUOUS_CURSOR'
					? 'cursor() accepts either before or after, but not both.'
					: result.error === 'INVALID_BEFORE_CURSOR'
						? 'cursor() before must be a cursor object.'
						: 'cursor() after must be a cursor object.',
			operation: 'cursor',
			table: getTableRuntime(context, tableName as string).dbName,
		});

	const rows = await findManyRecords(
		context,
		tableName,
		projectCursorProbe(
			context,
			tableName,
			result.query as QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
		),
		'cursor',
	);
	return rows.length > 0;
};

export const projectCursorProbe = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	query: QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(context, tableName as string);
	const field =
		runtime.primaryKeyFields[0] ?? Object.keys(runtime.columns)[0];
	if (!field) return query;
	return {
		...query,
		include: undefined,
		select: { [field]: true },
	} as QueryArgs<Schema, BetterTableKey<Schema>, Meta>;
};

export const getCursorExplainProbes = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: CursorArgs<Schema, BetterTableKey<Schema>, Meta>,
	built: {
		direction: 'before' | 'forward';
	},
	fast: boolean,
) => {
	const probes: Array<{
		condition?: string;
		key: string;
		query?: Promise<Record<string, unknown>[]>;
		reason?: string;
	}> = [];

	if (built.direction !== 'before' && args.after) {
		if (!fast) {
			probes.push({
				key: 'probe:hasPrevious',
				reason: 'The probe cursor comes from the first returned row.',
			});
			return probes;
		}
		const query = buildCursorPaginationQuery(
			{
				...args,
				after: undefined,
				before: undefined,
				limit: 1,
			},
			1,
		).query as QueryArgs<Schema, BetterTableKey<Schema>, Meta>;
		probes.push({
			condition: 'when the data page is empty',
			key: 'probe:hasPrevious',
			query: buildFindManyQuery(
				context,
				tableName,
				projectCursorProbe(context, tableName, query),
				'cursor',
			) as Promise<Record<string, unknown>[]>,
		});
	}

	if (built.direction === 'before' && args.before) {
		if (!fast) {
			probes.push({
				key: 'probe:hasNext',
				reason: 'The probe cursor comes from the last returned row.',
			});
			return probes;
		}
		const query = buildCursorPaginationQuery(
			{
				...args,
				before: undefined,
				after: undefined,
				limit: 1,
			},
			1,
		).query as QueryArgs<Schema, BetterTableKey<Schema>, Meta>;
		probes.push({
			condition: 'when the data page is empty',
			key: 'probe:hasNext',
			query: buildFindManyQuery(
				context,
				tableName,
				projectCursorProbe(context, tableName, query),
				'cursor',
			) as Promise<Record<string, unknown>[]>,
		});
	}

	return probes;
};

/**
 * Complete the effective cursor order with primary-key tiebreakers. Keep
 * inferred token order for callers that omit `orderBy` on subsequent pages.
 */
export const withDefaultCursorOrder = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: CursorArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const runtime = getTableRuntime(context, tableName as string);
	if (runtime.lossyPrimaryKey)
		throw lossyCursorError(runtime, runtime.lossyPrimaryKey);
	const fields: string[] = [];
	let entries: Record<string, unknown>[] = args.orderBy
		? Array.isArray(args.orderBy)
			? (args.orderBy as Record<string, unknown>[])
			: [args.orderBy as Record<string, unknown>]
		: [];
	for (const entry of entries)
		for (const key in entry as Record<string, unknown>)
			if (
				entry[key] !== undefined &&
				(runtime.columns[key] || runtime.relations[key])
			)
				fields.push(key);
	const explicitOrder = fields.length > 0;
	if (!fields.length) {
		const token = args.after ?? args.before;
		entries = [];
		if (
			token &&
			typeof token === 'object' &&
			!(token instanceof Placeholder)
		)
			for (const key in token)
				if (runtime.columns[key]) {
					fields.push(key);
					entries.push({ [key]: 'asc' });
				}
	}
	let orderBy = entries;
	for (const field of runtime.primaryKeyFields) {
		if (fields.includes(field)) continue;
		if (orderBy === entries) orderBy = entries.slice();
		orderBy.push({ [field]: 'asc', [CURSOR_TIEBREAKER]: true });
	}
	if (orderBy === entries && explicitOrder) return args;
	if (!orderBy.length) return args;
	return {
		...args,
		orderBy,
	} as CursorArgs<Schema, BetterTableKey<Schema>, Meta>;
};

/** Builds the data query of a cursor page; `take` is the page size plus one. */
export const buildCursorPage = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	cursorArgs: CursorArgs<Schema, BetterTableKey<Schema>, Meta>,
	take: unknown,
) => {
	const args = withDefaultCursorOrder(context, tableName, cursorArgs);
	const built = buildCursorPaginationQuery(args, take as number);

	if ('error' in built)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			message:
				built.error === 'AMBIGUOUS_CURSOR'
					? 'cursor() accepts either before or after, but not both.'
					: built.error === 'INVALID_BEFORE_CURSOR'
						? 'cursor() before must be a cursor object.'
						: 'cursor() after must be a cursor object.',
			operation: 'cursor',
			table: getTableRuntime(context, tableName as string).dbName,
		});

	const queryArgs = built.query as QueryArgs<
		Schema,
		BetterTableKey<Schema>,
		Meta
	>;
	const fields = getCursorFields(context, tableName, args);
	const selection = queryArgs.select as Record<string, unknown> | undefined;
	const hiddenFields: string[] = [];
	if (selection) {
		for (const field of fields)
			if (selection[field] !== true) hiddenFields.push(field);
		if (hiddenFields.length) {
			const select = { ...selection };
			for (const field of hiddenFields) select[field] = true;
			queryArgs.select = select as typeof queryArgs.select;
		}
	}

	return {
		args,
		direction: built.direction,
		// Derived before any SQL runs, so a relation sort fails on first pages too.
		fields,
		fastQuery: buildFastCursorQuery(context, tableName, args, queryArgs),
		hiddenFields,
		queryArgs,
	};
};

type CursorPageProbe = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: CursorArgs<Schema, BetterTableKey<Schema>, Meta>,
	values?: Record<string, unknown>,
) => Promise<boolean>;

/** Turns the fetched rows of a cursor page into `{ data, pagination }`. */
export const finishCursorPage = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	args: CursorArgs<Schema, BetterTableKey<Schema>, Meta>,
	direction: 'before' | 'forward',
	rows: Record<string, unknown>[],
	limit: number,
	fast: boolean,
	hasPage: CursorPageProbe = hasCursorPage,
	values?: Record<string, unknown>,
	cursorFields = getCursorFields(context, tableName, args),
	hiddenFields: readonly string[] = [],
) => {
	const runtime = getTableRuntime(context, tableName as string);
	const hasOpposite =
		fast && rows.length
			? Boolean(rows[0][CURSOR_OPPOSITE_FLAG])
			: undefined;
	if (fast) for (const row of rows) delete row[CURSOR_OPPOSITE_FLAG];
	const hasOverflow = rows.length > limit;
	const slice = hasOverflow ? rows.slice(0, limit) : rows;
	const data = direction === 'before' ? [...slice].reverse() : slice;
	const firstRow = data[0] as Record<string, unknown> | undefined;
	const lastRow = data[data.length - 1] as
		| Record<string, unknown>
		| undefined;
	const previousToken = (getCursorToken(
		firstRow,
		cursorFields,
		runtime.dbName,
		'cursor',
	) ?? undefined) as CursorArgs<
		Schema,
		BetterTableKey<Schema>,
		Meta
	>['before'];
	const nextToken = (getCursorToken(
		lastRow,
		cursorFields,
		runtime.dbName,
		'cursor',
	) ?? undefined) as CursorArgs<
		Schema,
		BetterTableKey<Schema>,
		Meta
	>['after'];
	const hasPrevious =
		direction === 'before'
			? hasOverflow
			: args.after
				? (hasOpposite ??
					(await hasPage(
						context,
						tableName,
						{
							...args,
							after: undefined,
							before: previousToken,
							limit: 1,
						},
						values,
					)))
				: false;
	const hasNext =
		direction === 'before'
			? args.before
				? (hasOpposite ??
					(await hasPage(
						context,
						tableName,
						{
							...args,
							before: undefined,
							after: nextToken,
							limit: 1,
						},
						values,
					)))
				: false
			: hasOverflow;
	if (hiddenFields.length)
		for (const row of data)
			for (const field of hiddenFields) delete row[field];

	return {
		data,
		pagination: {
			type: 'cursor' as const,
			hasNext,
			hasPrevious,
			nextCursor: hasNext ? (nextToken ?? null) : null,
			previousCursor: hasPrevious ? (previousToken ?? null) : null,
		},
	};
};

export const cursorRecords = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	cursorArgs: CursorArgs<Schema, BetterTableKey<Schema>, Meta>,
) => {
	const limit =
		Math.abs((cursorArgs.limit ?? cursorArgs.take ?? 10) as number) || 10;
	const page = buildCursorPage(context, tableName, cursorArgs, limit + 1);
	const rows = (await (page.fastQuery ??
		findManyRecords(
			context,
			tableName,
			page.queryArgs,
			'cursor',
		))) as Record<string, unknown>[];

	return finishCursorPage(
		context,
		tableName,
		page.args,
		page.direction,
		rows,
		limit,
		Boolean(page.fastQuery),
		undefined,
		undefined,
		page.fields,
		page.hiddenFields,
	);
};
