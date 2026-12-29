import {
	type AnyColumn,
	and,
	eq,
	gte,
	isSQLWrapper,
	lt,
	lte,
	Placeholder,
	type SQL,
	sql,
} from 'drizzle-orm';

import type {
	AnySchema,
	CursorPrecision,
	TableRuntime,
	WhereCompilerContext,
} from '../../types';
import { scopePredicate } from '../client/scopes';
import { BetterDrizzleError, BetterDrizzleErrorCode } from '../errors';

/** Whether a 64-bit integer read as a number may differ from its stored value. */
export const isUnsafeCursorInteger = (value: unknown) =>
	typeof value === 'number' && Math.abs(value) > Number.MAX_SAFE_INTEGER;

const suggestions = (column: AnyColumn, precision: CursorPrecision) => {
	if (precision === 'date')
		return `mode: 'string' or ${column.columnType === 'PgTimestamp' ? 'precision' : 'fsp'}: 3`;
	if (precision === 'float') return 'a double or decimal column';
	return "mode: 'string' or mode: 'bigint'";
};

/** The error for a cursor field whose JavaScript value cannot be compared. */
export const lossyCursorError = (runtime: TableRuntime, key: string) =>
	new BetterDrizzleError({
		code: BetterDrizzleErrorCode.InvalidArgs,
		details: { cursorField: key },
		message: `Cursor field "${key}" of table "${runtime.dbName}" is read with less precision than it is stored, so a cursor cannot identify its row. Use ${suggestions(
			runtime.columns[key] as AnyColumn,
			runtime.cursorPrecision?.[key] as CursorPrecision,
		)}.`,
		operation: 'cursor',
		table: runtime.dbName,
	});

// Relative distance between a stored number and the number read back. MySQL
// prints a float with 6 significant digits; a double is one ulp off at most.
const FLOAT_ERROR = 6e-6;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;

const isUnsigned = (column: AnyColumn) => column.dataType === 'number uint53';

// The nearest double of a 64-bit limit is out of the column's range.
const clampInteger = (column: AnyColumn, value: number) => {
	const min = isUnsigned(column) ? 0n : INT64_MIN;
	const max = isUnsigned(column) ? UINT64_MAX : INT64_MAX;
	const integer = BigInt(value);
	return String(integer < min ? min : integer > max ? max : integer);
};

/**
 * Encodes one end of the range of stored values that read back as `value`
 * (`side` -1 or 1), or `value` itself (0). Dates are truncated to the
 * millisecond, so their range is half-open. A value without a range encodes
 * as NULL, which matches no row.
 */
const encodeBound = (
	column: AnyColumn,
	precision: CursorPrecision,
	value: unknown,
	side: -1 | 0 | 1,
) => {
	if (value === null || value === undefined) return null;
	if (precision === 'date') {
		const date = new Date(
			new Date(value as Date | string).getTime() + (side === 1 ? 1 : 0),
		);
		return Number.isNaN(date.getTime())
			? null
			: column.mapToDriverValue(date);
	}

	const number = Number(value);
	const error = precision === 'float' ? FLOAT_ERROR : Number.EPSILON;
	const bound = number + side * Math.abs(number) * error;
	if (!Number.isFinite(bound)) return null;
	return precision === 'integer'
		? clampInteger(column, bound)
		: column.mapToDriverValue(bound);
};

/** MySQL types `coalesce(column, ?)` as text unless the param has a type. */
const castParam = (
	dialect: string | undefined,
	column: AnyColumn,
	precision: CursorPrecision,
	param: unknown,
): SQL => {
	if (dialect !== 'mysql' || precision === 'float') return sql`${param}`;
	if (precision === 'date') return sql`cast(${param} as datetime(6))`;
	if (precision === 'integer')
		return isUnsigned(column)
			? sql`cast(${param} as unsigned)`
			: sql`cast(${param} as signed)`;
	const { precision: digits, scale } = column as unknown as {
		precision: number;
		scale?: number;
	};
	return sql`cast(${param} as decimal(${sql.raw(`${digits}, ${scale ?? 0}`)}))`;
};

/**
 * The value a cursor compares a lossy column with. The token holds a rounded
 * value, so the comparison reads the stored value of the cursor row, found by
 * the primary key in the token:
 *
 * `coalesce((select col from table where pk = ? and col between ? and ?), ?)`
 *
 * The range keeps the cursor in place when the row changed since the token was
 * issued: a changed or deleted row falls back to the token value. The model
 * scope applies, so a forged token cannot probe rows outside of it. Tokens
 * without the whole primary key compare with the token value.
 *
 * @param values - Cursor values by column key; params for a prepared cursor.
 */
export const storedCursorValue = <Schema extends AnySchema, Meta>(
	context: WhereCompilerContext<Schema, Meta>,
	cursor: object,
	values: Record<string, unknown>,
	key: string,
	rootArgs: object | undefined,
): unknown => {
	const { runtime } = context;
	const value = values[key];
	const precision = runtime.cursorPrecision?.[key] as CursorPrecision;
	const column = runtime.columns[key] as AnyColumn;
	const prepared = cursor instanceof Placeholder;
	if (value === null || value === undefined) return value;
	// An SQL expression in a token already compares at full precision.
	if (!prepared && isSQLWrapper(value)) return value;
	// Safe integers are exact; `cursorParam` rejects unsafe prepared ones.
	if (precision === 'integer' && !isUnsafeCursorInteger(value)) return value;

	const conditions: (SQL | undefined)[] = [];
	for (const field of runtime.primaryKeyFields) {
		if (values[field] === undefined) return value;
		conditions.push(eq(runtime.columns[field] as AnyColumn, values[field]));
	}
	if (!conditions.length) return value;
	if (runtime.lossyPrimaryKey)
		throw lossyCursorError(runtime, runtime.lossyPrimaryKey);
	for (const field of runtime.primaryKeyFields)
		if (
			runtime.cursorPrecision?.[field] &&
			isUnsafeCursorInteger(values[field])
		)
			throw lossyCursorError(runtime, field);

	const bound = (side: -1 | 0 | 1) =>
		castParam(
			context.dialect,
			column,
			precision,
			sql.param(
				prepared ? cursor : value,
				Object.create(column, {
					mapToDriverValue: {
						value: (input: unknown) =>
							encodeBound(
								column,
								precision,
								prepared
									? (input as Record<string, unknown>)[key]
									: input,
								side,
							),
					},
				}) as AnyColumn,
			),
		);
	conditions.push(
		gte(column, bound(-1)),
		precision === 'date' ? lt(column, bound(1)) : lte(column, bound(1)),
		scopePredicate(
			context,
			runtime,
			undefined,
			rootArgs as Record<string, unknown> | undefined,
		),
	);
	// Same encoding as the plain comparison, except for clamped integers.
	const fallback =
		precision === 'integer'
			? bound(0)
			: castParam(
					context.dialect,
					column,
					precision,
					prepared ? value : sql.param(value, column),
				);
	return sql`coalesce((select ${column} from ${runtime.table} where ${and(...conditions)}), ${fallback})`;
};
