import type { AnyColumn } from 'drizzle-orm';

import {
	isNumericColumn,
	isOrderedColumn,
} from '../../../shared/query/aggregate-columns';
import {
	createCursorSchema,
	createExistsArgsSchema,
	META_PROPERTIES,
	ORDER_BY_VALUE,
	orderByDefinitions,
} from './query';
import { whereDefinitions } from './where';

type JsonSchema = Record<string, unknown>;
type OrderByDefinitions = { defs: Record<string, JsonSchema>; ref: string };

/**
 * `aggregate`, `groupBy`, and `count({ select })`, as JSON Schema.
 *
 * Each operator lists only the columns it can read: `sum` and `avg` name the
 * numeric columns, `min` and `max` the ordered ones. A column that is not
 * listed is refused with the rest of the unknown keys, so `sum: { name: true }`
 * on a text column fails here instead of at the database.
 *
 * `having` and the `groupBy` sort are definitions of their own, hoisted into
 * the argument document the way the where clause is.
 */

const OPERATORS = ['avg', 'count', 'max', 'min', 'sum'] as const;

const COUNT_VALUE: JsonSchema = {
	anyOf: [{ type: 'boolean' }, { enum: ['distinct'] }],
};

// A bigint has no JSON type: it is the one value that is none of them.
const BIGINT_VALUE: JsonSchema = {
	not: { type: ['array', 'boolean', 'null', 'number', 'object', 'string'] },
};
// A `Date` has no own keys, so it is an object with none.
const DATE_VALUE: JsonSchema = { maxProperties: 0, type: 'object' };
const NUMERIC_VALUE: JsonSchema = {
	anyOf: [{ type: 'number' }, { type: 'string' }, BIGINT_VALUE],
};
const ORDERED_VALUE: JsonSchema = {
	anyOf: [...(NUMERIC_VALUE.anyOf as JsonSchema[]), DATE_VALUE],
};

/** Columns that can name a group: anything not spelled like an operator. */
const groupableKeys = (columns: Record<string, AnyColumn>) =>
	Object.keys(columns).filter(
		(key) => !(OPERATORS as readonly string[]).includes(key),
	);

const keysWhere = (
	columns: Record<string, AnyColumn>,
	predicate: (column: AnyColumn) => boolean,
) => Object.keys(columns).filter((key) => predicate(columns[key] as AnyColumn));

const objectOf = (keys: readonly string[], value: JsonSchema): JsonSchema => {
	const properties: Record<string, JsonSchema> = {};
	for (const key of keys) properties[key] = value;
	return { additionalProperties: false, properties, type: 'object' };
};

/** `count`'s selection: `all` for COUNT(*), columns for non-null counts. */
export const createCountSelectionSchema = (
	columns: Record<string, AnyColumn>,
): JsonSchema => {
	const properties: Record<string, JsonSchema> = { all: { type: 'boolean' } };
	for (const key of Object.keys(columns))
		if (key !== 'all') properties[key] = COUNT_VALUE;
	return { additionalProperties: false, properties, type: 'object' };
};

/** `count` takes what `exists` takes, plus a `select` of the counts to return. */
export const createCountArgsSchema = (
	columns: Record<string, AnyColumn>,
	relations: readonly string[] = [],
): JsonSchema => {
	const exists = createExistsArgsSchema(columns, relations);
	return {
		...exists,
		properties: {
			...(exists.properties as Record<string, JsonSchema>),
			select: createCountSelectionSchema(columns),
		},
	};
};

/** The operators `aggregate` and `groupBy` share. */
const operatorProperties = (
	columns: Record<string, AnyColumn>,
): Record<string, JsonSchema> => ({
	avg: objectOf(keysWhere(columns, isNumericColumn), { type: 'boolean' }),
	count: {
		anyOf: [{ type: 'boolean' }, createCountSelectionSchema(columns)],
	},
	max: objectOf(keysWhere(columns, isOrderedColumn), { type: 'boolean' }),
	min: objectOf(keysWhere(columns, isOrderedColumn), { type: 'boolean' }),
	sum: objectOf(keysWhere(columns, isNumericColumn), { type: 'boolean' }),
});

/**
 * `aggregate`'s arguments: the read arguments that narrow the rows, then the
 * operators.
 */
export const createAggregateArgsSchema = (
	columns: Record<string, AnyColumn>,
	relations: readonly string[] = [],
	definitions?: OrderByDefinitions,
): JsonSchema => {
	const where = whereDefinitions(columns, '', relations);
	const orderBy = definitions ?? orderByDefinitions(columns);

	return {
		$defs: { ...where.defs, ...orderBy.defs },
		additionalProperties: false,
		properties: {
			...META_PROPERTIES,
			...operatorProperties(columns),
			cursor: createCursorSchema(columns),
			orderBy: { $ref: orderBy.ref },
			skip: { minimum: 0, type: 'integer' },
			take: { type: 'integer' },
			where: { $ref: where.ref },
		},
		type: 'object',
	};
};

/** A comparison on an aggregate value: the value, `null`, or an operator object. */
const aggregateFilterDefinitions = (
	name: string,
	value: JsonSchema,
): Record<string, JsonSchema> => {
	const self = `#/$defs/${name}Filter`;
	return {
		[name]: { anyOf: [value, { type: 'null' }, { $ref: self }] },
		[`${name}Filter`]: {
			additionalProperties: false,
			properties: {
				equals: { anyOf: [value, { type: 'null' }] },
				gt: value,
				gte: value,
				in: { items: value, type: 'array' },
				lt: value,
				lte: value,
				not: { anyOf: [value, { type: 'null' }, { $ref: self }] },
				notIn: { items: value, type: 'array' },
			},
			type: 'object',
		},
	};
};

/**
 * `having`: grouped columns take their where filter, aggregates nest by
 * operator, and top-level `count` filters COUNT(*).
 */
const havingDefinitions = (
	columns: Record<string, AnyColumn>,
	clauseProperties: Record<string, JsonSchema>,
	whereDefs: Record<string, JsonSchema>,
): { defs: Record<string, JsonSchema>; ref: string } => {
	const self = { $ref: '#/$defs/having' };
	const properties: Record<string, JsonSchema> = {
		AND: { anyOf: [self, { items: self, type: 'array' }] },
		NOT: { anyOf: [self, { items: self, type: 'array' }] },
		OR: { anyOf: [self, { items: self, type: 'array' }] },
		count: { $ref: '#/$defs/havingCount' },
	};

	for (const key of Object.keys(columns)) {
		if (key === 'count' || key === 'AND' || key === 'OR' || key === 'NOT')
			continue;
		const column = columns[key] as AnyColumn;
		const aggregates: Record<string, JsonSchema> = {
			count: { $ref: '#/$defs/havingCount' },
		};
		if (isNumericColumn(column)) {
			aggregates.sum = { $ref: '#/$defs/havingNumeric' };
			aggregates.avg = { $ref: '#/$defs/havingNumeric' };
		}
		if (isOrderedColumn(column)) {
			aggregates.min = { $ref: '#/$defs/havingOrdered' };
			aggregates.max = { $ref: '#/$defs/havingOrdered' };
		}
		if ((OPERATORS as readonly string[]).includes(key)) {
			properties[key] = {
				additionalProperties: false,
				properties: aggregates,
				type: 'object',
			};
			continue;
		}
		properties[key] = {
			anyOf: [
				clauseProperties[key] as JsonSchema,
				{
					additionalProperties: false,
					properties: {
						...(whereDefs[`filter_${key}`]?.properties as Record<
							string,
							JsonSchema
						>),
						...aggregates,
					},
					type: 'object',
				},
			],
		};
	}

	return {
		defs: {
			...aggregateFilterDefinitions('havingCount', { type: 'number' }),
			...aggregateFilterDefinitions('havingNumeric', NUMERIC_VALUE),
			...aggregateFilterDefinitions('havingOrdered', ORDERED_VALUE),
			having: { additionalProperties: false, properties, type: 'object' },
		},
		ref: '#/$defs/having',
	};
};

/** The sort of `groupBy`: grouped columns, or an aggregate of a column. */
const groupByOrderByDefinitions = (
	columns: Record<string, AnyColumn>,
): { defs: Record<string, JsonSchema>; ref: string } => {
	const properties: Record<string, JsonSchema> = {};
	for (const key of groupableKeys(columns)) properties[key] = ORDER_BY_VALUE;
	properties.avg = objectOf(
		keysWhere(columns, isNumericColumn),
		ORDER_BY_VALUE,
	);
	properties.count = {
		anyOf: [ORDER_BY_VALUE, objectOf(Object.keys(columns), ORDER_BY_VALUE)],
	};
	properties.max = objectOf(
		keysWhere(columns, isOrderedColumn),
		ORDER_BY_VALUE,
	);
	properties.min = objectOf(
		keysWhere(columns, isOrderedColumn),
		ORDER_BY_VALUE,
	);
	properties.sum = objectOf(
		keysWhere(columns, isNumericColumn),
		ORDER_BY_VALUE,
	);

	return {
		defs: {
			groupByOrderBy: {
				anyOf: [
					{ $ref: '#/$defs/groupByOrderByField' },
					{
						items: { $ref: '#/$defs/groupByOrderByField' },
						type: 'array',
					},
				],
			},
			groupByOrderByField: {
				additionalProperties: false,
				properties,
				type: 'object',
			},
		},
		ref: '#/$defs/groupByOrderBy',
	};
};

/**
 * `groupBy`'s arguments. `by` is required and names one or more groupable
 * columns; `take` and `skip` count groups, so neither can be negative.
 */
export const createGroupByArgsSchema = (
	columns: Record<string, AnyColumn>,
	relations: readonly string[] = [],
): JsonSchema => {
	const where = whereDefinitions(columns, '', relations);
	const having = havingDefinitions(
		columns,
		(where.defs.where as { properties: Record<string, JsonSchema> })
			.properties,
		where.defs,
	);
	const orderBy = groupByOrderByDefinitions(columns);
	const by = { enum: groupableKeys(columns) };

	return {
		$defs: { ...where.defs, ...having.defs, ...orderBy.defs },
		additionalProperties: false,
		properties: {
			...META_PROPERTIES,
			...operatorProperties(columns),
			by: { anyOf: [by, { items: by, minItems: 1, type: 'array' }] },
			having: { $ref: having.ref },
			orderBy: { $ref: orderBy.ref },
			skip: { minimum: 0, type: 'integer' },
			take: { minimum: 0, type: 'integer' },
			where: { $ref: where.ref },
		},
		required: ['by'],
		type: 'object',
	};
};
