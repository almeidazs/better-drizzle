import { SQL, type SQLWrapper, sql } from 'drizzle-orm';

import type {
	AnyPlugin,
	AnySchema,
	BetterClientHooks,
	BetterClientOptions,
	BetterDrizzleClient,
	BetterRootClient,
	BetterDrizzleTransactionClient,
	BetterMeta,
	BetterTableKey,
	RawExecutionResult,
	RawOptions,
	RawSql,
	RuntimeClientExtensionFactory,
	RuntimeContext,
	TransactionOptions,
	TransactionRetryReason,
	TransactionRuntime,
	TransactionUnsupportedOptionsBehavior,
} from '../../types';
import { BetterDrizzleTransactionRollbackError } from '../../types';
import {
	BetterDrizzleError,
	BetterDrizzleErrorCode,
	type DatabaseDriver,
	getDatabaseErrorInfo,
} from '../errors';
import {
	createDerivedRuntimeContext,
	createRuntimeContext,
	getMeta,
	mergeMeta,
} from './context';
import { createModelDelegate } from './delegate';
import { warnWithoutTransaction } from './driver';
import {
	applyClientExtensions,
	applyModelExtensions,
	initializePlugins,
	runPluginRawHooks,
	runPluginTransactionHooks,
} from './plugins';
import { applySession, needsSession, runSessionSql, withScope } from './scopes';

class TransactionRollbackSignal {
	reason?: unknown;

	constructor(reason?: unknown) {
		this.reason = reason;
	}
}

const isRollbackSignal = (error: unknown): error is TransactionRollbackSignal =>
	error instanceof TransactionRollbackSignal;

const normalizeRollbackReason = (reason?: unknown) =>
	new BetterDrizzleTransactionRollbackError(reason);

const getUnsupportedBehavior = <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
): TransactionUnsupportedOptionsBehavior =>
	context.options.transaction?.unsupportedOptions ?? 'warn';

const handleUnsupportedTransactionOption = <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	option: string,
) => {
	const behavior = getUnsupportedBehavior(context);
	const message = `Transaction option "${option}" is not supported for dialect "${context.dialect}".`;

	if (behavior === 'ignore') return;
	if (behavior === 'throw')
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.TransactionUnsupportedOption,
			dialect: context.dialect,
			message,
			details: { option },
		});
	console.warn(message);
};

const getRawUnsupportedBehavior = <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
) => context.options.raw?.unsupportedOptions ?? 'warn';

const handleUnsupportedRawOption = <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	option: string,
) => {
	const behavior = getRawUnsupportedBehavior(context);
	const message = `Raw option "${option}" is not supported for dialect "${context.dialect}".`;

	if (behavior === 'ignore') return;
	if (behavior === 'throw')
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.RawUnsupportedOption,
			dialect: context.dialect,
			message,
			details: { option },
		});
	console.warn(message);
};

const normalizeIsolationLevel = (
	level: TransactionOptions['isolationLevel'],
) => {
	if (level === 'readUncommitted') return 'read uncommitted';
	if (level === 'readCommitted') return 'read committed';
	if (level === 'repeatableRead') return 'repeatable read';
	if (level === 'serializable') return 'serializable';
	return undefined;
};

const getDrizzleTransactionConfig = <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	options: TransactionOptions,
) => {
	const config = Object.create(null) as Record<string, unknown>;
	const isolationLevel = normalizeIsolationLevel(options.isolationLevel);

	if (options.isolationLevel) {
		if (context.dialect === 'sqlite')
			handleUnsupportedTransactionOption(context, 'isolationLevel');
		else if (isolationLevel) config.isolationLevel = isolationLevel;
	}

	if (options.readOnly !== undefined) {
		if (context.dialect === 'sqlite')
			handleUnsupportedTransactionOption(context, 'readOnly');
		else config.accessMode = options.readOnly ? 'read only' : 'read write';
	}

	if (options.comment) handleUnsupportedTransactionOption(context, 'comment');

	return Object.keys(config).length ? config : undefined;
};

const createAbortError = (
	reason: string,
	code:
		| BetterDrizzleErrorCode.TransactionAborted
		| BetterDrizzleErrorCode.TransactionTimeout
		| BetterDrizzleErrorCode.RawAborted
		| BetterDrizzleErrorCode.RawTimeout,
	driver?: DatabaseDriver,
) => {
	const error = new BetterDrizzleError({
		code,
		driver,
		message: reason,
	});
	error.name = 'AbortError';
	return error;
};

const isSqlWrapper = (value: unknown): value is RawSql =>
	value instanceof SQL ||
	(typeof value === 'object' &&
		value !== null &&
		'getSQL' in value &&
		typeof (value as { getSQL?: unknown }).getSQL === 'function');

const toSqlText = (query: SQL) => {
	const built = query.toQuery({
		escapeName(name) {
			return name;
		},
		escapeParam(index, _value) {
			return `$${index + 1}`;
		},
		escapeString(value) {
			return value;
		},
		inlineParams: false,
		paramStartIndex: { value: 0 },
	});

	return built.sql;
};

const withSqlComment = <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	query: SQL,
	comment: string | undefined,
) => {
	if (!comment) return query;
	if (context.dialect !== 'pg') {
		handleUnsupportedRawOption(context, 'comment');
		return query;
	}

	const sanitized = comment.replaceAll('*/', '* /');
	return sql.join([sql.raw(`/* ${sanitized} */ `), query]);
};

const runCallbacks = async (
	callbacks: Array<() => unknown | Promise<unknown>>,
) => {
	let failed = false;
	let firstError: unknown;
	for (const callback of callbacks)
		try {
			await callback();
		} catch (error) {
			if (!failed) firstError = error;
			failed = true;
		}
	if (failed) throw firstError;
};

const getRetryReason = (error: unknown): TransactionRetryReason | null => {
	// Reads the driver error behind DrizzleQueryError / BetterDrizzleError.
	const info = getDatabaseErrorInfo(error);
	const code = `${info.code ?? info.errno ?? ''}`.toLowerCase();
	const message = info.message.toLowerCase();

	if (code === '40p01' || code === '1213' || message.includes('deadlock'))
		return 'deadlock';

	if (code === '40001' || message.includes('serialization failure'))
		return 'serializationFailure';

	if (
		code === 'econnreset' ||
		code === 'econnrefused' ||
		code === '08006' ||
		code === '57p01' ||
		message.includes('connection')
	)
		return 'connectionError';

	return null;
};

const shouldRetryTransaction = (
	error: unknown,
	options: TransactionOptions | undefined,
	attempt: number,
) => {
	const retries = options?.retries;
	if (!retries || retries.attempts <= 1 || attempt >= retries.attempts)
		return false;

	const reason = getRetryReason(error);
	if (!reason) return false;

	const allowed = retries.on ?? [
		'deadlock',
		'serializationFailure',
		'connectionError',
	];

	return allowed.includes(reason);
};

const delayRetry = async (
	options: TransactionOptions | undefined,
	attempt: number,
) => {
	const delay = options?.retries?.delayMs;
	const ms =
		typeof delay === 'function'
			? delay(attempt)
			: typeof delay === 'number'
				? delay
				: 0;

	if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
};

const createLifecyclePayload = <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	client: BetterDrizzleTransactionClient<Schema, Meta, Plugins>,
	options: TransactionOptions & { meta?: Meta },
) => {
	const transaction = context.transaction;
	if (!transaction)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.TransactionLifecycleStateMissing,
			message:
				'Transaction lifecycle payload requires transaction state.',
		});

	const registerAfterCommit = (
		callback: () => unknown | Promise<unknown>,
	) => {
		transaction.afterCommit.push(callback);
	};
	const registerAfterRollback = (
		callback: () => unknown | Promise<unknown>,
	) => {
		transaction.afterRollback.push(callback);
	};

	return {
		afterCommit: registerAfterCommit,
		afterRollback: registerAfterRollback,
		attempt: transaction.attempt,
		client,
		comment: transaction.comment,
		db: context.db,
		dialect: context.dialect,
		depth: transaction.depth,
		isInTransaction: true as const,
		meta: getMeta(context, { meta: options.meta }),
		models: context.models,
		name: transaction.name,
		options: context.options,
		schema: context.fullSchema,
		transactionContext: transaction.context,
		transactionOptions: options,
	};
};

const runClientTransactionHook = async <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	hookName: keyof BetterClientHooks<Schema, Meta, Plugins>,
	payload: Record<string, unknown>,
) => {
	const hook = context.options.hooks?.[hookName];
	if (!hook) return;

	await (hook as (ctx: Record<string, unknown>) => unknown)(payload);
};

const runTransactionHooks = async <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	hookName:
		| 'afterTransactionCommit'
		| 'afterTransactionRollback'
		| 'beforeTransaction'
		| 'onTransactionError',
	payload: Record<string, unknown>,
) => {
	if (hookName === 'beforeTransaction') {
		await runClientTransactionHook(context, hookName, payload);
		await runPluginTransactionHooks(context, hookName, payload);
		return;
	}
	let failed = false;
	let firstError: unknown;
	try {
		await runClientTransactionHook(context, hookName, payload);
	} catch (error) {
		failed = true;
		firstError = error;
	}
	try {
		await runPluginTransactionHooks(context, hookName, payload);
	} catch (error) {
		if (!failed) throw error;
	}
	if (failed) throw firstError;
};

const runRawHooks = async <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	hookName: 'afterRaw' | 'beforeRaw' | 'onRawError',
	payload: Record<string, unknown>,
) => {
	const hook = context.options.hooks?.[hookName];
	let failed = false;
	let firstError: unknown;
	try {
		if (hook)
			await (hook as (ctx: Record<string, unknown>) => unknown)(payload);
	} catch (error) {
		if (hookName !== 'afterRaw') throw error;
		failed = true;
		firstError = error;
	}
	try {
		await runPluginRawHooks(context, hookName, payload);
	} catch (error) {
		if (!failed) throw error;
	}
	if (failed) throw firstError;
};

const mergeTransactionQueues = (
	parent: TransactionRuntime,
	child: TransactionRuntime,
) => {
	parent.afterCommit.push(...child.afterCommit);
	parent.afterRollback.push(...child.afterRollback);
	// A released savepoint keeps its session settings.
	parent.sessionScopes = child.sessionScopes;
};

const finishTransactionCommit = async <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	state: TransactionRuntime,
	payload: Record<string, unknown>,
) => {
	let failed = false;
	let firstError: unknown;
	try {
		await runTransactionHooks(context, 'afterTransactionCommit', payload);
	} catch (error) {
		failed = true;
		firstError = error;
	}
	try {
		if (state.parent) mergeTransactionQueues(state.parent, state);
		else await runCallbacks(state.afterCommit);
	} catch (error) {
		if (!failed) throw error;
	}
	if (failed) throw firstError;
};

const bindAbortSignals = (transaction: TransactionRuntime) => {
	const cleanups: Array<() => void> = [];
	const options = transaction.options;
	const abort = (error: unknown) => {
		transaction.abortError = error;
	};

	if (options.timeoutMs !== undefined) {
		if (options.timeoutMs <= 0)
			abort(
				createAbortError(
					'Transaction timed out.',
					BetterDrizzleErrorCode.TransactionTimeout,
				),
			);
		else {
			const timer = setTimeout(
				() =>
					abort(
						createAbortError(
							'Transaction timed out.',
							BetterDrizzleErrorCode.TransactionTimeout,
						),
					),
				options.timeoutMs,
			);
			cleanups.push(() => clearTimeout(timer));
		}
	}

	if (options.signal) {
		if (options.signal.aborted)
			abort(
				options.signal.reason
					? BetterDrizzleError.from(options.signal.reason, {
							code: BetterDrizzleErrorCode.TransactionAborted,
						})
					: createAbortError(
							'Transaction aborted.',
							BetterDrizzleErrorCode.TransactionAborted,
						),
			);
		else {
			const onAbort = () =>
				abort(
					options.signal?.reason
						? BetterDrizzleError.from(options.signal.reason, {
								code: BetterDrizzleErrorCode.TransactionAborted,
							})
						: createAbortError(
								'Transaction aborted.',
								BetterDrizzleErrorCode.TransactionAborted,
							),
				);

			options.signal.addEventListener('abort', onAbort, { once: true });
			cleanups.push(() =>
				options.signal?.removeEventListener('abort', onAbort),
			);
		}
	}

	return () => {
		for (const cleanup of cleanups) cleanup();
	};
};

const createTransactionState = (
	parent: TransactionRuntime | null,
	options: TransactionOptions | undefined,
	attempt: number,
): TransactionRuntime => ({
	abortError: undefined,
	afterCommit: [],
	afterRollback: [],
	attempt,
	comment: options?.comment,
	context:
		parent?.context || options?.context
			? Object.assign(
					Object.create(null),
					parent?.context,
					options?.context,
				)
			: undefined,
	depth: (parent?.depth ?? 0) + 1,
	name: options?.name,
	options: options ?? {},
	parent: parent ?? undefined,
	sessionScopes: parent?.sessionScopes,
});

const getSqliteSavepointName = (transaction: TransactionRuntime) =>
	`better_drizzle_sp_${transaction.depth}_${transaction.attempt}`;

// Root transactions share a connection. A parent can own one active savepoint.
const sqliteTransactions = new WeakMap<object, Promise<void>>();

const reserveSqliteTransaction = (key: object, nested: boolean) => {
	const previous = sqliteTransactions.get(key);
	if (nested && previous)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.InvalidArgs,
			message:
				'SQLite sibling transactions cannot run concurrently. Await each nested transaction before starting the next.',
			operation: 'transaction',
		});
	let resolve!: () => void;
	const done = new Promise<void>((release) => {
		resolve = release;
	});
	sqliteTransactions.set(key, done);
	let released = false;
	return {
		previous,
		release() {
			if (released) return;
			released = true;
			if (sqliteTransactions.get(key) === done)
				sqliteTransactions.delete(key);
			resolve();
		},
	};
};

const getSqliteConnection = (db: object) =>
	(db as { $client?: object }).$client ?? db;

const noReservation = {
	previous: undefined,
	release() {},
};

const assertRawAllowed = <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	options: RawOptions<unknown, unknown, Meta>,
	unsafe: boolean,
) => {
	const rawOptions = context.options.raw;

	if (rawOptions?.enabled === false)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.RawDisabled,
			message: 'Raw SQL is disabled for this Better Drizzle client.',
		});
	if (unsafe && rawOptions?.allowUnsafe !== true)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.RawUnsafeDisabled,
			message:
				'Unsafe raw SQL is disabled. Set raw.allowUnsafe = true to enable `$rawUnsafe()`.',
		});
	if (rawOptions?.requireComment && !options.comment)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.RawCommentRequired,
			message: 'Raw SQL requires `options.comment`.',
		});
};

const withAbortGuard = async <T>(
	options: RawOptions<unknown, unknown, unknown>,
	operation: () => Promise<T> | T,
) => {
	const aborted = () =>
		options.signal?.aborted
			? (options.signal.reason ??
				createAbortError(
					'Raw query aborted.',
					BetterDrizzleErrorCode.RawAborted,
				))
			: undefined;
	const initialAbort = aborted();
	if (initialAbort)
		throw BetterDrizzleError.from(initialAbort, {
			code: BetterDrizzleErrorCode.RawAborted,
		});

	if (options.timeoutMs !== undefined && options.timeoutMs <= 0)
		throw createAbortError(
			'Raw query timed out.',
			BetterDrizzleErrorCode.RawTimeout,
		);

	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const promise = Promise.resolve().then(operation);
		const races: Array<Promise<T>> = [promise];

		if (options.timeoutMs !== undefined)
			races.push(
				new Promise<T>((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								createAbortError(
									'Raw query timed out.',
									BetterDrizzleErrorCode.RawTimeout,
								),
							),
						options.timeoutMs,
					);
				}),
			);

		if (options.signal)
			races.push(
				new Promise<T>((_, reject) => {
					const onAbort = () =>
						reject(
							options.signal?.reason ??
								createAbortError(
									'Raw query aborted.',
									BetterDrizzleErrorCode.RawAborted,
								),
						);

					options.signal?.addEventListener('abort', onAbort, {
						once: true,
					});
				}),
			);

		const result = await Promise.race(races);
		const finalAbort = aborted();
		if (finalAbort)
			throw BetterDrizzleError.from(finalAbort, {
				code: BetterDrizzleErrorCode.RawAborted,
			});
		return result;
	} finally {
		if (timer) clearTimeout(timer);
	}
};

/**
 * Reads the rows out of a raw `db.execute()` result. Drivers return an array
 * of rows (postgres-js, bun-sql), `{ rows }` (node-postgres, pglite, neon), or
 * a `[rows, fields]` tuple (mysql2). Unknown shapes pass through unchanged.
 */
const getRawRows = (result: unknown, dialect: string): unknown[] => {
	if (Array.isArray(result))
		return dialect === 'mysql' && Array.isArray(result[0])
			? result[0]
			: result;
	const rows = (result as { rows?: unknown } | null | undefined)?.rows;
	if (Array.isArray(rows)) return rows;
	return (result ?? []) as unknown[];
};

const executeRawQuery = async <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
	Result,
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	action: 'raw' | 'executeRaw' | 'rawUnsafe',
	queryInput: RawSql,
	options: RawOptions<unknown, unknown, Meta> | undefined,
	executor: (query: SQL) => Promise<Result> | Result,
) => {
	const rawOptions = {
		...options,
		timeoutMs: options?.timeoutMs ?? context.options.raw?.timeoutMs,
	} satisfies RawOptions<unknown, unknown, Meta>;
	const query = withSqlComment(
		context,
		queryInput instanceof SQL ? queryInput : queryInput.getSQL(),
		rawOptions.comment,
	);
	const buildPayload = (result: Result | undefined, error?: unknown) => {
		const registerAfterCommit = (
			callback: () => unknown | Promise<unknown>,
		) => {
			if (!context.transaction)
				throw new BetterDrizzleError({
					code: BetterDrizzleErrorCode.AfterCommitOutsideTransaction,
					message:
						'afterCommit() can only be used inside a transaction.',
				});

			context.transaction.afterCommit.push(callback);
		};
		const registerAfterRollback = (
			callback: () => unknown | Promise<unknown>,
		) => {
			if (!context.transaction)
				throw new BetterDrizzleError({
					code: BetterDrizzleErrorCode.AfterRollbackOutsideTransaction,
					message:
						'afterRollback() can only be used inside a transaction.',
				});

			context.transaction.afterRollback.push(callback);
		};

		return {
			action,
			afterCommit: registerAfterCommit,
			afterRollback: registerAfterRollback,
			comment: rawOptions.comment,
			db: context.db,
			dialect: context.dialect,
			error,
			isInTransaction: Boolean(context.transaction),
			map: rawOptions.map,
			meta: getMeta(context, rawOptions),
			name: rawOptions.name,
			options: context.options,
			query: toSqlText(query),
			rawOptions,
			result,
			schema: context.fullSchema,
			scopes: context.scopes,
			signal: rawOptions.signal,
			sql: query,
			timeoutMs: rawOptions.timeoutMs,
			transaction: context.transaction ? context.client : null,
			transactionContext: context.transaction?.context,
		};
	};

	await runRawHooks(context, 'beforeRaw', buildPayload(undefined));
	try {
		const result = await runSessionSql(context, () =>
			withAbortGuard(rawOptions, () => executor(query)),
		);
		await runRawHooks(context, 'afterRaw', buildPayload(result));
		return result;
	} catch (error) {
		const normalized = BetterDrizzleError.from(error, {
			code: BetterDrizzleError.is(error)
				? error.code
				: BetterDrizzleErrorCode.OperationError,
			operation: action,
		});
		await runRawHooks(
			context,
			'onRawError',
			buildPayload(undefined, normalized),
		);
		throw normalized;
	}
};

// A standalone raw call of a `rawSession` scope runs inside a transaction
// that applies the session statements first.
const runRawInSession = (
	client: Record<string, unknown>,
	method: '$executeRaw' | '$raw' | '$rawUnsafe',
	args: unknown[],
) =>
	(
		client.transaction as (
			callback: (tx: Record<string, unknown>) => unknown,
		) => Promise<never>
	)((tx) => (tx[method] as (...values: unknown[]) => unknown)(...args));

type BoundClient<
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
> =
	| BetterDrizzleClient<Schema, Meta, Plugins>
	| BetterDrizzleTransactionClient<Schema, Meta, Plugins>;

const assertClientExtensionKeys = (
	target: Record<string, unknown>,
	extension: Record<string, unknown>,
) => {
	for (const key in extension)
		if (key in target)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.PluginExtensionConflict,
				message: `Client extension cannot override "${key}".`,
				details: {
					key,
					scope: 'client',
				},
			});
};

const applyRuntimeClientExtensions = <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	client: BoundClient<Schema, Meta, Plugins>,
) => {
	for (const extend of context.clientExtensions) {
		const extension = extend(client as Record<string, unknown>);
		if (!extension) continue;
		assertClientExtensionKeys(client as Record<string, unknown>, extension);
		Object.assign(client as Record<string, unknown>, extension);
	}
};

const isTemplateStringsArray = (
	value: unknown,
): value is TemplateStringsArray =>
	Array.isArray(value) &&
	'raw' in value &&
	Array.isArray((value as TemplateStringsArray).raw);

const runBetterTransaction = async <
	Schema extends AnySchema,
	Meta,
	Plugins extends readonly AnyPlugin[],
	T,
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
	callback: (
		tx: BetterDrizzleTransactionClient<Schema, Meta, Plugins>,
	) => Promise<T> | T,
	options: TransactionOptions & { meta?: Meta } = {},
): Promise<T> => {
	const transactionRunner = context.db.transaction;
	// A nested libsql transaction runs its savepoints on the open transaction.
	const usesStatements =
		context.dialect === 'sqlite' &&
		(!context.driver.libsql ||
			!context.driver.transactions ||
			context.transaction !== null);
	if (
		usesStatements
			? typeof context.db.run !== 'function'
			: typeof transactionRunner !== 'function'
	)
		throw new BetterDrizzleError({
			code: BetterDrizzleErrorCode.TransactionsUnsupported,
			message:
				'The provided Drizzle client does not support transactions.',
		});

	let attempt = 0;

	while (true) {
		attempt += 1;
		let attemptContext: RuntimeContext<Schema, Meta, Plugins> | null = null;
		let attemptClient: BetterDrizzleTransactionClient<
			Schema,
			Meta,
			Plugins
		> | null = null;
		let attemptState: TransactionRuntime | null = null;
		let callbackFailed = false;
		let callbackError: unknown;
		const runCallback = async (
			client: BetterDrizzleTransactionClient<Schema, Meta, Plugins>,
		) => {
			try {
				return await callback(client);
			} catch (error) {
				callbackFailed = true;
				callbackError = error;
				throw error;
			} finally {
				// A nested SQLite transaction settles before its parent does.
				const child =
					attemptState && sqliteTransactions.get(attemptState);
				if (child) await child;
			}
		};

		if (usesStatements) {
			const transactional = context.driver.transactions;
			const exec = (statement: SQL) =>
				transactional ? context.db.run?.(statement) : undefined;

			if (!transactional) warnWithoutTransaction(context.driver);

			getDrizzleTransactionConfig(context, options);
			attemptState = createTransactionState(
				context.transaction,
				options,
				attempt,
			);
			attemptContext = createDerivedRuntimeContext(
				context,
				context.db,
				attemptState,
				mergeMeta(context.scopedMeta, options.meta),
			);
			attemptClient = createBoundClient(
				attemptContext,
			) as BetterDrizzleTransactionClient<Schema, Meta, Plugins>;

			// Without BEGIN there is no connection state to serialize.
			const reservation = transactional
				? reserveSqliteTransaction(
						context.transaction ?? getSqliteConnection(context.db),
						Boolean(context.transaction),
					)
				: noReservation;
			const cleanupAbort = bindAbortSignals(attemptState);
			const payload = createLifecyclePayload(
				attemptContext,
				attemptClient,
				options,
			);
			const savepointName = attemptState.parent
				? getSqliteSavepointName(attemptState)
				: null;
			const beginSql = savepointName
				? sql.raw(`savepoint ${savepointName}`)
				: sql.raw('begin');
			const commitSql = savepointName
				? sql.raw(`release savepoint ${savepointName}`)
				: sql.raw('commit');
			const rollbackSql = savepointName
				? sql.raw(`rollback to savepoint ${savepointName}`)
				: sql.raw('rollback');
			let begun = false;
			let committed = false;

			try {
				if (reservation.previous) await reservation.previous;
				if (attemptState.abortError) throw attemptState.abortError;
				await exec(beginSql);
				begun = true;

				if (attemptState.abortError) throw attemptState.abortError;

				await applySession(attemptContext);
				await runTransactionHooks(
					attemptContext,
					'beforeTransaction',
					payload,
				);

				const result = await runCallback(attemptClient);

				if (attemptState.abortError) throw attemptState.abortError;

				await exec(commitSql);
				committed = true;
				if (!attemptState.parent) reservation.release();

				await finishTransactionCommit(
					attemptContext,
					attemptState,
					payload,
				);

				return result;
			} catch (error) {
				if (committed) throw error;
				const child = sqliteTransactions.get(attemptState);
				if (child) await child;
				let rollbackFailed = false;
				let rollbackError: unknown;
				if (begun)
					try {
						await exec(rollbackSql);
						if (savepointName) await exec(commitSql);
					} catch (failure) {
						rollbackFailed = true;
						rollbackError = failure;
					}
				if (!attemptState.parent) reservation.release();
				const normalizedError =
					isRollbackSignal(error) && !rollbackFailed
						? null
						: BetterDrizzleError.from(
								isRollbackSignal(error) ? rollbackError : error,
								{
									code:
										BetterDrizzleError.is(error) &&
										!isRollbackSignal(error)
											? error.code
											: BetterDrizzleErrorCode.OperationError,
									details: rollbackFailed
										? {
												...(BetterDrizzleError.is(error)
													? error.details
													: undefined),
												rollbackError,
											}
										: undefined,
									cause: rollbackFailed ? error : undefined,
									operation: 'transaction',
								},
							);

				const rollbackReason = isRollbackSignal(error)
					? normalizeRollbackReason(error.reason)
					: normalizedError;
				const rollbackPayload = {
					...payload,
					reason: rollbackReason,
				};

				const rollbackContext = attemptContext;
				const rollbackCallbacks = attemptState.afterRollback;
				const notifications = [
					() =>
						runTransactionHooks(
							rollbackContext,
							'afterTransactionRollback',
							rollbackPayload,
						),
					() => runCallbacks(rollbackCallbacks),
				];
				if (normalizedError)
					notifications.unshift(() =>
						runTransactionHooks(
							rollbackContext,
							'onTransactionError',
							{
								...rollbackPayload,
								error: normalizedError,
							},
						),
					);
				try {
					await runCallbacks(notifications);
				} catch (notificationError) {
					if (rollbackFailed && normalizedError)
						throw normalizedError.withDetails({
							notificationError,
						});
					throw notificationError;
				}

				if (rollbackFailed) throw normalizedError;
				if (isRollbackSignal(error)) throw rollbackReason;
				// Retrying would repeat writes that nothing rolled back.
				if (
					!transactional ||
					!shouldRetryTransaction(error, options, attempt)
				)
					throw callbackFailed && error === callbackError
						? error
						: normalizedError;

				await delayRetry(options, attempt);
				continue;
			} finally {
				cleanupAbort();
				reservation.release();
			}
		}

		const reservation =
			context.dialect === 'sqlite'
				? reserveSqliteTransaction(
						getSqliteConnection(context.db),
						false,
					)
				: noReservation;
		let committed = false;
		try {
			if (reservation.previous) await reservation.previous;
			const envelope = await transactionRunner?.call(
				context.db,
				async (rawTx) => {
					attemptState = createTransactionState(
						context.transaction,
						options,
						attempt,
					);
					attemptContext = createDerivedRuntimeContext(
						context,
						rawTx,
						attemptState,
						mergeMeta(context.scopedMeta, options.meta),
					);
					attemptClient = createBoundClient(
						attemptContext,
					) as BetterDrizzleTransactionClient<Schema, Meta, Plugins>;

					const cleanupAbort = bindAbortSignals(attemptState);
					const payload = createLifecyclePayload(
						attemptContext,
						attemptClient,
						options,
					);

					try {
						if (attemptState.abortError)
							throw attemptState.abortError;

						await applySession(attemptContext);
						await runTransactionHooks(
							attemptContext,
							'beforeTransaction',
							payload,
						);

						const result = await runCallback(attemptClient);

						if (attemptState.abortError)
							throw attemptState.abortError;

						return result;
					} finally {
						cleanupAbort();
					}
				},
				getDrizzleTransactionConfig(context, options),
			);
			committed = true;
			reservation.release();

			if (!attemptState || !attemptContext || !attemptClient)
				throw new BetterDrizzleError({
					code: BetterDrizzleErrorCode.TransactionRuntimeNotInitialized,
					message: 'Transaction runtime was not initialized.',
				});
			const state = attemptState as TransactionRuntime;
			const txContext = attemptContext as RuntimeContext<
				Schema,
				Meta,
				Plugins
			>;
			const txClient = attemptClient as BetterDrizzleTransactionClient<
				Schema,
				Meta,
				Plugins
			>;

			const payload = createLifecyclePayload(
				txContext,
				txClient,
				options,
			);

			await finishTransactionCommit(txContext, state, payload);

			return envelope as T;
		} catch (error) {
			reservation.release();
			if (committed) throw error;
			if (!attemptState || !attemptContext || !attemptClient)
				throw BetterDrizzleError.from(error, {
					code: BetterDrizzleError.is(error)
						? error.code
						: BetterDrizzleErrorCode.OperationError,
					operation: 'transaction',
				});
			const state = attemptState as TransactionRuntime;
			const txContext = attemptContext as RuntimeContext<
				Schema,
				Meta,
				Plugins
			>;
			const txClient = attemptClient as BetterDrizzleTransactionClient<
				Schema,
				Meta,
				Plugins
			>;
			const normalizedError = isRollbackSignal(error)
				? null
				: BetterDrizzleError.from(error, {
						code: BetterDrizzleError.is(error)
							? error.code
							: BetterDrizzleErrorCode.OperationError,
						operation: 'transaction',
					});

			const rollbackReason = isRollbackSignal(error)
				? normalizeRollbackReason(error.reason)
				: normalizedError;
			const payload = {
				...createLifecyclePayload(txContext, txClient, options),
				reason: rollbackReason,
			};

			if (normalizedError)
				await runTransactionHooks(txContext, 'onTransactionError', {
					...payload,
					error: normalizedError,
				});

			await runTransactionHooks(
				txContext,
				'afterTransactionRollback',
				payload,
			);
			await runCallbacks(state.afterRollback);

			if (isRollbackSignal(error)) throw rollbackReason;
			if (!shouldRetryTransaction(error, options, attempt))
				throw callbackFailed && error === callbackError
					? error
					: normalizedError;

			await delayRetry(options, attempt);
		}
	}
};

/**
 * Creates a fully-bound Better Drizzle client from a runtime context.
 * Attaches a typed delegate for every table in the schema, registers the
 * `repository()` and `transaction()` methods, applies client-level plugin
 * extensions, and wires up transaction lifecycle callbacks when inside a
 * transaction.
 *
 * @typeParam Schema - The Drizzle schema type.
 * @typeParam Meta   - Custom metadata type. Defaults to {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple.
 * @param context - The runtime context built during client initialization.
 * @returns A client object with all table delegates, repository lookup, and
 *   transaction support.
 */
export const createBoundClient = <
	Schema extends AnySchema,
	Meta = BetterMeta,
	Plugins extends readonly AnyPlugin[] = [],
>(
	context: RuntimeContext<Schema, Meta, Plugins>,
): BoundClient<Schema, Meta, Plugins> => {
	const client = Object.create(null) as Record<string, unknown>;

	// Read by first-party integrations (`better-drizzle/auth`) that adapt the
	// client to another library and need its dialect and table metadata.
	Object.defineProperty(client, Symbol.for('better-drizzle/context'), {
		value: context,
	});

	// A delegate is built on its first read, then stored as a plain property:
	// clients created per request or transaction skip unused tables.
	// `extendModel` receives the delegate itself, so a client with model
	// extensions builds every delegate here: a conflict fails `better()`.
	const extendsModels = (context.options.plugins ?? []).some(
		(plugin: AnyPlugin) => plugin.extendModel !== undefined,
	);
	for (const tableName in context.tables) {
		const dbName = context.tables[tableName]?.dbName ?? tableName;
		const slots = [
			[client, tableName],
			[context.repositories, tableName],
			[context.repositories, dbName],
		] as const;
		const getDelegate = () => {
			const delegate = applyModelExtensions(
				context,
				tableName as BetterTableKey<Schema>,
				createModelDelegate(
					context,
					tableName as BetterTableKey<Schema>,
				),
			);
			for (const [target, key] of slots)
				Object.defineProperty(target, key, {
					configurable: true,
					enumerable: true,
					value: delegate,
					writable: true,
				});
			return delegate;
		};

		if (extendsModels) {
			getDelegate();
			continue;
		}
		for (const [target, key] of slots)
			Object.defineProperty(target, key, {
				configurable: true,
				enumerable: true,
				get: getDelegate,
			});
	}

	client.repository = (name: string) => {
		const repository = context.repositories[name];

		if (!repository)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.RepositoryNotFound,
				message: `Repository "${name}" not found.`,
				details: { name },
			});

		return repository;
	};
	client.extends = (
		extensionOrFactory:
			| Record<string, unknown>
			| RuntimeClientExtensionFactory,
	) => {
		const factory: RuntimeClientExtensionFactory =
			typeof extensionOrFactory === 'function'
				? extensionOrFactory
				: () => extensionOrFactory;
		const extension = factory(client);
		if (!extension) return client;

		assertClientExtensionKeys(client, extension);
		context.clientExtensions.push(factory);
		Object.assign(client, extension);
		return client;
	};
	client.$withContext = (meta: Partial<Meta>) =>
		createBoundClient(
			createDerivedRuntimeContext(
				context,
				context.db,
				context.transaction,
				mergeMeta(context.scopedMeta, meta as Meta),
			),
		);
	client.$raw = async <T = unknown[]>(
		queryOrStrings: TemplateStringsArray | RawSql,
		...paramsOrOptions: unknown[]
	) => {
		if (needsSession(context, true))
			return runRawInSession(client, '$raw', [
				queryOrStrings,
				...paramsOrOptions,
			]);
		const rawOptions = (
			isTemplateStringsArray(queryOrStrings)
				? {}
				: ((paramsOrOptions[0] as
						| RawOptions<unknown, unknown, Meta>
						| undefined) ?? {})
		) as RawOptions<unknown, unknown, Meta>;
		const query = isTemplateStringsArray(queryOrStrings)
			? sql(queryOrStrings, ...paramsOrOptions)
			: queryOrStrings;
		if (!isTemplateStringsArray(queryOrStrings) && !isSqlWrapper(query))
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.RawInvalidQuery,
				message:
					'Safe raw queries must use a tagged template or a Drizzle SQL object.',
			});
		assertRawAllowed(context, rawOptions, false);

		return executeRawQuery(
			context,
			'raw',
			query,
			rawOptions,
			async (query) => {
				const rows =
					context.dialect === 'sqlite'
						? ((await Promise.resolve(
								context.db.all?.(query) ?? [],
							)) as unknown[])
						: getRawRows(
								await Promise.resolve(
									context.db.execute?.(query),
								),
								context.dialect,
							);

				const mapped = rawOptions.map
					? rows.map((row: unknown) => rawOptions.map?.(row))
					: rows;

				return mapped as T;
			},
		);
	};
	client.$executeRaw = async (
		queryOrStrings: TemplateStringsArray | RawSql,
		...paramsOrOptions: unknown[]
	) => {
		if (needsSession(context, true))
			return runRawInSession(client, '$executeRaw', [
				queryOrStrings,
				...paramsOrOptions,
			]);
		const rawOptions = (
			isTemplateStringsArray(queryOrStrings)
				? {}
				: ((paramsOrOptions[0] as
						| RawOptions<unknown, unknown, Meta>
						| undefined) ?? {})
		) as RawOptions<unknown, unknown, Meta>;
		const query = isTemplateStringsArray(queryOrStrings)
			? sql(queryOrStrings, ...paramsOrOptions)
			: queryOrStrings;
		if (!isTemplateStringsArray(queryOrStrings) && !isSqlWrapper(query))
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.RawInvalidQuery,
				message:
					'Safe raw queries must use a tagged template or a Drizzle SQL object.',
			});
		assertRawAllowed(context, rawOptions, false);

		return executeRawQuery(
			context,
			'executeRaw',
			query,
			rawOptions,
			async (query) => {
				const result =
					context.dialect === 'sqlite'
						? await Promise.resolve(context.db.run?.(query))
						: await Promise.resolve(
								context.db.execute?.(query) ??
									context.db.run?.(query),
							);

				if (typeof result === 'number')
					return {
						rowsAffected: result,
					} satisfies RawExecutionResult;
				if (
					typeof result === 'object' &&
					result !== null &&
					'changes' in result &&
					typeof (result as { changes?: unknown }).changes ===
						'number'
				)
					return {
						rowsAffected: (result as { changes: number }).changes,
					} satisfies RawExecutionResult;
				// Cloudflare D1 reports the count as `meta.changes`.
				const changes = (
					result as { meta?: { changes?: unknown } } | null
				)?.meta?.changes;
				if (typeof changes === 'number')
					return {
						rowsAffected: changes,
					} satisfies RawExecutionResult;
				if (
					typeof result === 'object' &&
					result !== null &&
					'rowCount' in result &&
					typeof (result as { rowCount?: unknown }).rowCount ===
						'number'
				)
					return {
						rowsAffected: (result as { rowCount: number }).rowCount,
					} satisfies RawExecutionResult;

				return {} satisfies RawExecutionResult;
			},
		);
	};
	client.$rawUnsafe = async <T = unknown[]>(
		query: string,
		params?: unknown[],
		options?: RawOptions<unknown, unknown, Meta>,
	) => {
		if (needsSession(context, true))
			return runRawInSession(client, '$rawUnsafe', [
				query,
				params,
				options,
			]);
		const rawOptions = (options ?? {}) as RawOptions<
			unknown,
			unknown,
			Meta
		>;
		assertRawAllowed(context, rawOptions, true);

		return executeRawQuery(
			context,
			'rawUnsafe',
			(() => {
				if (!params?.length) return sql.raw(query);

				const parts = query.split('?');
				if (parts.length - 1 !== params.length)
					throw new BetterDrizzleError({
						code: BetterDrizzleErrorCode.RawUnsafePlaceholderMismatch,
						message:
							'Raw unsafe parameter count does not match "?" placeholder count.',
						details: {
							params: params.length,
							placeholders: parts.length - 1,
						},
					});

				const chunks: Array<SQL | SQLWrapper> = [];
				for (let index = 0; index < parts.length; index += 1) {
					const part = parts[index];
					if (part) chunks.push(sql.raw(part));
					if (index < params.length)
						chunks.push(sql`${params[index]}`);
				}

				return sql.join(chunks);
			})(),
			rawOptions,
			async (safeQuery) => {
				const rows =
					context.dialect === 'sqlite'
						? ((await Promise.resolve(
								context.db.all?.(safeQuery) ?? [],
							)) as unknown[])
						: getRawRows(
								await Promise.resolve(
									context.db.execute?.(safeQuery),
								),
								context.dialect,
							);

				const mapped = rawOptions.map
					? rows.map((row: unknown) => rawOptions.map?.(row))
					: rows;

				return mapped as T;
			},
		);
	};
	client.transaction = <T>(
		callback: (
			tx: BetterDrizzleTransactionClient<Schema, Meta, Plugins>,
		) => Promise<T> | T,
		options?: TransactionOptions & { meta?: Meta },
	) => runBetterTransaction(context, callback, options);

	client.afterCommit = (callback: () => unknown | Promise<unknown>) => {
		if (!context.transaction)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.AfterCommitOutsideTransaction,
				message: 'afterCommit() can only be used inside a transaction.',
			});

		context.transaction.afterCommit.push(callback);
	};
	client.afterRollback = (callback: () => unknown | Promise<unknown>) => {
		if (!context.transaction)
			throw new BetterDrizzleError({
				code: BetterDrizzleErrorCode.AfterRollbackOutsideTransaction,
				message:
					'afterRollback() can only be used inside a transaction.',
			});

		context.transaction.afterRollback.push(callback);
	};

	if (context.transaction) {
		client.rollback = (reason?: unknown) => {
			throw new TransactionRollbackSignal(reason);
		};
	}

	applyClientExtensions(
		context,
		client as BetterDrizzleClient<Schema, Meta, Plugins>,
		(key, state, meta) =>
			createBoundClient(
				withScope(context, key, state, meta),
			) as BetterDrizzleClient<Schema, Meta, Plugins>,
	);
	applyRuntimeClientExtensions(
		context,
		client as BoundClient<Schema, Meta, Plugins>,
	);

	context.client = client as BoundClient<Schema, Meta, Plugins>;
	return client as BoundClient<Schema, Meta, Plugins>;
};

/**
 * Creates a Better Drizzle client from a raw Drizzle database instance.
 *
 * This is the main entry point of the library. It builds a runtime context,
 * initializes plugins, and returns a fully-typed client with CRUD delegates
 * for every table, a `repository()` accessor, and transaction support.
 *
 * @typeParam Schema - The relational config inferred from `drizzle({ relations })`.
 * @typeParam Meta   - Custom metadata type carried through hooks. Defaults to
 *   {@link BetterMeta}.
 * @typeParam Plugins - The plugin tuple provided via `options.plugins`.
 * @param drizzle - The raw Drizzle database instance created with `relations`.
 * @param options - Optional plugins, hooks, and runtime settings.
 * @returns A fully-typed {@link BetterDrizzleClient}.
 *
 * @example
 * ```ts
 * import { better } from 'better-drizzle';
 * import { defineRelations } from 'drizzle-orm';
 * import { drizzle } from 'drizzle-orm/better-sqlite3';
 * import * as schema from './schema';
 *
 * const relations = defineRelations(schema);
 * const raw = drizzle('file:local.db', { relations });
 * const db = better(raw);
 *
 * const users = await db.user.findMany();
 * ```
 */
export const better = <
	Schema extends AnySchema,
	Meta = BetterMeta,
	const Plugins extends readonly AnyPlugin[] = [],
>(
	drizzle: { readonly _: { readonly relations: Schema } },
	options: BetterClientOptions<Schema, Meta, Plugins> = {},
) => {
	const context = createRuntimeContext(drizzle, options);
	initializePlugins(context);
	return createBoundClient(context) as BetterRootClient<
		Schema,
		Meta,
		Plugins
	>;
};
