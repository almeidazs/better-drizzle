import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';

import { better } from '../../../src';
import { defineMatrix, type MatrixContext, type MatrixRaw } from './cases';
import {
	TABLES,
	createPgSchema,
	pgDdl,
	seedDatabase,
	type MatrixSchema,
} from './schema';

const PREFIX = 'better_drizzle_matrix_';
const { relations, schema } = createPgSchema(PREFIX);
const tableList = TABLES.map((table) => `${PREFIX}${table}`).join(', ');

let client: PGlite | undefined;

defineMatrix('PGlite', {
	async setup() {
		client = new PGlite();
		for (const statement of pgDdl(PREFIX)) await client.exec(statement);
	},
	async reset(): Promise<MatrixContext> {
		const connection = client as PGlite;
		await connection.exec(`TRUNCATE ${tableList} RESTART IDENTITY CASCADE`);
		const raw = drizzle({ client: connection, relations });
		await seedDatabase(raw, schema);
		const typedRaw = raw as unknown as MatrixRaw;
		return {
			db: better(typedRaw),
			dialect: 'pg',
			make: (options) => better(typedRaw, options),
			raw: typedRaw,
			rawWithoutRelations: () => drizzle({ client: connection }),
			schema: schema as unknown as MatrixSchema,
		};
	},
	async teardown() {
		await client?.close();
		client = undefined;
	},
});
