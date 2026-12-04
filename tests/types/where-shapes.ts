// Type-level assertions; checked by `bunx tsc --noEmit`, never executed.
import type { Database } from 'bun:sqlite';

import { better } from 'better-drizzle';
import { defineRelations } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

const authors = sqliteTable('authors', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const books = sqliteTable('books', {
	id: integer('id').primaryKey(),
	authorId: integer('author_id').notNull(),
	title: text('title').notNull(),
});

const relations = defineRelations({ authors, books }, (r) => ({
	authors: { books: r.many.books() },
	books: {
		author: r.one.authors({ from: r.books.authorId, to: r.authors.id }),
	},
}));

declare const client: Database;
const db = better(drizzle({ client, relations }));

void db.books.findMany({ where: { AND: { title: 'A' } } });
void db.books.findMany({ where: { OR: { title: 'A' } } });
void db.books.findMany({ where: { OR: [] } });
void db.books.findMany({ where: { author: { is: { name: 'Ann' } } } });
void db.books.findMany({ where: { author: { isNot: null } } });
void db.books.findMany({ where: { author: null } });

// The `is` shorthand (`author: { name }`) works at runtime but is left out of
// the types: the extra union costs every client ~20% more type instantiations.
// @ts-expect-error a to-one relation takes is / isNot.
void db.books.findMany({ where: { author: { name: 'Ann' } } });

// @ts-expect-error a to-many relation has no null shorthand.
void db.authors.findMany({ where: { books: null } });

// @ts-expect-error a to-many relation takes some / every / none.
void db.authors.findMany({ where: { books: { title: 'A' } } });
