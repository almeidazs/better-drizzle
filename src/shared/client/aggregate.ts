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
	QueryArgs,
	RuntimeContext,
	SelectQueryLike,
	TableRuntime,
	WhereCompilerContext,
} from '../../types';
import { BetterDrizzleError, BetterDrizzleErrorCode } from '../errors';
import {
	compileCursorWhere,
	compileScalarFilter,
	compileWhereInput,
	pushOrder,
} from '../query';
import { getTableRuntime } from './context';
import { buildFindManyQuery } from './operations';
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

// `numeric`/`decimal` and string-mode `bigint` keep their exact digits.
const EXACT_STRING = new Set(['int64', 'numeric', 'uint64', 'unumeric']);
const ORDERED_STRING = new Set([
	'date',
	'datetime',
	'enum',
	'time',
	'timestamp',
	'uuid',
]);

type Numeric = 'bigint' | 'number' | 'string';

const dataTypeOf = (column: AnyColumn) => {
	const dataType = (column as { dataType: string }).dataType;
	const space = dataType.indexOf(' ');
	return space === -1
		? { constraint: undefined, type: dataType }
		: {
				constraint: dataType.slice(space + 1),
				type: dataType.slice(0, space),
			};
};

const isArrayColumn = (column: AnyColumn) =>
	Boolean((column as { dimensions?: number }).dimensions);

/** How `sum` and `avg` decode a column, or `undefined` when it is not numeric. */
const numericKind = (column: AnyColumn): Numeric | undefined => {
	if (isArrayColumn(column)) return;
	const { constraint, type } = dataTypeOf(column);
	if (type === 'number') return 'number';
	if (type === 'bigint') return 'bigint';
	if (type === 'string' && constraint && EXACT_STRING.has(constraint))
		return 'string';
};

/** Whether `min` and `max` apply: numbers, dates, and plain or ordered text. */
const isOrdered = (column: AnyColumn) => {
	if (isArrayColumn(column)) return false;
	const { constraint, type } = dataTypeOf(column);
	if (type === 'number' || type === 'bigint') return true;
	if (type === 'object') return constraint === 'date';
	return (
		type === 'string' &&
		(constraint === undefined ||
			EXACT_STRING.has(constraint) ||
			ORDERED_STRING.has(constraint))
	);
};

const toNumber = (value: unknown) =>
	typeof value === 'number' ? value : Number(value);
const toBigInt = (value: unknown) =>
	typeof value === 'bigint' ? value : BigInt(value as string);
const toText = (value: unknown) =>
	typeof value === 'string' ? value : String(value);

const countAll = () => sql`count(*)`.mapWith(toNumber);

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
	const column = runtime.columns[key];
	if (!column)
		throw invalidArgs(
			runtime,
			operation,
			`Unknown field "${key}" in ${operation} for table "${runtime.dbName}".`,
			{ field: key },
		);
	return column;
};

/** Rejects an operator on a column type it cannot aggregate. */
const assertOperand = (
	runtime: TableRuntime,
	operation: string,
	operator: Operator,
	key: string,
	column: AnyColumn,
) => {
	if (operator === 'count') return;
	if (
		operator === 'sum' || operator === 'avg'
			? numericKind(column) !== undefined
			: isOrdered(column)
	)
		return;
	throw invalidArgs(
		runtime,
		operation,
		`${operator}() is not supported on field "${key}" (${(column as { dataType: string }).dataType}) in ${operation} for table "${runtime.dbName}".`,
		{ field: key, operator },
	);
};

/**
 * Builds the SQL for one operator over `source` (a table column or a
 * subquery field), decoded like the column it reads.
 */
const expression = (
	operator: Operator,
	source: AnyColumn | SQLWrapper,
	column: AnyColumn,
	distinct = false,
): SQL => {
	if (operator === 'count')
		return (
			distinct ? sql`count(distinct ${source})` : sql`count(${source})`
		).mapWith(toNumber);
	if (operator === 'min' || operator === 'max')
		return (
			operator === 'min' ? sql`min(${source})` : sql`max(${source})`
		).mapWith(column);
	const kind = numericKind(column);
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

/**
 * Adds the selected operators to `fields`. `source` resolves a column key to
 * what the aggregate reads: the table column, or the subset subquery field.
 */
const selectOperators = (
	runtime: TableRuntime,
	operation: string,
	args: Args,
	fields: Fields,
	source: (key: string, column: AnyColumn) => AnyColumn | SQLWrapper,
) => {
	const countArg = args.count;
	if (countArg === true) fields.count = countAll();
	else if (isLiteralObject(countArg)) {
		const counts: Fields = {};
		let selected = false;
		for (const key in countArg) {
			const value = countArg[key];
			if (value === undefined || value === false) continue;
			if (key === 'all') {
				if (runtime.columns.all)
					throw invalidArgs(
						runtime,
						operation,
						`"all" is reserved in count for COUNT(*); rename the "all" field of table "${runtime.dbName}" to count it.`,
						{ field: key },
					);
				if (value !== true)
					throw invalidArgs(
						runtime,
						operation,
						'count.all must be true.',
						{ field: key },
					);
				counts.all = countAll();
				selected = true;
				continue;
			}
			const column = columnOf(runtime, operation, key);
			if (value !== true && value !== 'distinct')
				throw invalidArgs(
					runtime,
					operation,
					`count.${key} must be true or 'distinct'.`,
					{ field: key },
				);
			counts[key] = expression(
				'count',
				source(key, column),
				column,
				value === 'distinct',
			);
			selected = true;
		}
		if (selected) fields.count = counts;
	} else if (countArg !== undefined && countArg !== false)
		throw invalidArgs(
			runtime,
			operation,
			"count must be true or an object of fields set to true or 'distinct'.",
		);

	for (const operator of ['sum', 'avg', 'min', 'max'] as const) {
		const selection = args[operator];
		if (selection === undefined || selection === false) continue;
		if (!isLiteralObject(selection))
			throw invalidArgs(
				runtime,
				operation,
				`${operator} must be an object of fields set to true.`,
			);
		const values: Fields = {};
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
			assertOperand(runtime, operation, operator, key, column);
			values[key] = expression(operator, source(key, column), column);
			selected = true;
		}
		if (selected) fields[operator] = values;
	}
};

const tableSource = (_key: string, column: AnyColumn) => column;

/** A SELECT needs one column: without operators, select a constant. */
const EMPTY_SELECTION = '__better_empty';
const ensureSelection = (fields: Fields) => {
	for (const _ in fields) return fields;
	fields[EMPTY_SELECTION] = sql`1`;
	return fields;
};
const emptyResult = () => ({});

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
	const compiler = whereContext(context, runtime, tableName);
	return and(
		compileWhereInput(compiler, args.where as CompilableWhere | undefined),
		withCursor
			? compileCursorWhere(compiler, args.cursor as never)
			: undefined,
		scopePredicate(
			context,
			runtime,
			undefined,
			args,
			context.writeScope === runtime,
		),
	);
};

const SUBSET_ALIAS = '__better_aggregate';

/** Column keys the selected operators read, for the subset subquery. */
const operandKeys = (args: Args) => {
	const keys = new Set<string>();
	for (const operator of ['count', 'sum', 'avg', 'min', 'max'] as const) {
		const selection = args[operator];
		if (!isLiteralObject(selection)) continue;
		for (const key in selection)
			if (key !== 'all' || operator !== 'count')
				if (selection[key] !== undefined && selection[key] !== false)
					keys.add(key);
	}
	return keys;
};

const OPERATOR_KEYS = new Set(['count', 'sum', 'avg', 'min', 'max']);

/**
 * `aggregate()`: one row of operators over the matching rows. `orderBy`,
 * `take`, `skip`, or `cursor` first narrow the rows in a subquery, the way
 * Prisma aggregates a page.
 */
const buildAggregate = <Schema extends AnySchema, Meta>(
	context: RuntimeContext<Schema, Meta>,
	tableName: BetterTableKey<Schema>,
	runtime: TableRuntime,
	args: Args,
): AggregatePlan => {
	const fields: Fields = {};
	const subset =
		args.orderBy !== undefined ||
		args.take !== undefined ||
		args.skip !== undefined ||
		args.cursor !== undefined;

	if (!subset) {
		selectOperators(runtime, 'aggregate', args, fields, tableSource);
		const empty = EMPTY_SELECTION in ensureSelection(fields);
		return {
			finish: empty ? emptyResult : (rows) => rows[0] ?? {},
			query: context.db
				.select(fields)
				.from(runtime.table)
				.where(
					rootPredicate(context, runtime, tableName, args, false),
				) as SelectQueryLike,
		};
	}

	const select: Record<string, true> = {};
	for (const key of operandKeys(args)) {
		columnOf(runtime, 'aggregate', key);
		select[key] = true;
	}
	// COUNT(*) alone still needs one column for the subquery to select.
	if (!Object.keys(select).length)
		select[
			runtime.primaryKeyFields[0] ??
				(Object.keys(runtime.columns)[0] as string)
		] = true;
	const readArgs: Args = {};
	for (const key in args)
		if (!OPERATOR_KEYS.has(key) && key !== 'meta' && key !== 'comment')
			readArgs[key] = args[key];
	readArgs.select = select;
	const rows = (
		buildFindManyQuery(
			context,
			tableName,
			readArgs as QueryArgs<Schema, BetterTableKey<Schema>, Meta>,
			'aggregate',
		) as unknown as { as(alias: string): Record<string, SQLWrapper> }
	).as(SUBSET_ALIAS);
	selectOperators(
		runtime,
		'aggregate',
		args,
		fields,
		(key) => rows[key] as SQLWrapper,
	);
	const empty = EMPTY_SELECTION in ensureSelection(fields);
	return {
		finish: empty ? emptyResult : (result) => result[0] ?? {},
		query: (
			context.db.select(fields) as unknown as {
				from(source: unknown): SelectQueryLike;
			}
		).from(rows),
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
	const fields: Fields = {};
	selectOperators(
		runtime,
		'count',
		{ count: args.select },
		fields,
		tableSource,
	);
	const empty = EMPTY_SELECTION in ensureSelection(fields);
	return {
		finish: empty ? emptyResult : (rows) => rows[0]?.count ?? {},
		query: context.db
			.select(fields)
			.from(runtime.table)
			.where(
				rootPredicate(context, runtime, tableName, args, true),
			) as SelectQueryLike,
	};
};

type FilterOperand = { encoder: AnyColumn | undefined; expression: SQL };

const encodeValue = (operand: FilterOperand, value: unknown) =>
	operand.encoder ? sql.param(value, operand.encoder) : value;

/** Scalar comparisons on an aggregate expression, used by `having`. */
const compileAggregateFilter = (
	runtime: TableRuntime,
	operand: FilterOperand,
	value: unknown,
	field: string,
): SQL | undefined => {
	if (value === undefined) return;
	const { expression: left } = operand;
	if (value === null) return isNull(left);
	if (!isLiteralObject(value)) return eq(left, encodeValue(operand, value));

	const conditions: SQL[] = [];
	for (const key in value) {
		const entry = value[key];
		if (entry === undefined) continue;
		switch (key) {
			case 'equals':
				conditions.push(
					entry === null
						? isNull(left)
						: eq(left, encodeValue(operand, entry)),
				);
				break;
			case 'lt':
				conditions.push(lt(left, encodeValue(operand, entry)));
				break;
			case 'lte':
				conditions.push(lte(left, encodeValue(operand, entry)));
				break;
			case 'gt':
				conditions.push(gt(left, encodeValue(operand, entry)));
				break;
			case 'gte':
				conditions.push(gte(left, encodeValue(operand, entry)));
				break;
			case 'in':
			case 'notIn': {
				if (!Array.isArray(entry))
					throw invalidArgs(
						runtime,
						'groupBy',
						`Invalid value for filter operator "${key}" on field "${field}": having lists take an array.`,
						{ field, operator: key },
					);
				const list = entry.map((item) => encodeValue(operand, item));
				conditions.push(
					key === 'in' ? inArray(left, list) : notInArray(left, list),
				);
				break;
			}
			case 'not': {
				const nested = compileAggregateFilter(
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
	runtime: TableRuntime,
	operator: Operator,
	key: string,
	column: AnyColumn,
): FilterOperand => {
	assertOperand(runtime, 'groupBy', operator, key, column);
	return {
		encoder: operator === 'min' || operator === 'max' ? column : undefined,
		expression: expression(operator, column, column),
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
			const compiled: (SQL | undefined)[] = [];
			for (const entry of entries)
				if (entry !== undefined && entry !== null)
					compiled.push(
						compileHaving(context, runtime, grouped, entry),
					);
			if (key === 'OR') {
				if (!entries.length) conditions.push(sql`false`);
				// A branch without a condition matches every group.
				else if (compiled.every(Boolean))
					conditions.push(or(...compiled) as SQL);
			} else if (key === 'NOT') {
				for (const entry of compiled)
					if (entry) conditions.push(not(entry));
			} else
				for (const entry of compiled) if (entry) conditions.push(entry);
			continue;
		}

		if (key === 'count') {
			const condition = compileAggregateFilter(
				runtime,
				{ encoder: undefined, expression: countAll() },
				value,
				'count',
			);
			if (condition) conditions.push(condition);
			continue;
		}

		const column = columnOf(runtime, 'groupBy', key);
		const scalar: Args = {};
		let hasScalar = !isLiteralObject(value);
		if (isLiteralObject(value))
			for (const operator in value) {
				const entry = value[operator];
				if (entry === undefined) continue;
				if (!isOperator(operator)) {
					scalar[operator] = entry;
					hasScalar = true;
					continue;
				}
				const condition = compileAggregateFilter(
					runtime,
					aggregateOperand(runtime, operator, key, column),
					entry,
					`${key}.${operator}`,
				);
				if (condition) conditions.push(condition);
			}
		if (!hasScalar) continue;
		if (!grouped.has(key))
			throw invalidArgs(
				runtime,
				'groupBy',
				`having filters field "${key}" directly, but it is not in by; group by it or filter an aggregate of it.`,
				{ field: key },
			);
		const condition = compileScalarFilter(
			column,
			isLiteralObject(value) ? scalar : value,
			context.dialect,
			key,
		);
		if (condition) conditions.push(condition);
	}
	return conditions.length ? and(...conditions) : undefined;
};

const compileGroupOrder = (
	context: RuntimeContext<AnySchema, unknown>,
	runtime: TableRuntime,
	grouped: ReadonlySet<string>,
	orderBy: unknown,
) => {
	const clauses: SQL[] = [];
	const entries = Array.isArray(orderBy) ? orderBy : [orderBy];
	for (const entry of entries) {
		if (!isLiteralObject(entry))
			throw invalidArgs(runtime, 'groupBy', 'orderBy must be an object.');
		for (const key in entry) {
			const value = entry[key];
			if (value === undefined) continue;
			if (key === 'count' && isSortValue(value)) {
				pushOrder(clauses, context.dialect, countAll(), value);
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
					const column = columnOf(runtime, 'groupBy', field);
					assertOperand(runtime, 'groupBy', key, field, column);
					pushOrder(
						clauses,
						context.dialect,
						expression(key, column, column),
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
			pushOrder(clauses, context.dialect, column, value);
		}
	}
	return clauses;
};

const assertCount = (
	runtime: TableRuntime,
	key: 'skip' | 'take',
	value: unknown,
) => {
	if (
		value instanceof Placeholder ||
		(Number.isInteger(value) && (value as number) >= 0)
	)
		return;
	throw invalidArgs(
		runtime,
		'groupBy',
		`groupBy ${key} must be a non-negative integer.`,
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
	const by = typeof args.by === 'string' ? [args.by] : args.by;
	if (!Array.isArray(by) || !by.length)
		throw invalidArgs(
			runtime,
			'groupBy',
			'groupBy requires by: a field name or a non-empty array of field names.',
		);

	const fields: Fields = {};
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
	selectOperators(runtime, 'groupBy', args, fields, tableSource);

	const { take, skip } = args;
	if (take !== undefined) assertCount(runtime, 'take', take);
	if (skip !== undefined) assertCount(runtime, 'skip', skip);
	const orderBy =
		args.orderBy === undefined
			? undefined
			: compileGroupOrder(
					context as RuntimeContext<AnySchema, unknown>,
					runtime,
					grouped,
					args.orderBy,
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
		const having = compileHaving(context, runtime, grouped, args.having);
		if (having) query = query.having(having);
	}
	if (orderBy?.length) query = query.orderBy(...orderBy) as GroupedQuery;
	if (take !== undefined) query = query.limit(take as number) as GroupedQuery;
	if (skip !== undefined)
		query = query.offset(skip as number) as GroupedQuery;

	return { finish: (rows) => rows, query };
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
