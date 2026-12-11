import type { AnyColumn } from 'drizzle-orm';

const NUMERIC_STRINGS = new Set([
	'string int64',
	'string numeric',
	'string uint64',
	'string unumeric',
]);
const ORDERED_TYPES = new Set([
	'object date',
	'string',
	'string date',
	'string datetime',
	'string enum',
	'string time',
	'string timestamp',
	'string uuid',
]);

export const numericKind = (
	column: AnyColumn,
): 'bigint' | 'number' | 'string' | undefined => {
	if ((column as { dimensions?: number }).dimensions) return;
	const type = column.dataType;
	if (type === 'number' || type.startsWith('number ')) return 'number';
	// SQLite stores BLOB-mode bigint as bytes containing decimal text.
	if (type === 'bigint' || type.startsWith('bigint '))
		return column.columnType === 'SQLiteBigInt' ? undefined : 'bigint';
	if (NUMERIC_STRINGS.has(type)) return 'string';
};

export const isNumericColumn = (column: AnyColumn) =>
	numericKind(column) !== undefined;

export const isOrderedColumn = (column: AnyColumn) =>
	!(column as { dimensions?: number }).dimensions &&
	(ORDERED_TYPES.has(column.dataType) || isNumericColumn(column));
