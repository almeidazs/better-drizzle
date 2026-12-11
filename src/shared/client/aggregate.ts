import type { AnyColumn, SQL, SQLWrapper } from 'drizzle-orm';
import {
	and,
	eq,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	lte,
	not,
	notInArray,
	or,
	Placeholder,
	sql,
} from 'drizzle-orm';

import type {
	AnySchema,
	BetterTableKey,
	CompilableWhere,
	RuntimeContext,
	SelectQueryLike,
	TableRuntime,
	WhereCompilerContext,
} from '../../types';
import { BetterDrizzleError, BetterDrizzleErrorCode } from '../errors';
import {
	compileCursorWhere,
	compileListParam,
	compileOrderBy,
	compileWhereInput,
	pushOrder,
} from '../query';
import { isOrderedColumn, numericKind } from '../query/aggregate-columns';
import { getTableRuntime } from './context';
import { scopePredicate } from './scopes';

/** Reads built from aggregate expressions instead of rows. */
export type AggregateKind = 'aggregate' | 'count' | 'groupBy';

type Operator = 'avg' | 'count' | 'max' | 'min' | 'sum';
type Fields = Record<string, unknown>;
type Args = Record<string, unknown>;

/** The compiled query plus the step that shapes its rows into the result. */
export type AggregatePlan = {
	finish: (rows: Record<string, unknown>[]) => unknown;
	query: SelectQueryLike;
};

type GroupedQuery = SelectQueryLike & {
	groupBy(...columns: AnyColumn[]): GroupedQuery;
	having(condition: SQL): GroupedQuery;
};

const isOperator = (key: string): key is Operator =>
	key === 'count' ||
	key === 'sum' ||
	key === 'avg' ||
	key === 'min' ||
	key === 'max';

const isLiteralObject = (value: unknown): value is Args => {
	if (typeof value !== 'object' || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
};

const isSortValue = (value: unknown) =>
	value === 'asc' ||
	value === 'desc' ||
	(isLiteralObject(value) &&
		(value.direction === 'asc' || value.direction === 'desc'));

const VALUE_OPERATORS = ['sum', 'avg', 'min', 'max'] as const;
const OPERATORS = ['count', ...VALUE_OPERATORS] as const;

const toNumber = (value: unknown) =>
	typeof value === 'number' ? value : Number(value);
const toBigInt = (value: unknown) =>
	typeof value === 'bigint' ? value : BigInt(value as string);
const toText = (value: unknown) =>
	typeof value === 'string' ? value : String(value);

const COUNT_ALL = sql`count(*)`.mapWith(toNumber);
const countField = (source: AnyColumn | SQLWrapper, distinct = false) =>
	(distinct ? sql`count(distinct ${source})` : sql`count(${source})`).mapWith(
		toNumber,
	);

const invalidArgs = (
	runtime: TableRuntime,
	operation: string,
	message: string,
	details?: Record<string, unknown>,
) =>
	new BetterDrizzleError({
		code: BetterDrizzleErrorCode.InvalidArgs,
		details,
		message,
		operation,
		table: runtime.dbName,
	});

const columnOf = (runtime: TableRuntime, operation: string, key: string) => {
	const column = Object.hasOwn(runtime.columns, key)
		? runtime.columns[key]
		: undefined;
	if (!column)
		throw invalidArgs(
			runtime,
			operation,
			`Unknown field "${key}" in ${operation} for table "${runtime.dbName}".`,
			{ field: key },
		);
	return column;
};

/**
 * Builds the SQL for one operator over `source` (a table column or a
 * subquery field), decoded like the column it reads.
 */
const expression = (
	dialect: string | undefined,
	runtime: TableRuntime,
	operation: string,
	key: string,
	operator: Operator,
	source: AnyColumn | SQLWrapper,
	column: AnyColumn,
): SQL => {
	if (operator === 'count') return countField(source);
	const extrema = operator === 'min' || operator === 'max';
	const kind = extrema ? undefined : numericKind(column);
	if (extrema ? !isOrderedColumn(column) : kind === undefined)
		throw invalidArgs(
			runtime,
			operation,
			`${operator}() is not supported on field "${key}" (${column.dataType}) in ${operation} for table "${runtime.dbName}".`,
			{ field: key, operator },
		);
	if (extrema) {
		if (dialect === 'pg' && column.dataType === 'string uuid') {
			// Canonical UUID text in C collation preserves native UUID order.
			const text = sql`(${source})::text collate "C"`;
			return (
				operator === 'min'
					? sql`min(${text})::uuid`
					: sql`max(${text})::uuid`
			).mapWith(column);
		}
		return (
			operator === 'min' ? sql`min(${source})` : sql`max(${source})`
		).mapWith(column);
	}
	if (operator === 'sum')
		return sql`sum(${source})`.mapWith(
			kind === 'bigint'
				? toBigInt
				: kind === 'string'
					? toText
					: toNumber,
		);
	return sql`avg(${source})`.mapWith(kind === 'number' ? toNumber : toText);
};

const selectCounts = (
	runtime: TableRuntime,
	operation: string,
	selection: Args,
	source: (key: string, column: AnyColumn) => AnyColumn | SQLWrapper,
) => {
	const fields: Fields = Object.create(null);
	for (const key in selection) {
		const value = selection[key];
		if (value === undefined || value === false) continue;
		if (key === 'all') {
			if (value !== true)
				throw invalidArgs(
					runtime,
					operation,
					'count.all must be true.',
					{ field: key },
				);
			fields.all = COUNT_ALL;
		} else {
			const column = columnOf(runtime, operation, key);
			if (value !== true && value !== 'distinct')
				throw invalidArgs(
					runtime,
					operation,
					`count.${key} must be true or 'distinct'.`,
					{ field: key },
				);
			fields[key] = countField(source(key, column), value === 'distinct');
		}
	}
	return fields;
};

/** Compiles the operators over table columns or the projected subset. */
const selectOperators = (
	dialect: string | undefined,
	runtime: TableRuntime,
	operation: 'aggregate' | 'groupBy',
	args: Args,
	fields: Fields,
	source: (key: string, column: AnyColumn) => AnyColumn | SQLWrapper,
) => {
	const countArg = args.count;
	if (countArg === true) fields.count = COUNT_ALL;
	else if (isLiteralObject(countArg)) {
		const counts = selectCounts(runtime, operation, countArg, source);
		for (const _ in counts) {
			fields.count = counts;
			break;
		}
	} else if (countArg !== undefined && countArg !== false)
		throw invalidArgs(
			runtime,
			operation,
			"count must be true or an object of fields set to true or 'distinct'.",
		);

	for (const operator of VALUE_OPERATORS) {
		const selection = args[operator];
		if (selection === undefined || selection === false) continue;
		if (!isLiteralObject(selection))
			throw invalidArgs(
				runtime,
				operation,
				`${operator} must be an object of fields set to true.`,
			);
		const values: Fields = Object.create(null);
		let selected = false;
		for (const key in selection) {
			const value = selection[key];
			if (value === undefined || value === false) continue;
			if (value !== true)
				throw invalidArgs(
					runtime,
					operation,
					`${operator}.${key} must be true.`,
					{ field: key },
				);
			const column = columnOf(runtime, operation, key);
			values[key] = expression(
				dialect,
				runtime,
				operation,
				key,
				operator,
				source(key, column),
				column,
			);
			selected = true;
		}
		if (selected) fields[operator] = values;
	}
};

const tableSource = (_key: string, column: AnyColumn) => column;

/** A SELECT needs one column: without operators, select a constant. */
const EMPTY_SELECTION = '__better_empty';
const EMPTY_FIELD = sql`1`;
const ensureSelection = (fields: Fields) => {
	for (const _ in fields) return false;
	fields[EMPTY_SELECTION] = EMPTY_FIELD;
	return true;
};
const emptyResult = () => ({});
const firstRow = (rows: Record<string, unknown>[]) => rows[0] ?? {};
const allRows = (rows: Record<string, unknown>[]) => rows;

const whereContext = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	tableName: BetterTableKey<Schema>,
) =>
	({
		...context,
		runtime,
		tableName: tableName as string,
	}) as WhereCompilerContext<Schema, Meta>;

/** `where`, the optional cursor, and the plugin scopes of the root table. */
const rootPredicate = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	tableName: BetterTableKey<Schema>,
	args: Args,
	withCursor: boolean,
) => {
	const where = args.where;
	const cursor = withCursor ? args.cursor : undefined;
	const compiler =
		where !== undefined || cursor !== undefined
			? whereContext(context, runtime, tableName)
			: undefined;
	const predicate = compiler
		? compileWhereInput(compiler, where as CompilableWhere | undefined)
		: undefined;
	const cursorPredicate =
		compiler && cursor !== undefined
			? compileCursorWhere(
					compiler,
					cursor as never,
					args.orderBy as never,
					args.take,
				)
			: undefined;
	const scope =
		context.scopes === undefined
			? undefined
			: scopePredicate(
					context,
					runtime,
					undefined,
					args,
					context.writeScope === runtime,
				);
	return cursorPredicate || (predicate && scope)
		? and(predicate, cursorPredicate, scope)
		: (predicate ?? scope);
};

const SUBSET_ALIAS = '__better_aggregate';
const SUBSET_CONSTANT = EMPTY_FIELD.as(EMPTY_SELECTION);
// Prefix projection keys so user columns cannot shadow Subquery properties.
const subsetKey = (key: string) => `$${key}`;

// SQLite and MySQL require LIMIT before OFFSET. These limits read the
// remainder of the result set, including when OFFSET is a placeholder.
const SQLITE_UNLIMITED = sql`-1`;
const MYSQL_UNLIMITED = sql`18446744073709551615`;
const offsetLimit = (dialect: string | undefined) =>
	dialect === 'sqlite'
		? SQLITE_UNLIMITED
		: dialect === 'mysql'
			? MYSQL_UNLIMITED
			: undefined;

/** Column keys the selected operators read, for the subset subquery. */
const subsetFields = (runtime: TableRuntime, args: Args) => {
	const fields: Fields = Object.create(null);
	let hasFields = false;
	for (const operator of OPERATORS) {
		const selection = args[operator];
		if (!isLiteralObject(selection)) continue;
		for (const key in selection)
			if (key !== 'all' || operator !== 'count')
				if (selection[key] !== undefined && selection[key] !== false) {
					fields[subsetKey(key)] ??= columnOf(
						runtime,
						'aggregate',
						key,
					);
					hasFields = true;
				}
	}
	if (!hasFields) fields[EMPTY_SELECTION] = SUBSET_CONSTANT;
	return fields;
};

/**
 * `aggregate()`: one row of operators over the matching rows.
 * Pagination uses a subquery to apply the limit or offset first.
 */
const buildAggregate = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	runtime: TableRuntime,
	args: Args,
): AggregatePlan => {
	const fields: Fields = {};
	const { take, skip, cursor } = args;
	if (take !== undefined)
		assertPagination(runtime, 'aggregate', 'take', take, true);
	if (skip !== undefined)
		assertPagination(runtime, 'aggregate', 'skip', skip);
	const subset = take !== undefined || skip !== undefined;
	const predicate = rootPredicate(context, runtime, tableName, args, true);
	const orderBy =
		args.orderBy !== undefined || (subset && cursor !== undefined)
			? compileOrderBy(
					whereContext(context, runtime, tableName),
					args.orderBy as never,
					cursor as never,
					take,
				)
			: undefined;

	if (!subset) {
		selectOperators(
			context.dialect,
			runtime,
			'aggregate',
			args,
			fields,
			tableSource,
		);
		const empty = ensureSelection(fields);
		let query = context.db
			.select(fields)
			.from(runtime.table)
			.where(predicate);
		if (empty) query = query.limit(1);
		return {
			finish: empty ? emptyResult : firstRow,
			query,
		};
	}

	let subsetQuery = context.db
		.select(subsetFields(runtime, args))
		.from(runtime.table)
		.where(predicate);
	if (orderBy?.length) subsetQuery = subsetQuery.orderBy(...orderBy);
	const limit =
		typeof take === 'number'
			? Math.abs(take)
			: (take ?? offsetLimit(context.dialect));
	if (limit !== undefined) subsetQuery = subsetQuery.limit(limit as number);
	if (skip !== undefined) subsetQuery = subsetQuery.offset(skip as number);
	const rows = (
		subsetQuery as unknown as {
			as(alias: string): Record<string, SQLWrapper>;
		}
	).as(SUBSET_ALIAS);
	selectOperators(
		context.dialect,
		runtime,
		'aggregate',
		args,
		fields,
		(key) => rows[subsetKey(key)] as SQLWrapper,
	);
	const empty = ensureSelection(fields);
	let query = (
		context.db.select(fields) as unknown as {
			from(source: unknown): SelectQueryLike;
		}
	).from(rows);
	if (empty) query = query.limit(1);
	return {
		finish: empty ? emptyResult : firstRow,
		query,
	};
};

/** `count({ select })`: COUNT(*) and per-field counts as one object. */
const buildCountSelect = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	runtime: TableRuntime,
	args: Args,
): AggregatePlan => {
	if (!isLiteralObject(args.select))
		throw invalidArgs(
			runtime,
			'count',
			"count select must be an object of fields set to true or 'distinct'.",
		);
	const fields = selectCounts(runtime, 'count', args.select, tableSource);
	const empty = ensureSelection(fields);
	let query = context.db
		.select(fields)
		.from(runtime.table)
		.where(rootPredicate(context, runtime, tableName, args, true));
	if (empty) query = query.limit(1);
	return {
		finish: empty ? emptyResult : firstRow,
		query,
	};
};

type FilterOperand = {
	decimalType?: SQL | 'wide';
	encoder?: AnyColumn;
	expression: SQL;
	numeric?: boolean;
};

const DECIMAL_INPUT = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

/** MySQL can compare 65 integer digits and 30 fractional digits separately. */
const mysqlDecimalParts = (value: unknown) => {
	if (
		typeof value !== 'string' &&
		typeof value !== 'number' &&
		typeof value !== 'bigint'
	)
		return;
	const match = DECIMAL_INPUT.exec(String(value).trim());
	if (!match) return;
	const [, sign, whole = '', fraction = '', exponent = '0'] = match;
	const mantissa = whole + fraction;
	if (!mantissa.length) return;
	const digits = mantissa.replace(/^0+/, '');
	if (!digits) return ['0', '0'] as const;
	const point =
		whole.length + Number(exponent) - (mantissa.length - digits.length);
	if (point > 65 || point < -29) return;
	const decimal = (
		point <= 0 ? '0'.repeat(-point) + digits : digits.slice(point)
	).replace(/0+$/, '');
	if (decimal.length > 30) return;
	const integer =
		point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0');
	return [`${sign}${integer}`, `${sign}0.${decimal || '0'}`] as const;
};

const checkedDecimalParts = (
	runtime: TableRuntime,
	field: string,
	value: unknown,
) => {
	const decimal = mysqlDecimalParts(value);
	if (decimal) return decimal;
	throw invalidArgs(
		runtime,
		'groupBy',
		`Invalid decimal bound for "${field}". MySQL comparisons support up to 65 integer and 30 fractional digits.`,
		{ field },
	);
};

const wideDecimalValue = (
	runtime: TableRuntime,
	field: string,
	value: unknown,
) => {
	if (value instanceof Placeholder)
		return sql`(cast(${sql.param(value, { mapToDriverValue: (input) => checkedDecimalParts(runtime, field, input)[0] })} as decimal(65,0)), cast(${sql.param(value, { mapToDriverValue: (input) => checkedDecimalParts(runtime, field, input)[1] })} as decimal(30,30)))`;
	const [integer, fraction] =
		value === null
			? [null, null]
			: checkedDecimalParts(runtime, field, value);
	return sql`(cast(${integer} as decimal(65,0)), cast(${fraction} as decimal(30,30)))`;
};

const checkedNumericBound = (
	runtime: TableRuntime,
	field: string,
	value: unknown,
	mysql: boolean,
) => {
	if (value === null) return value;
	if (mysql) {
		checkedDecimalParts(runtime, field, value);
		return String(value);
	}
	if (
		(typeof value === 'number' && !Number.isNaN(value)) ||
		typeof value === 'bigint'
	)
		return value;
	const match =
		typeof value === 'string'
			? DECIMAL_INPUT.exec(value.trim())
			: undefined;
	if (match?.[2] || match?.[3]) return value;
	throw invalidArgs(
		runtime,
		'groupBy',
		`Invalid numeric bound for "${field}".`,
		{ field },
	);
};

const encodeValue = (
	runtime: TableRuntime,
	field: string,
	operand: FilterOperand,
	value: unknown,
) => {
	if (operand.decimalType === 'wide')
		return wideDecimalValue(runtime, field, value);
	if (operand.decimalType || operand.numeric) {
		const mysql = operand.decimalType !== undefined;
		const bound =
			value instanceof Placeholder
				? sql.param(value, {
						mapToDriverValue: (input) =>
							checkedNumericBound(runtime, field, input, mysql),
					})
				: checkedNumericBound(runtime, field, value, mysql);
		if (operand.decimalType)
			return sql`cast(${bound} as ${operand.decimalType})`;
		// In SQLite aggregates have no column affinity. Cast the operand, so a
		// decimal string compares numerically without rounding it through Number.
		return typeof bound === 'number' || typeof bound === 'bigint'
			? bound
			: sql`cast(${bound} as numeric)`;
	}
	return operand.encoder ? sql.param(value, operand.encoder) : value;
};

const MYSQL_DECIMAL = sql`decimal(65,30)`;
/** MySQL compares DECIMAL/BIGINT with strings as doubles unless explicitly cast. */
const mysqlDecimalType = (column: AnyColumn, operator: Operator) => {
	if (column.columnType.startsWith('MySqlDecimal')) {
		const { precision = 10, scale = 0 } = column as AnyColumn & {
			precision?: number;
			scale?: number;
		};
		// SUM widens DECIMAL by up to 22 digits. A fixed cast would round
		// fractional bounds or saturate when the whole part needs 35+ digits.
		const integerDigits = precision - scale + (operator === 'sum' ? 22 : 0);
		return integerDigits >= 35 ? 'wide' : MYSQL_DECIMAL;
	}
	if (column.columnType.startsWith('MySqlBigInt')) {
		return operator === 'sum' ? 'wide' : MYSQL_DECIMAL;
	}
};

/** Scalar comparisons on an aggregate expression, used by `having`. */
const compileAggregateFilter = (
	dialect: string | undefined,
	runtime: TableRuntime,
	operand: FilterOperand,
	value: unknown,
	field: string,
): SQL | undefined => {
	if (value === undefined) return;
	const { expression } = operand;
	if (value === null) return isNull(expression);
	const left =
		operand.decimalType === 'wide'
			? sql`(truncate(${expression}, 0), mod(${expression}, 1))`
			: expression;
	if (!isLiteralObject(value))
		return eq(left, encodeValue(runtime, field, operand, value));

	const conditions: SQL[] = [];
	for (const key in value) {
		const entry = value[key];
		if (entry === undefined) continue;
		switch (key) {
			case 'equals':
				conditions.push(
					entry === null
						? isNull(expression)
						: eq(left, encodeValue(runtime, field, operand, entry)),
				);
				break;
			case 'lt':
				conditions.push(
					lt(left, encodeValue(runtime, field, operand, entry)),
				);
				break;
			case 'lte':
				conditions.push(
					lte(left, encodeValue(runtime, field, operand, entry)),
				);
				break;
			case 'gt':
				conditions.push(
					gt(left, encodeValue(runtime, field, operand, entry)),
				);
				break;
			case 'gte':
				conditions.push(
					gte(left, encodeValue(runtime, field, operand, entry)),
				);
				break;
			case 'in':
			case 'notIn': {
				if (entry instanceof Placeholder) {
					const test = compileListParam(
						left,
						entry,
						dialect,
						operand.encoder,
					);
					conditions.push(key === 'in' ? test : not(test));
					break;
				}
				if (!Array.isArray(entry))
					throw invalidArgs(
						runtime,
						'groupBy',
						`Invalid value for filter operator "${key}" on field "${field}": having lists take an array.`,
						{ field, operator: key },
					);
				const list = entry.map((item) =>
					encodeValue(runtime, field, operand, item),
				);
				conditions.push(
					key === 'in' ? inArray(left, list) : notInArray(left, list),
				);
				break;
			}
			case 'not': {
				const nested = compileAggregateFilter(
					dialect,
					runtime,
					operand,
					entry,
					field,
				);
				if (nested) conditions.push(not(nested));
				break;
			}
			default:
				throw invalidArgs(
					runtime,
					'groupBy',
					`Unknown filter operator "${key}" on field "${field}" in having.`,
					{ field, operator: key },
				);
		}
	}
	return conditions.length ? and(...conditions) : undefined;
};

const aggregateOperand = (
	dialect: string | undefined,
	runtime: TableRuntime,
	operator: Operator,
	key: string,
	column: AnyColumn,
): FilterOperand => {
	const extrema = operator === 'min' || operator === 'max';
	const numeric =
		dialect === 'sqlite' && (!extrema || numericKind(column) !== undefined);
	const decimalType =
		dialect === 'mysql' && operator !== 'count'
			? mysqlDecimalType(column, operator)
			: undefined;
	return {
		decimalType,
		encoder: extrema && !numeric && !decimalType ? column : undefined,
		expression: expression(
			dialect,
			runtime,
			'groupBy',
			key,
			operator,
			column,
			column,
		),
		numeric,
	};
};

/**
 * Compiles `having`: grouped fields take regular filters, aggregates nest by
 * operator (`{ total: { sum: { gt: 100 } } }`), and top-level `count`
 * filters COUNT(*).
 */
const compileHaving = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	runtime: TableRuntime,
	compiler: WhereCompilerContext<Schema, Meta>,
	grouped: ReadonlySet<string>,
	having: unknown,
): SQL | undefined => {
	if (!isLiteralObject(having))
		throw invalidArgs(runtime, 'groupBy', 'having must be an object.');
	const conditions: SQL[] = [];
	for (const key in having) {
		const value = having[key];
		if (value === undefined) continue;

		if (key === 'AND' || key === 'OR' || key === 'NOT') {
			const entries = Array.isArray(value) ? value : [value];
			const branches = key === 'OR' ? ([] as SQL[]) : undefined;
			let matchesAll = false;
			for (const entry of entries) {
				if (entry == null) continue;
				const clause = compileHaving(
					context,
					runtime,
					compiler,
					grouped,
					entry,
				);
				if (branches) {
					if (clause) branches.push(clause);
					else matchesAll = true;
				} else if (clause)
					conditions.push(key === 'NOT' ? not(clause) : clause);
			}
			if (branches && !matchesAll)
				conditions.push(
					branches.length ? (or(...branches) as SQL) : sql`false`,
				);
			continue;
		}

		if (key === 'count') {
			const condition = compileAggregateFilter(
				context.dialect,
				runtime,
				{
					expression: COUNT_ALL,
					numeric: context.dialect === 'sqlite',
				},
				value,
				'count',
			);
			if (condition) conditions.push(condition);
			continue;
		}

		const column = columnOf(runtime, 'groupBy', key);
		const literal = isLiteralObject(value);
		let scalar: Args | undefined;
		if (literal)
			for (const operator in value) {
				const entry = value[operator];
				if (entry === undefined) continue;
				if (!isOperator(operator)) {
					(scalar ??= Object.create(null) as Args)[operator] = entry;
					continue;
				}
				const condition = compileAggregateFilter(
					context.dialect,
					runtime,
					aggregateOperand(
						context.dialect,
						runtime,
						operator,
						key,
						column,
					),
					entry,
					`${key}.${operator}`,
				);
				if (condition) conditions.push(condition);
			}
		if (literal && !scalar) continue;
		if (!grouped.has(key))
			throw invalidArgs(
				runtime,
				'groupBy',
				`having filters field "${key}" directly, but it is not in by; group by it or filter an aggregate of it.`,
				{ field: key },
			);
		const condition = compileWhereInput(compiler, {
			[key]: literal ? scalar : value,
		} as CompilableWhere);
		if (condition) conditions.push(condition);
	}
	return conditions.length ? and(...conditions) : undefined;
};

const compileGroupOrder = (
	context: RuntimeContext<AnySchema, unknown>,
	runtime: TableRuntime,
	grouped: ReadonlySet<string>,
	orderBy: unknown,
	paged: boolean,
) => {
	const clauses: SQL[] = [];
	const tieBreakers = paged ? new Set(grouped) : undefined;
	const entries = Array.isArray(orderBy) ? orderBy : [orderBy];
	for (const entry of entries) {
		if (!isLiteralObject(entry))
			throw invalidArgs(runtime, 'groupBy', 'orderBy must be an object.');
		for (const key in entry) {
			const value = entry[key];
			if (value === undefined) continue;
			if (key === 'count' && isSortValue(value)) {
				assertGroupSort(runtime, key, value);
				pushOrder(clauses, context.dialect, COUNT_ALL, value);
				continue;
			}
			if (isOperator(key)) {
				if (!isLiteralObject(value))
					throw invalidArgs(
						runtime,
						'groupBy',
						`orderBy.${key} must map fields to a sort order.`,
					);
				for (const field in value) {
					const order = value[field];
					if (order === undefined) continue;
					assertGroupSort(runtime, field, order);
					const column = columnOf(runtime, 'groupBy', field);
					pushOrder(
						clauses,
						context.dialect,
						expression(
							context.dialect,
							runtime,
							'groupBy',
							field,
							key,
							column,
							column,
						),
						order,
					);
				}
				continue;
			}
			const column = columnOf(runtime, 'groupBy', key);
			if (!grouped.has(key))
				throw invalidArgs(
					runtime,
					'groupBy',
					`orderBy sorts by field "${key}", but it is not in by; group by it or sort by an aggregate of it.`,
					{ field: key },
				);
			assertGroupSort(runtime, key, value);
			pushOrder(clauses, context.dialect, column, value);
			tieBreakers?.delete(key);
		}
	}
	if (clauses.length && tieBreakers)
		for (const key of tieBreakers)
			pushOrder(
				clauses,
				context.dialect,
				runtime.columns[key] as AnyColumn,
				'asc',
			);
	return clauses;
};

const assertGroupSort = (
	runtime: TableRuntime,
	field: string,
	value: unknown,
) => {
	if (
		isSortValue(value) &&
		(!isLiteralObject(value) ||
			value.nulls === undefined ||
			value.nulls === 'first' ||
			value.nulls === 'last')
	)
		return;
	throw invalidArgs(
		runtime,
		'groupBy',
		`Invalid sort order for field "${field}".`,
		{ field },
	);
};

export const assertPagination = (
	runtime: TableRuntime,
	operation: 'aggregate' | 'groupBy',
	key: 'skip' | 'take',
	value: unknown,
	allowNegative = false,
) => {
	if (
		value instanceof Placeholder ||
		(Number.isSafeInteger(value) &&
			(allowNegative || (value as number) >= 0))
	)
		return;
	throw invalidArgs(
		runtime,
		operation,
		`${operation} ${key} must be a ${allowNegative ? '' : 'non-negative '}safe integer.`,
		{ [key]: value },
	);
};

/** `groupBy()`: one row per distinct `by` tuple, with the selected operators. */
const buildGroupBy = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	runtime: TableRuntime,
	args: Args,
): AggregatePlan => {
	if (args.cursor !== undefined)
		throw invalidArgs(
			runtime,
			'groupBy',
			'groupBy does not support cursor.',
		);
	const by = typeof args.by === 'string' ? [args.by] : args.by;
	if (!Array.isArray(by) || !by.length)
		throw invalidArgs(
			runtime,
			'groupBy',
			'groupBy requires by: a field name or a non-empty array of field names.',
		);

	const fields: Fields = Object.create(null);
	const columns: AnyColumn[] = [];
	const grouped = new Set<string>();
	for (const key of by) {
		if (typeof key !== 'string')
			throw invalidArgs(runtime, 'groupBy', 'by takes field names.');
		if (isOperator(key))
			throw invalidArgs(
				runtime,
				'groupBy',
				`Cannot group by field "${key}": the name is reserved for the ${key} operator in groupBy results. Rename the field in the table definition.`,
				{ field: key },
			);
		const column = columnOf(runtime, 'groupBy', key);
		if (grouped.has(key)) continue;
		grouped.add(key);
		columns.push(column);
		fields[key] = column;
	}
	selectOperators(
		context.dialect,
		runtime,
		'groupBy',
		args,
		fields,
		tableSource,
	);

	const { take, skip } = args;
	if (take !== undefined) assertPagination(runtime, 'groupBy', 'take', take);
	if (skip !== undefined) assertPagination(runtime, 'groupBy', 'skip', skip);
	const orderBy =
		args.orderBy === undefined
			? undefined
			: compileGroupOrder(
					context as RuntimeContext<AnySchema, unknown>,
					runtime,
					grouped,
					args.orderBy,
					take !== undefined || skip !== undefined,
				);
	if ((take !== undefined || skip !== undefined) && !orderBy?.length)
		throw invalidArgs(
			runtime,
			'groupBy',
			'groupBy with take or skip requires orderBy, so the page of groups is deterministic.',
		);

	let query = (
		context.db
			.select(fields)
			.from(runtime.table)
			.where(
				rootPredicate(context, runtime, tableName, args, false),
			) as unknown as GroupedQuery
	).groupBy(...columns);
	if (args.having !== undefined) {
		const having = compileHaving(
			context,
			runtime,
			whereContext(context, runtime, tableName),
			grouped,
			args.having,
		);
		if (having) query = query.having(having);
	}
	if (orderBy?.length) query = query.orderBy(...orderBy) as GroupedQuery;
	const limit =
		take ?? (skip !== undefined ? offsetLimit(context.dialect) : undefined);
	if (limit !== undefined)
		query = query.limit(limit as number) as GroupedQuery;
	if (skip !== undefined)
		query = query.offset(skip as number) as GroupedQuery;

	return { finish: allRows, query };
};

/** Compiles an aggregate read into one query and its result shaping. */
export const buildAggregatePlan = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	kind: AggregateKind,
	args: Args,
): AggregatePlan => {
	const runtime = getTableRuntime(context, tableName as string);
	if (kind === 'groupBy')
		return buildGroupBy(context, tableName, runtime, args);
	if (kind === 'count')
		return buildCountSelect(context, tableName, runtime, args);
	return buildAggregate(context, tableName, runtime, args);
};

/** Runs `aggregate()`, `groupBy()`, or `count({ select })`. */
export const aggregateRecords = async <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	kind: AggregateKind,
	args: Args,
) => {
	const plan = buildAggregatePlan(context, tableName, kind, args);
	return plan.finish(await plan.query);
};
