import type { AnySchema, BetterTableKey, TableKey } from 'better-drizzle';
import type { AnyColumn, Table } from 'drizzle-orm';
import { z } from 'zod';

import {
	isNumericColumn,
	isOrderedColumn,
} from '../../../shared/query/aggregate-columns';
import { isBinaryUuid } from '../../uuid/shared/binary';
import type { ZodPluginBehavior, ZodPluginOptions } from '../types';

export type RelationMeta = {
	isMany: boolean;
	isNullable: boolean;
	tableName: string;
};

export type TableSchemaEntry = {
	columns: Record<string, AnyColumn>;
	cursorOrderBySchema: OrderBySchema;
	dbName: string;
	queryInputSchema: z.ZodObject;
	relations: Record<string, RelationMeta>;
	schemas: RuntimeZodModelSchemas;
	selectInputSchema: z.ZodObject;
	table: Table;
	tableName: string;
};

export type TableRegistry = Map<string, TableSchemaEntry>;
type OrderBySchema = z.ZodUnion<[z.ZodObject, z.ZodArray<z.ZodObject>]>;
export type RuntimeZodModelSchemas = {
	create: z.ZodObject;
	orderBy: OrderBySchema;
	pagination: z.ZodObject;
	query: z.ZodObject;
	select: z.ZodObject;
	update: z.ZodObject;
	upsert: z.ZodObject;
	where: z.ZodObject;
};

type SchemaMode = 'create' | 'select' | 'update';
type SchemaObjectBlock = {
	extend?: Record<string, z.ZodTypeAny>;
	omit?: readonly string[];
	partial?: boolean;
};

const DEFAULT_UNKNOWN_KEYS = 'strip';

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isZodSchema = (value: unknown): value is z.ZodTypeAny =>
	value instanceof z.ZodType;

const getUnknownKeysBehavior = (behavior: ZodPluginBehavior | undefined) =>
	behavior?.unknownKeys ?? DEFAULT_UNKNOWN_KEYS;

const applyUnknownKeys = (
	schema: z.ZodObject<Record<string, z.ZodTypeAny>>,
	behavior: ZodPluginBehavior | undefined,
) => {
	const mode = getUnknownKeysBehavior(behavior);

	if (mode === 'strict') return schema.strict();
	if (mode === 'passthrough') return schema.passthrough();
	return schema.strip();
};

// `buuid()` stores bytes but reads and writes UUID strings.
const sqlTypeIncludes = (column: AnyColumn, token: string) =>
	(isBinaryUuid(column)
		? 'uuid'
		: column.getSQLType().toLowerCase()
	).includes(token);

const hasCoerce = (
	behavior: ZodPluginBehavior | undefined,
	key: 'bigint' | 'boolean' | 'date' | 'number' | 'string',
) =>
	behavior?.coerce === true ||
	(behavior?.coerce !== false && behavior?.coerce?.[key] === true);

const baseStringSchema = (
	column: AnyColumn,
	behavior: ZodPluginBehavior | undefined,
) => {
	if (sqlTypeIncludes(column, 'uuid')) {
		const uuid = z.string().uuid();
		return hasCoerce(behavior, 'string')
			? z.coerce.string().pipe(uuid)
			: uuid;
	}

	const schema = hasCoerce(behavior, 'string')
		? z.coerce.string()
		: z.string();

	return schema;
};

const baseNumberSchema = (
	column: AnyColumn,
	behavior: ZodPluginBehavior | undefined,
) => {
	const schema = hasCoerce(behavior, 'number')
		? z.coerce.number()
		: z.number();

	return sqlTypeIncludes(column, 'int') ? schema.int() : schema;
};

const baseBigintSchema = (behavior: ZodPluginBehavior | undefined) =>
	hasCoerce(behavior, 'bigint') ? z.coerce.bigint() : z.bigint();

const baseDateSchema = (behavior: ZodPluginBehavior | undefined) =>
	hasCoerce(behavior, 'date') ? z.coerce.date() : z.date();

const baseBooleanSchema = (behavior: ZodPluginBehavior | undefined) =>
	hasCoerce(behavior, 'boolean') ? z.coerce.boolean() : z.boolean();

const getArrayDimensions = (column: AnyColumn | undefined) =>
	(column as { dimensions?: number } | undefined)?.dimensions ?? 0;

const baseColumnSchema = (
	column: AnyColumn,
	behavior: ZodPluginBehavior | undefined,
): z.ZodTypeAny => {
	const dimensions = getArrayDimensions(column);
	if (dimensions > 0)
		return z.array(
			baseColumnSchema(
				Object.create(column, {
					dimensions: { value: dimensions - 1 },
				}) as AnyColumn,
				behavior,
			),
		);

	const enumValues =
		'enumValues' in column && Array.isArray(column.enumValues)
			? column.enumValues
			: undefined;

	if (enumValues?.length) return z.enum(enumValues as [string, ...string[]]);

	// Drizzle 1.x spells dataType as `<type> <constraint>` (`number int32`,
	// `object date`, `string uuid`).
	const [type, constraint] = column.dataType.split(' ');

	if (type === 'boolean') return baseBooleanSchema(behavior);
	if (type === 'object' && constraint === 'date')
		return baseDateSchema(behavior);
	if (type === 'bigint') return baseBigintSchema(behavior);
	if (type === 'number') return baseNumberSchema(column, behavior);
	if (type === 'object' && constraint === 'json') return z.unknown();
	if (type === 'object' && constraint === 'buffer')
		return z.instanceof(Buffer);
	if (
		type === 'string' ||
		sqlTypeIncludes(column, 'text') ||
		sqlTypeIncludes(column, 'char')
	)
		return baseStringSchema(column, behavior);

	if (sqlTypeIncludes(column, 'bigint')) return baseBigintSchema(behavior);
	if (sqlTypeIncludes(column, 'timestamp') || sqlTypeIncludes(column, 'date'))
		return baseDateSchema(behavior);
	if (sqlTypeIncludes(column, 'bool')) return baseBooleanSchema(behavior);
	if (sqlTypeIncludes(column, 'int'))
		return baseNumberSchema(column, behavior);
	if (sqlTypeIncludes(column, 'json')) return z.unknown();
	if (sqlTypeIncludes(column, 'uuid'))
		return baseStringSchema(column, behavior);

	return z.unknown();
};

const getBlockConfig = <
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
>(
	options: ZodPluginOptions<Schema>,
	tableName: Name,
	dbName: string,
	key:
		| 'create'
		| 'orderBy'
		| 'pagination'
		| 'query'
		| 'select'
		| 'update'
		| 'upsert'
		| 'where',
): SchemaObjectBlock | undefined => {
	const byName = options.schemas?.[tableName];
	if (byName?.[key]) return byName[key];

	const byDbName = options.schemas?.[dbName as Name];
	return byDbName?.[key];
};

const getFieldOverrides = <
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
>(
	options: ZodPluginOptions<Schema>,
	tableName: Name,
	dbName: string,
) => {
	const byName = options.schemas?.[tableName]?.fields;
	if (byName) return byName;

	return options.schemas?.[dbName as Name]?.fields;
};

const applyFieldOverride = (
	override: unknown,
	schema: z.ZodTypeAny,
): z.ZodTypeAny | false => {
	if (override === false) return false;
	if (isZodSchema(override)) return override;
	if (typeof override === 'function')
		return (override as (schema: z.ZodTypeAny) => z.ZodTypeAny)(schema);
	return schema;
};

const isGeneratedColumn = (column: AnyColumn) =>
	('generated' in column &&
		typeof column.generated === 'object' &&
		(column.generated as unknown as Record<string, unknown> | null)
			?.type === 'always') ||
	('generatedIdentity' in column &&
		typeof column.generatedIdentity === 'object' &&
		(column.generatedIdentity as unknown as Record<string, unknown> | null)
			?.type === 'always');

const getOptionality = (column: AnyColumn, mode: SchemaMode) => {
	if (mode === 'select')
		return { nullable: !column.notNull, optional: false };
	if (mode === 'update') return { nullable: !column.notNull, optional: true };

	return {
		nullable: !column.notNull,
		optional: !column.notNull || column.hasDefault,
	};
};

const applyColumnRules = (
	schema: z.ZodTypeAny,
	column: AnyColumn,
	mode: SchemaMode,
) => {
	const { nullable, optional } = getOptionality(column, mode);
	let next = schema;

	if (nullable) next = next.nullable();
	if (optional) next = next.optional();

	return next;
};

export const buildRowShape = <
	Schema extends AnySchema,
	Name extends TableKey<Schema>,
>(
	columns: Record<string, AnyColumn>,
	behavior: ZodPluginBehavior | undefined,
	options: ZodPluginOptions<Schema>,
	tableName: Name,
	dbName: string,
	mode: SchemaMode,
	generated?: readonly string[],
) => {
	const shape: Record<string, z.ZodTypeAny> = Object.create(null);
	const fieldOverrides = getFieldOverrides(options, tableName, dbName);

	for (const [columnName, column] of Object.entries(columns)) {
		if (mode !== 'select' && isGeneratedColumn(column)) continue;

		const baseSchema = baseColumnSchema(column, behavior);
		const override =
			fieldOverrides?.[columnName as keyof typeof fieldOverrides];
		const overridden = applyFieldOverride(override, baseSchema);

		if (overridden === false) continue;
		const mutation =
			mode === 'update'
				? getArrayDimensions(column) > 0
					? createArrayMutationSchema(overridden)
					: createScalarMutationSchema(column)
				: undefined;
		const next = applyColumnRules(
			mutation ? z.union([overridden, mutation]) : overridden,
			column,
			mode,
		);
		shape[columnName] = generated?.includes(columnName)
			? next.optional()
			: next;
	}

	return shape;
};

export const applySchemaBlock = <
	Schema extends AnySchema,
	_Name extends TableKey<Schema>,
>(
	schema: z.ZodObject<Record<string, z.ZodTypeAny>>,
	behavior: ZodPluginBehavior | undefined,
	block: SchemaObjectBlock | undefined,
) => {
	let next = schema;

	if (block?.omit?.length) {
		const omitShape = Object.create(null) as Record<string, true>;
		for (const key of block.omit as readonly string[])
			omitShape[key] = true;
		next = next.omit(omitShape);
	}

	if (block?.extend) next = next.extend(block.extend);
	if (block?.partial) next = next.partial();

	return applyUnknownKeys(next, behavior);
};

const createComparableFilterSchema = (valueSchema: z.ZodTypeAny) => {
	const filter: z.ZodTypeAny = z.lazy(() =>
		z.object({
			equals: valueSchema.optional(),
			gt: valueSchema.optional(),
			gte: valueSchema.optional(),
			in: z.array(valueSchema).optional(),
			lt: valueSchema.optional(),
			lte: valueSchema.optional(),
			not: z.union([valueSchema, filter]).optional(),
			notIn: z.array(valueSchema).optional(),
		}),
	);

	return z.union([valueSchema, filter]);
};

const createStringFilterSchema = (valueSchema: z.ZodTypeAny) => {
	const filter: z.ZodTypeAny = z.lazy(() =>
		z.object({
			contains: z.string().optional(),
			endsWith: z.string().optional(),
			equals: valueSchema.optional(),
			in: z.array(valueSchema).optional(),
			mode: z.enum(['default', 'insensitive']).optional(),
			not: z.union([valueSchema, filter]).optional(),
			notIn: z.array(valueSchema).optional(),
			startsWith: z.string().optional(),
		}),
	);

	return z.union([valueSchema, filter]);
};

const createBooleanFilterSchema = (valueSchema: z.ZodTypeAny) => {
	const filter: z.ZodTypeAny = z.lazy(() =>
		z.object({
			equals: valueSchema.optional(),
			not: z.union([valueSchema, filter]).optional(),
		}),
	);

	return z.union([valueSchema, filter]);
};

const createDefaultFilterSchema = (valueSchema: z.ZodTypeAny) => {
	const filter: z.ZodTypeAny = z.lazy(() =>
		z.object({
			equals: valueSchema.optional(),
			not: z.union([valueSchema, filter]).optional(),
		}),
	);

	return z.union([valueSchema, filter]);
};

const getArrayElementSchema = (valueSchema: z.ZodTypeAny) => {
	let elementSchema = valueSchema;
	if (elementSchema instanceof z.ZodOptional)
		elementSchema = elementSchema.unwrap() as z.ZodTypeAny;
	if (elementSchema instanceof z.ZodNullable)
		elementSchema = elementSchema.unwrap() as z.ZodTypeAny;
	while (elementSchema instanceof z.ZodArray)
		elementSchema = elementSchema.element as z.ZodTypeAny;

	return elementSchema;
};

const createArrayMutationSchema = (valueSchema: z.ZodTypeAny) => {
	let elementSchema = valueSchema;
	if (elementSchema instanceof z.ZodOptional)
		elementSchema = elementSchema.unwrap() as z.ZodTypeAny;
	if (elementSchema instanceof z.ZodNullable)
		elementSchema = elementSchema.unwrap() as z.ZodTypeAny;
	if (elementSchema instanceof z.ZodArray)
		elementSchema = elementSchema.element as z.ZodTypeAny;

	const nonNullElementSchema = elementSchema.refine(
		(value) => value !== null && value !== undefined,
		'Array mutation elements cannot be null.',
	);
	const valuesSchema = z.union([
		nonNullElementSchema,
		z.array(nonNullElementSchema).min(1),
	]);
	const replacementSchema = z
		.object({ from: nonNullElementSchema, to: nonNullElementSchema })
		.strict();

	return z.union([
		z.object({ append: valuesSchema }).strict(),
		z.object({ prepend: valuesSchema }).strict(),
		z.object({ remove: valuesSchema }).strict(),
		z
			.object({
				replace: z.union([
					replacementSchema,
					z.array(replacementSchema).min(1),
				]),
			})
			.strict(),
		z.object({ addUnique: valuesSchema }).strict(),
	]);
};

const createScalarMutationSchema = (column: AnyColumn) => {
	if (column.dataType === 'boolean')
		return z.object({ toggle: z.literal(true) }).strict();
	if (!column.dataType.startsWith('number')) return;

	const value = z.number().finite();
	return z.union([
		z
			.object({
				decrement: value.optional(),
				divide: value
					.refine((entry) => entry !== 0, 'divide cannot be zero.')
					.optional(),
				increment: value.optional(),
				multiply: value.optional(),
				set: value.optional(),
			})
			.strict()
			.refine(
				(entry) => Object.keys(entry).length > 0,
				'Mutation must not be empty.',
			),
		z.object({ max: value }).strict(),
		z.object({ min: value }).strict(),
	]);
};

const createArrayFilterSchema = (valueSchema: z.ZodTypeAny) => {
	const elementSchema = getArrayElementSchema(valueSchema);
	const elementFilter = createScalarWhereSchema(elementSchema).refine(
		(value) =>
			typeof value === 'object' &&
			value !== null &&
			!Array.isArray(value) &&
			Object.keys(value).some((key) => key !== 'mode'),
		'Array element predicates must be non-empty filter objects.',
	);
	const filter: z.ZodTypeAny = z.lazy(() =>
		z.object({
			containedBy: z.array(elementSchema).optional(),
			equals: valueSchema.optional(),
			has: elementSchema.optional(),
			hasEvery: z.array(elementSchema).optional(),
			hasNone: z.array(elementSchema).optional(),
			hasSome: z.array(elementSchema).optional(),
			isEmpty: z.boolean().optional(),
			length: createComparableFilterSchema(z.number()).optional(),
			not: z.union([valueSchema, filter]).optional(),
			none: elementFilter.optional(),
			some: elementFilter.optional(),
			every: elementFilter.optional(),
		}),
	);

	return z.union([valueSchema, filter]);
};

const createScalarWhereSchema = (columnSchema: z.ZodTypeAny) => {
	const directValue =
		columnSchema instanceof z.ZodOptional
			? columnSchema.unwrap()
			: columnSchema;
	const nullableValue =
		directValue instanceof z.ZodNullable
			? directValue.unwrap()
			: directValue;

	if (nullableValue instanceof z.ZodString)
		return createStringFilterSchema(directValue as z.ZodTypeAny);
	if (
		nullableValue instanceof z.ZodNumber ||
		nullableValue instanceof z.ZodBigInt ||
		nullableValue instanceof z.ZodDate
	)
		return createComparableFilterSchema(directValue as z.ZodTypeAny);
	if (nullableValue instanceof z.ZodBoolean)
		return createBooleanFilterSchema(directValue as z.ZodTypeAny);

	return createDefaultFilterSchema(directValue as z.ZodTypeAny);
};

export const getTableEntry = (registry: TableRegistry, tableName: string) => {
	const entry = registry.get(tableName);
	if (!entry)
		throw new Error(`Missing zod schema entry for table "${tableName}".`);
	return entry;
};

const createSortSchema = (behavior: ZodPluginBehavior | undefined) =>
	z.union([
		z.enum(['asc', 'desc']),
		applyUnknownKeys(
			z.object({
				direction: z.enum(['asc', 'desc']),
				nulls: z.enum(['first', 'last']).optional(),
			}),
			behavior,
		),
	]);

/**
 * Builds the table orderBy schema plus a cursor variant: cursor tokens hold
 * scalar row values only, so the cursor variant rejects relation keys even
 * when unknown keys are stripped.
 */
export const createOrderBySchemas = (
	scalarKeys: string[],
	relations: Record<string, RelationMeta>,
	registry: TableRegistry,
	behavior: ZodPluginBehavior | undefined,
): [orderBy: OrderBySchema, cursorOrderBy: OrderBySchema] => {
	const shape: Record<string, z.ZodTypeAny> = Object.create(null);
	const cursorShape: Record<string, z.ZodTypeAny> = Object.create(null);
	const direction = z.enum(['asc', 'desc']);
	const sort = createSortSchema(behavior);

	for (const key of scalarKeys)
		shape[key] = cursorShape[key] = sort.optional();

	// Targets register later in the same loop, so one relations resolve lazily.
	// `_count` is rejected even when unknown keys are stripped.
	for (const [relationName, relation] of Object.entries(relations)) {
		let target: z.ZodObject | undefined;
		shape[relationName] = (
			relation.isMany
				? z.union([
						applyUnknownKeys(
							z.object({ count: direction }),
							behavior,
						),
						// Deprecated alias, removed in 0.5.0.
						applyUnknownKeys(
							z.object({ _count: direction }),
							behavior,
						),
					])
				: z.lazy(() => {
						if (target) return target;
						const entry = getTableEntry(
							registry,
							relation.tableName,
						);
						const fields = entry.schemas.orderBy.options[0];
						const blocked: Record<string, z.ZodType> = {};
						if (!('count' in entry.columns))
							blocked.count = z.never().optional();
						if (!('_count' in entry.columns))
							blocked._count = z.never().optional();
						return (target = fields.extend(blocked));
					})
		).optional();
		cursorShape[relationName] = z.never().optional();
	}

	const objectSchema = applyUnknownKeys(z.object(shape), behavior);
	const cursorSchema = applyUnknownKeys(z.object(cursorShape), behavior);
	return [
		z.union([objectSchema, z.array(objectSchema)]),
		z.union([cursorSchema, z.array(cursorSchema)]),
	];
};

export const createCursorSchema = (
	shape: Record<string, z.ZodTypeAny>,
	behavior: ZodPluginBehavior | undefined,
) => applyUnknownKeys(z.object(shape).partial(), behavior);

export const createLockSchema = () =>
	z.union([
		z.enum(['share', 'update']),
		z.object({
			mode: z.enum(['keyShare', 'noKeyUpdate', 'share', 'update']),
			noWait: z.boolean().optional(),
			skipLocked: z.boolean().optional(),
			tables: z.array(z.string()).optional(),
		}),
	]);

export const createSelectInputSchema = (
	entry: TableSchemaEntry,
	getQueryArgsSchema: (entry: TableSchemaEntry) => z.ZodObject,
	behavior: ZodPluginBehavior | undefined,
	registry: TableRegistry,
) => {
	const shape: Record<string, z.ZodTypeAny> = Object.create(null);

	for (const key of Object.keys(entry.schemas.select.shape))
		shape[key] = z.boolean().optional();

	for (const [relationName, relation] of Object.entries(entry.relations)) {
		const target = registry.get(relation.tableName);
		if (!target) continue;
		shape[relationName] = z
			.union([z.literal(true), z.lazy(() => getQueryArgsSchema(target))])
			.optional();
	}

	return applyUnknownKeys(z.object(shape), behavior);
};

export const createIncludeInputSchema = (
	entry: TableSchemaEntry,
	getQueryArgsSchema: (entry: TableSchemaEntry) => z.ZodObject,
	behavior: ZodPluginBehavior | undefined,
	registry: TableRegistry,
) => {
	const shape: Record<string, z.ZodTypeAny> = Object.create(null);

	for (const [relationName, relation] of Object.entries(entry.relations)) {
		const target = registry.get(relation.tableName);
		if (!target) continue;
		shape[relationName] = z
			.union([z.literal(true), z.lazy(() => getQueryArgsSchema(target))])
			.optional();
	}

	return applyUnknownKeys(z.object(shape), behavior);
};

export const createWhereSchema = <Schema extends AnySchema>(
	entry: TableSchemaEntry,
	behavior: ZodPluginBehavior | undefined,
	registry: TableRegistry,
	options: ZodPluginOptions<Schema>,
) => {
	const shape: Record<string, z.ZodTypeAny> = Object.create(null);
	const self = z.lazy(() => entry.schemas.where);

	shape.AND = z.union([self, z.array(self)]).optional();
	shape.NOT = z.union([self, z.array(self)]).optional();
	shape.OR = z.union([self, z.array(self)]).optional();

	for (const [columnName, columnSchema] of Object.entries(
		entry.schemas.select.shape,
	)) {
		const column = entry.columns[columnName];
		shape[columnName] =
			getArrayDimensions(column) > 0
				? createArrayFilterSchema(
						columnSchema as z.ZodTypeAny,
					).optional()
				: createScalarWhereSchema(
						columnSchema as z.ZodTypeAny,
					).optional();
	}

	for (const [relationName, relation] of Object.entries(entry.relations)) {
		const target = registry.get(relation.tableName);
		if (!target) continue;
		const targetWhere = z.lazy(() => target.schemas.where);

		shape[relationName] = relation.isMany
			? applyUnknownKeys(
					z.object({
						every: targetWhere.optional(),
						none: targetWhere.optional(),
						some: targetWhere.optional(),
					}),
					behavior,
				).optional()
			: z
					.union([
						z.null(),
						applyUnknownKeys(
							z.object({
								is: z.union([targetWhere, z.null()]).optional(),
								isNot: z
									.union([targetWhere, z.null()])
									.optional(),
							}),
							behavior,
						).refine((value) => 'is' in value || 'isNot' in value),
						// Shorthand: a related where means `is`.
						targetWhere,
					])
					.optional();
	}

	return applySchemaBlock(
		z.object(shape),
		behavior,
		getBlockConfig(
			options,
			entry.tableName as BetterTableKey<Schema>,
			entry.dbName,
			'where',
		),
	);
};

export const createQueryArgsSchema = <Schema extends AnySchema>(
	entry: TableSchemaEntry,
	behavior: ZodPluginBehavior | undefined,
	options: ZodPluginOptions<Schema>,
	getCursorSchema: (entry: TableSchemaEntry) => z.ZodObject,
	getIncludeInputSchema: (entry: TableSchemaEntry) => z.ZodObject,
	getSelectInputSchema: (entry: TableSchemaEntry) => z.ZodObject,
) =>
	applySchemaBlock(
		applyUnknownKeys(
			z.object({
				cursor: getCursorSchema(entry).optional(),
				include: getIncludeInputSchema(entry).optional(),
				lock: createLockSchema().optional(),
				orderBy: entry.schemas.orderBy.optional(),
				select: getSelectInputSchema(entry).optional(),
				skip: z.number().int().optional(),
				take: z.number().int().optional(),
				where: entry.schemas.where.optional(),
			}),
			behavior,
		),
		behavior,
		getBlockConfig(
			options,
			entry.tableName as BetterTableKey<Schema>,
			entry.dbName,
			'query',
		),
	);

export const createPaginationSchema = <Schema extends AnySchema>(
	entry: TableSchemaEntry,
	behavior: ZodPluginBehavior | undefined,
	options: ZodPluginOptions<Schema>,
	getCursorSchema: (entry: TableSchemaEntry) => z.ZodObject,
	getIncludeInputSchema: (entry: TableSchemaEntry) => z.ZodObject,
	getSelectInputSchema: (entry: TableSchemaEntry) => z.ZodObject,
) =>
	applySchemaBlock(
		applyUnknownKeys(
			z.object({
				cursor: getCursorSchema(entry).optional(),
				include: getIncludeInputSchema(entry).optional(),
				limit: z.number().int().optional(),
				page: z.number().int().min(1).optional(),
				perPage: z.number().int().optional(),
				lock: createLockSchema().optional(),
				orderBy: entry.schemas.orderBy.optional(),
				select: getSelectInputSchema(entry).optional(),
				skip: z.number().int().optional(),
				take: z.number().int().optional(),
				where: entry.schemas.where.optional(),
			}),
			behavior,
		),
		behavior,
		getBlockConfig(
			options,
			entry.tableName as BetterTableKey<Schema>,
			entry.dbName,
			'pagination',
		),
	);

export const createSelectResultSchema = (
	entry: TableSchemaEntry,
	registry: TableRegistry,
	behavior: ZodPluginBehavior | undefined,
	kind: 'include' | 'select',
	input: Record<string, unknown>,
): z.ZodTypeAny => {
	const shape: Record<string, z.ZodTypeAny> = Object.create(null);

	if (kind === 'include') {
		const selectShape = entry.schemas.select.shape;
		for (const key of Object.keys(selectShape))
			shape[key] = selectShape[key];
	}

	for (const [key, value] of Object.entries(input)) {
		if (key in entry.schemas.select.shape) {
			if (value === true) shape[key] = entry.schemas.select.shape[key];
			continue;
		}

		const relation = entry.relations[key];
		if (!relation) continue;

		const target = registry.get(relation.tableName);
		if (!target) continue;

		const nestedSchema =
			value === true
				? target.schemas.select
				: createResultSchema(target, registry, behavior, value);

		shape[key] = relation.isMany
			? z.array(nestedSchema)
			: relation.isNullable
				? nestedSchema.nullable()
				: nestedSchema;
	}

	return applyUnknownKeys(z.object(shape), behavior);
};

export const createResultSchema = (
	entry: TableSchemaEntry,
	registry: TableRegistry,
	behavior: ZodPluginBehavior | undefined,
	args: unknown,
) => {
	if (!isPlainRecord(args)) return entry.schemas.select;
	if (isPlainRecord(args.select))
		return createSelectResultSchema(
			entry,
			registry,
			behavior,
			'select',
			args.select,
		);
	if (isPlainRecord(args.include))
		return createSelectResultSchema(
			entry,
			registry,
			behavior,
			'include',
			args.include,
		);

	return entry.schemas.select;
};

export const createOperationMetaShape = () => ({
	comment: z.string().optional(),
	meta: z.unknown().optional(),
	validate: z.boolean().optional(),
});

export const createQueryResultSchema = (
	rowSchema: z.ZodTypeAny,
	mode:
		| 'cursor'
		| 'findFirst'
		| 'findMany'
		| 'findOne'
		| 'findUnique'
		| 'paginate',
) => {
	if (mode === 'findMany') return z.array(rowSchema);
	if (mode === 'paginate')
		return z.object({
			data: z.array(rowSchema),
			pagination: z.object({
				hasNext: z.boolean(),
				hasPrevious: z.boolean(),
				page: z.number(),
				pageCount: z.number(),
				perPage: z.number(),
				total: z.number(),
				type: z.literal('offset'),
			}),
		});
	if (mode === 'cursor')
		return z.object({
			data: z.array(rowSchema),
			pagination: z.object({
				hasNext: z.boolean(),
				hasPrevious: z.boolean(),
				nextCursor: z.custom<Record<string, unknown> | null>(),
				previousCursor: z.custom<Record<string, unknown> | null>(),
				type: z.literal('cursor'),
			}),
		});

	return rowSchema.nullable();
};

const AGGREGATE_OPERATORS = ['avg', 'count', 'max', 'min', 'sum'] as const;

/** Columns an aggregate can read: real columns that the select schema keeps. */
const getAggregateKeys = (entry: TableSchemaEntry) =>
	Object.keys(entry.columns).filter(
		(key) => key in entry.schemas.select.shape,
	);

/** Columns `groupBy()` can group by: those not spelled like an operator. */
const getGroupableKeys = (entry: TableSchemaEntry) =>
	getAggregateKeys(entry).filter(
		(key) => !(AGGREGATE_OPERATORS as readonly string[]).includes(key),
	);

/**
 * An object over `keys` whose values are `value`. A column outside `allowed`
 * is still a known key, so it is rejected even when unknown keys are stripped.
 */
const createColumnMapSchema = (
	entry: TableSchemaEntry,
	allowed: ((column: AnyColumn) => boolean) | undefined,
	value: z.ZodTypeAny,
	behavior: ZodPluginBehavior | undefined,
) => {
	const shape: Record<string, z.ZodTypeAny> = Object.create(null);

	for (const key of getAggregateKeys(entry))
		shape[key] = (
			!allowed || allowed(entry.columns[key] as AnyColumn)
				? value
				: z.never()
		).optional();

	return applyUnknownKeys(z.object(shape), behavior);
};

/** `count`'s selection: `all` for COUNT(*), columns for non-null counts. */
export const createCountSelectionSchema = (
	entry: TableSchemaEntry,
	behavior: ZodPluginBehavior | undefined,
) =>
	createColumnMapSchema(
		entry,
		undefined,
		z.union([z.boolean(), z.literal('distinct')]),
		behavior,
	).extend({ all: z.boolean().optional() });

/** The operators `aggregate()` and `groupBy()` share. */
export const createAggregateOperatorsShape = (
	entry: TableSchemaEntry,
	behavior: ZodPluginBehavior | undefined,
) => {
	const flag = z.boolean();
	const ordered = createColumnMapSchema(
		entry,
		isOrderedColumn,
		flag,
		behavior,
	);
	const numeric = createColumnMapSchema(
		entry,
		isNumericColumn,
		flag,
		behavior,
	);

	return {
		avg: numeric.optional(),
		count: z
			.union([z.boolean(), createCountSelectionSchema(entry, behavior)])
			.optional(),
		max: ordered.optional(),
		min: ordered.optional(),
		sum: numeric.optional(),
	};
};

/** A comparison on an aggregate value: the value, `null`, or an operator object. */
const createAggregateFilterSchema = (
	value: z.ZodTypeAny,
	behavior: ZodPluginBehavior | undefined,
) => {
	const filter: z.ZodTypeAny = z.lazy(() =>
		applyUnknownKeys(
			z.object({
				equals: z.union([value, z.null()]).optional(),
				gt: value.optional(),
				gte: value.optional(),
				in: z.array(value).optional(),
				lt: value.optional(),
				lte: value.optional(),
				not: z.union([value, z.null(), filter]).optional(),
				notIn: z.array(value).optional(),
			}),
			behavior,
		),
	);

	return z.union([value, z.null(), filter]);
};

const isAggregateFilter = (value: unknown) =>
	isPlainRecord(value) &&
	AGGREGATE_OPERATORS.some((operator) => operator in value);

/**
 * `having`: grouped columns take their where filter, aggregates nest by
 * operator, and top-level `count` filters COUNT(*).
 */
export const createHavingSchema = (
	entry: TableSchemaEntry,
	behavior: ZodPluginBehavior | undefined,
) => {
	const number = createAggregateFilterSchema(z.number(), behavior);
	const numeric = createAggregateFilterSchema(
		z.union([z.number(), z.bigint(), z.string()]),
		behavior,
	);
	const shape: Record<string, z.ZodTypeAny> = Object.create(null);
	const self: z.ZodTypeAny = z.lazy(() => having);

	shape.AND = z.union([self, z.array(self)]).optional();
	shape.NOT = z.union([self, z.array(self)]).optional();
	shape.OR = z.union([self, z.array(self)]).optional();
	shape.count = number.optional();

	for (const key of getAggregateKeys(entry)) {
		if (key === 'count' || key === 'AND' || key === 'OR' || key === 'NOT')
			continue;
		const column = entry.columns[key] as AnyColumn;
		const columnSchema = entry.schemas.select.shape[key] as z.ZodTypeAny;
		const unwrapped =
			columnSchema instanceof z.ZodOptional
				? (columnSchema.unwrap() as z.ZodTypeAny)
				: columnSchema;
		const value =
			unwrapped instanceof z.ZodNullable
				? (unwrapped.unwrap() as z.ZodTypeAny)
				: unwrapped;
		const ordered = createAggregateFilterSchema(
			z.union([value, z.number(), z.bigint(), z.string()]),
			behavior,
		);
		const scalar =
			getArrayDimensions(column) > 0
				? createArrayFilterSchema(columnSchema as z.ZodTypeAny)
				: createScalarWhereSchema(columnSchema as z.ZodTypeAny);
		const aggregates = applyUnknownKeys(
			z.object({
				avg: (isNumericColumn(column) ? numeric : z.never()).optional(),
				count: number.optional(),
				max: (isOrderedColumn(column) ? ordered : z.never()).optional(),
				min: (isOrderedColumn(column) ? ordered : z.never()).optional(),
				sum: (isNumericColumn(column) ? numeric : z.never()).optional(),
			}),
			behavior,
		);

		// Validate each part with its own schema when an object mixes grouped
		// field comparisons with comparisons on aggregates of that field.
		const havingAggregates = z
			.custom<Record<string, unknown>>(isAggregateFilter)
			.transform(
				(
					input,
				): {
					aggregate: Record<string, unknown>;
					grouped?: unknown;
				} => {
					const aggregate: Record<string, unknown> =
						Object.create(null);
					let grouped: Record<string, unknown> | undefined;
					for (const name of Object.keys(input))
						if (
							(AGGREGATE_OPERATORS as readonly string[]).includes(
								name,
							)
						)
							aggregate[name] = input[name];
						else
							(grouped ??= Object.create(null) as Record<
								string,
								unknown
							>)[name] = input[name];
					return { aggregate, grouped };
				},
			)
			.pipe(
				z.object({ aggregate: aggregates, grouped: scalar.optional() }),
			)
			.transform(({ aggregate, grouped }) => ({
				...(grouped as object),
				...aggregate,
			}));
		shape[key] = (
			(AGGREGATE_OPERATORS as readonly string[]).includes(key)
				? aggregates
				: z.union([
						havingAggregates,
						z
							.custom((filter) => !isAggregateFilter(filter))
							.pipe(scalar),
					])
		).optional();
	}

	const having = applyUnknownKeys(z.object(shape), behavior);
	return having;
};

/** The sort of `groupBy()`: grouped columns, or an aggregate of a column. */
export const createGroupByOrderBySchema = (
	entry: TableSchemaEntry,
	behavior: ZodPluginBehavior | undefined,
) => {
	const sort = createSortSchema(behavior);
	const shape: Record<string, z.ZodTypeAny> = Object.create(null);
	const numeric = createColumnMapSchema(
		entry,
		isNumericColumn,
		sort,
		behavior,
	);
	const ordered = createColumnMapSchema(
		entry,
		isOrderedColumn,
		sort,
		behavior,
	);

	for (const key of getGroupableKeys(entry)) shape[key] = sort.optional();

	shape.avg = numeric.optional();
	shape.count = z
		.union([sort, createColumnMapSchema(entry, undefined, sort, behavior)])
		.optional();
	shape.max = ordered.optional();
	shape.min = ordered.optional();
	shape.sum = numeric.optional();

	const field = applyUnknownKeys(z.object(shape), behavior);
	return z.union([field, z.array(field)]);
};

/**
 * `aggregate()`'s arguments: the read arguments that narrow the rows, then
 * the operators.
 */
export const createAggregateArgsSchema = (
	entry: TableSchemaEntry,
	behavior: ZodPluginBehavior | undefined,
	getCursorSchema: (entry: TableSchemaEntry) => z.ZodObject,
) =>
	applyUnknownKeys(
		z.object({
			...createAggregateOperatorsShape(entry, behavior),
			cursor: getCursorSchema(entry).optional(),
			orderBy: entry.schemas.orderBy.optional(),
			skip: z.number().int().optional(),
			take: z.number().int().optional(),
			where: entry.schemas.where.optional(),
			...createOperationMetaShape(),
		}),
		behavior,
	);

/**
 * `groupBy()`'s arguments. `by` is required and names one or more groupable
 * columns; `take` and `skip` count groups, so neither can be negative.
 */
export const createGroupByArgsSchema = (
	entry: TableSchemaEntry,
	behavior: ZodPluginBehavior | undefined,
) => {
	const keys = getGroupableKeys(entry);
	const by = keys.length ? z.enum(keys as [string, ...string[]]) : z.never();

	return applyUnknownKeys(
		z.object({
			...createAggregateOperatorsShape(entry, behavior),
			by: z.union([by, z.array(by).min(1)]),
			having: createHavingSchema(entry, behavior).optional(),
			orderBy: createGroupByOrderBySchema(entry, behavior).optional(),
			skip: z.number().int().min(0).optional(),
			take: z.number().int().min(0).optional(),
			where: entry.schemas.where.optional(),
			...createOperationMetaShape(),
		}),
		behavior,
	);
};
