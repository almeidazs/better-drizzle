import type {
	AnySchema,
	BetterTableKey,
	PluginModelInfo,
} from 'better-drizzle';
import {
	getColumns,
	getTableName,
	is,
	isTable,
	One,
	Relation,
	type TablesRelationalConfig,
} from 'drizzle-orm';
import { z } from 'zod';

import type { ZodPluginOptions } from '../types';
import {
	applySchemaBlock,
	buildRowShape,
	createAggregateArgsSchema,
	createCountSelectionSchema,
	createCursorSchema,
	createGroupByArgsSchema,
	createIncludeInputSchema,
	createOperationMetaShape,
	createOrderBySchemas,
	createPaginationSchema,
	createQueryArgsSchema,
	createQueryResultSchema,
	createResultSchema,
	createSelectInputSchema,
	createWhereSchema,
	getTableEntry,
	type RelationMeta,
	type TableRegistry,
	type TableSchemaEntry,
} from './schema-builder';

export type ZodSchemasRegistry = {
	get(tableName: string): TableSchemaEntry | undefined;
	getAggregateArgsSchema(tableName: string): z.ZodObject;
	getBatchResultSchema(tableName: string, args: unknown): z.ZodTypeAny;
	getCountArgsSchema(tableName: string): z.ZodObject;
	getCreateArgsSchema(tableName: string): z.ZodObject;
	getCreateManyArgsSchema(tableName: string): z.ZodObject;
	getCursorArgsSchema(tableName: string): z.ZodObject;
	getDeleteArgsSchema(tableName: string): z.ZodObject;
	getDeleteManyArgsSchema(tableName: string): z.ZodObject;
	getExistsArgsSchema(tableName: string): z.ZodObject;
	getGroupByArgsSchema(tableName: string): z.ZodObject;
	getPaginationArgsSchema(tableName: string): z.ZodObject;
	getQueryArgsSchema(tableName: string): z.ZodObject;
	getQueryResultSchema(
		tableName: string,
		args: unknown,
		mode:
			| 'cursor'
			| 'findFirst'
			| 'findMany'
			| 'findOne'
			| 'findUnique'
			| 'paginate',
	): z.ZodTypeAny;
	getSingleResultSchema(tableName: string, args: unknown): z.ZodTypeAny;
	getUpdateArgsSchema(tableName: string): z.ZodObject;
	getUpdateEachArgsSchema(tableName: string): z.ZodObject;
	getUpdateManyArgsSchema(tableName: string): z.ZodObject;
	getUpsertArgsSchema(tableName: string): z.ZodObject;
	getUpsertManyArgsSchema(tableName: string): z.ZodObject;
};

/** Models whose `generated` columns are optional in create schemas. */
export type GeneratedModels = Readonly<
	Record<string, Pick<PluginModelInfo, 'generated'>>
>;

export const createZodSchemasRegistry = <Schema extends AnySchema>(
	schema: Schema,
	options: ZodPluginOptions<Schema>,
	models?: GeneratedModels,
): ZodSchemasRegistry => {
	const behavior = options.behavior;
	const relational = schema as unknown as TablesRelationalConfig;
	const registry: TableRegistry = new Map();

	for (const tableName in relational) {
		const tableConfig = relational[tableName];
		const tableValue = tableConfig?.table;
		if (!tableConfig || !isTable(tableValue)) continue;

		const columns = getColumns(tableValue);
		const dbName = getTableName(tableValue);
		const key = tableName as BetterTableKey<Schema>;
		const createShape = buildRowShape(
			columns,
			behavior,
			options,
			key,
			dbName,
			'create',
			models?.[tableName]?.generated,
		);
		const selectShape = buildRowShape(
			columns,
			behavior,
			options,
			key,
			dbName,
			'select',
		);
		const updateShape = buildRowShape(
			columns,
			behavior,
			options,
			key,
			dbName,
			'update',
		);
		const createSchema = applySchemaBlock(
			z.object(createShape),
			behavior,
			options.schemas?.[key]?.create ??
				options.schemas?.[dbName as BetterTableKey<Schema>]?.create,
		);
		const updateSchema = applySchemaBlock(
			z.object(updateShape),
			behavior,
			options.schemas?.[key]?.update ??
				options.schemas?.[dbName as BetterTableKey<Schema>]?.update ?? {
					partial: true,
				},
		);
		const selectSchema = applySchemaBlock(
			z.object(selectShape),
			behavior,
			options.schemas?.[key]?.select ??
				options.schemas?.[dbName as BetterTableKey<Schema>]?.select,
		);
		const upsertSchema = applySchemaBlock(
			z.object({
				create: createSchema,
				update: updateSchema,
				where: z.lazy(
					() => registry.get(tableName)?.schemas.where ?? z.unknown(),
				),
			}),
			behavior,
			options.schemas?.[key]?.upsert ??
				options.schemas?.[dbName as BetterTableKey<Schema>]?.upsert,
		);
		const relationMeta = Object.create(null) as Record<
			string,
			RelationMeta
		>;

		for (const relationName in tableConfig.relations) {
			const relation = tableConfig.relations[relationName];
			if (!is(relation, Relation)) continue;

			relationMeta[relationName] = {
				isMany: relation.relationType === 'many',
				isNullable: is(relation, One)
					? relation.optional !== false
					: false,
				tableName: relation.targetTableName,
			};
		}

		const [orderBy, cursorOrderBy] = createOrderBySchemas(
			Object.keys(selectShape),
			relationMeta,
			registry,
			behavior,
		);

		registry.set(tableName, {
			columns,
			cursorOrderBySchema: cursorOrderBy,
			dbName: dbName,
			queryInputSchema: z.object({}),
			relations: relationMeta,
			schemas: {
				create: createSchema,
				orderBy,
				pagination: z.object({}),
				query: z.object({}),
				select: selectSchema,
				update: updateSchema,
				upsert: upsertSchema,
				where: z.object({}),
			},
			selectInputSchema: z.object({}),
			table: tableValue,
			tableName,
		});
	}

	const getEntry = (tableName: string) => getTableEntry(registry, tableName);

	const getCursorInputSchema = (entry: TableSchemaEntry) =>
		createCursorSchema(entry.schemas.select.shape, behavior);

	// Nested relation stages run as separate queries and cannot hold a row lock.
	const getNestedQuerySchema = (entry: TableSchemaEntry) => {
		const schema = getQuerySchema(entry);
		return 'lock' in schema.shape ? schema.omit({ lock: true }) : schema;
	};

	const getSelectSchema = (entry: TableSchemaEntry) =>
		createSelectInputSchema(
			entry,
			getNestedQuerySchema,
			behavior,
			registry,
		);

	const getIncludeSchema = (entry: TableSchemaEntry) =>
		createIncludeInputSchema(
			entry,
			getNestedQuerySchema,
			behavior,
			registry,
		);

	const getQuerySchema = (entry: TableSchemaEntry) =>
		createQueryArgsSchema(
			entry,
			behavior,
			options,
			getCursorInputSchema,
			getIncludeSchema,
			getSelectSchema,
		);

	for (const entry of registry.values()) {
		entry.selectInputSchema = getSelectSchema(entry);
		entry.schemas.where = createWhereSchema(
			entry,
			behavior,
			registry,
			options,
		);
		entry.queryInputSchema = getQuerySchema(entry);
		entry.schemas.query = entry.queryInputSchema;
		entry.schemas.pagination = createPaginationSchema(
			entry,
			behavior,
			options,
			getCursorInputSchema,
			getIncludeSchema,
			getSelectSchema,
		);
	}

	const getQueryArgsWithMetaSchema = (entry: TableSchemaEntry) =>
		entry.queryInputSchema.extend(createOperationMetaShape());

	const getPaginationArgsWithMetaSchema = (entry: TableSchemaEntry) =>
		entry.schemas.pagination.extend(createOperationMetaShape());

	const getCursorArgsWithMetaSchema = (entry: TableSchemaEntry) =>
		z.object({
			after: getCursorInputSchema(entry).nullable().optional(),
			before: getCursorInputSchema(entry).nullable().optional(),
			include: getIncludeSchema(entry).optional(),
			limit: z.number().int().optional(),
			lock: zodLockSchema.optional(),
			orderBy: entry.cursorOrderBySchema.optional(),
			select: getSelectSchema(entry).optional(),
			skip: z.number().int().optional(),
			take: z.number().int().optional(),
			where: entry.schemas.where.optional(),
			...createOperationMetaShape(),
		});

	const getExistsArgsWithMetaSchema = (entry: TableSchemaEntry) =>
		z.object({
			cursor: getCursorInputSchema(entry).optional(),
			where: entry.schemas.where.optional(),
			...createOperationMetaShape(),
		});

	// The having and sort schemas are recursive, so build them once per table.
	const aggregateArgs = new Map<string, z.ZodObject>();
	const groupByArgs = new Map<string, z.ZodObject>();

	const getSingleResultSchema = (tableName: string, args: unknown) =>
		createResultSchema(getEntry(tableName), registry, behavior, args);

	return {
		get(tableName) {
			return registry.get(tableName);
		},
		getAggregateArgsSchema(tableName) {
			let schema = aggregateArgs.get(tableName);
			if (!schema)
				aggregateArgs.set(
					tableName,
					(schema = createAggregateArgsSchema(
						getEntry(tableName),
						behavior,
						getCursorInputSchema,
					)),
				);
			return schema;
		},
		getBatchResultSchema(tableName, args) {
			const rowSchema = getSingleResultSchema(tableName, args);
			return z.object({
				count: z.number().int(),
				data: z.array(rowSchema).optional(),
			});
		},
		getCountArgsSchema(tableName) {
			const entry = getEntry(tableName);
			return getExistsArgsWithMetaSchema(entry).extend({
				select: createCountSelectionSchema(entry, behavior).optional(),
			});
		},
		getCreateArgsSchema(tableName) {
			const entry = getEntry(tableName);
			return z.object({
				data: entry.schemas.create,
				include: getIncludeSchema(entry).optional(),
				meta: z.unknown().optional(),
				select: getSelectSchema(entry).optional(),
				skipDuplicates: createSkipDuplicatesSchema(entry).optional(),
				validate: z.boolean().optional(),
			});
		},
		getCreateManyArgsSchema(tableName) {
			const entry = getEntry(tableName);
			return z.object({
				batchSize: z.number().int().positive().optional(),
				data: z.array(entry.schemas.create),
				include: getIncludeSchema(entry).optional(),
				meta: z.unknown().optional(),
				select: getSelectSchema(entry).optional(),
				skipDuplicates: createSkipDuplicatesSchema(entry).optional(),
				validate: z.boolean().optional(),
			});
		},
		getCursorArgsSchema(tableName) {
			return getCursorArgsWithMetaSchema(getEntry(tableName));
		},
		getDeleteArgsSchema(tableName) {
			const entry = getEntry(tableName);
			return z.object({
				include: getIncludeSchema(entry).optional(),
				meta: z.unknown().optional(),
				select: getSelectSchema(entry).optional(),
				validate: z.boolean().optional(),
				where: entry.schemas.where,
			});
		},
		getDeleteManyArgsSchema(tableName) {
			const entry = getEntry(tableName);
			return z.object({
				meta: z.unknown().optional(),
				select: getSelectSchema(entry).optional(),
				validate: z.boolean().optional(),
				where: entry.schemas.where.optional(),
			});
		},
		getExistsArgsSchema(tableName) {
			return getExistsArgsWithMetaSchema(getEntry(tableName));
		},
		getGroupByArgsSchema(tableName) {
			let schema = groupByArgs.get(tableName);
			if (!schema)
				groupByArgs.set(
					tableName,
					(schema = createGroupByArgsSchema(
						getEntry(tableName),
						behavior,
					)),
				);
			return schema;
		},
		getPaginationArgsSchema(tableName) {
			return getPaginationArgsWithMetaSchema(getEntry(tableName));
		},
		getQueryArgsSchema(tableName) {
			return getQueryArgsWithMetaSchema(getEntry(tableName));
		},
		getQueryResultSchema(tableName, args, mode) {
			return createQueryResultSchema(
				getSingleResultSchema(tableName, args),
				mode,
			);
		},
		getSingleResultSchema(tableName, args) {
			return getSingleResultSchema(tableName, args);
		},
		getUpdateArgsSchema(tableName) {
			const entry = getEntry(tableName);
			return z.object({
				data: entry.schemas.update,
				include: getIncludeSchema(entry).optional(),
				meta: z.unknown().optional(),
				select: getSelectSchema(entry).optional(),
				validate: z.boolean().optional(),
				where: entry.schemas.where.optional(),
			});
		},
		getUpdateEachArgsSchema(tableName) {
			const entry = getEntry(tableName);
			return z.object({
				by: z.enum(Object.keys(entry.columns) as [string, ...string[]]),
				data: z.array(entry.schemas.update),
				meta: z.unknown().optional(),
				onEmpty: z.enum(['ignore', 'throw']).optional(),
				select: getSelectSchema(entry).optional(),
				update: entry.schemas.update.optional(),
				validate: z.boolean().optional(),
				where: entry.schemas.where.optional(),
			});
		},
		getUpdateManyArgsSchema(tableName) {
			return this.getUpdateArgsSchema(tableName);
		},
		getUpsertArgsSchema(tableName) {
			const entry = getEntry(tableName);
			return z.object({
				create: entry.schemas.create,
				include: getIncludeSchema(entry).optional(),
				meta: z.unknown().optional(),
				select: getSelectSchema(entry).optional(),
				update: entry.schemas.update,
				validate: z.boolean().optional(),
				where: entry.schemas.where,
			});
		},
		getUpsertManyArgsSchema(tableName) {
			const entry = getEntry(tableName);
			const column = z.enum(
				Object.keys(entry.columns) as [string, ...string[]],
			);
			const columns = z.array(column).min(1);
			return z.object({
				batchSize: z.number().int().positive().optional(),
				data: z.array(entry.schemas.create),
				meta: z.unknown().optional(),
				select: getSelectSchema(entry).optional(),
				target: z.union([column, columns]),
				update: z.union([
					entry.schemas.update,
					z.literal('all'),
					columns,
					z.custom((value) => typeof value === 'function'),
				]),
				validate: z.boolean().optional(),
				where: z.unknown().optional(),
			});
		},
	};
};

const zodLockSchema = z.union([
	z.enum(['share', 'update']),
	z.object({
		mode: z.enum(['keyShare', 'noKeyUpdate', 'share', 'update']),
		noWait: z.boolean().optional(),
		skipLocked: z.boolean().optional(),
		tables: z.array(z.string()).optional(),
	}),
]);

const createSkipDuplicatesSchema = (entry: TableSchemaEntry) =>
	z.union([
		z.boolean(),
		z.array(z.enum(Object.keys(entry.columns) as [string, ...string[]])),
	]);
