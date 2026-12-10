import {
	getBooleanProperty,
	getObjectProperty,
	getStaticString,
	getStringProperty,
	hasSensitiveSelectField,
	parseBetterCall,
} from '../shared/ast';
import { SENSITIVE_FIELD_NAMES } from '../shared/names';
import { createRule } from '../shared/rule';

const AGGREGATE_OPERATORS = ['count', 'sum', 'avg', 'min', 'max'];

const findSensitiveField = (query: unknown) => {
	const field = hasSensitiveSelectField(
		getObjectProperty(query, 'select'),
		SENSITIVE_FIELD_NAMES,
	);
	if (field) return field;
	for (const operator of AGGREGATE_OPERATORS) {
		const found = hasSensitiveSelectField(
			getObjectProperty(query, operator),
			SENSITIVE_FIELD_NAMES,
		);
		if (found) return found;
	}
	const by = getObjectProperty(query, 'by');
	const names =
		by?.type === 'ArrayExpression' && Array.isArray(by.elements)
			? by.elements
			: [by];
	for (const element of names) {
		const name = getStaticString(element);
		if (name && SENSITIVE_FIELD_NAMES.includes(name as never)) return name;
	}
	return null;
};

export const noSensitiveSelect = createRule({
	create(context) {
		const [options] = context.options as [
			| {
					allowWithSensitive?: boolean;
					withSensitiveArg?: string;
			  }
			| undefined,
		];
		return {
			CallExpression(node) {
				const call = parseBetterCall(node);
				if (call?.kind !== 'delegate') return;
				const field = findSensitiveField(call.query);
				if (!field) return;
				const withSensitiveArg =
					options?.withSensitiveArg ?? 'withSensitive';
				if (
					options?.allowWithSensitive &&
					getBooleanProperty(call.query, withSensitiveArg) === true
				)
					return;
				context.report({
					message: `Selecting sensitive field "${field}" is not allowed.`,
					node,
				});
			},
		};
	},
	message: 'Selecting sensitive fields is not allowed.',
	name: 'no-sensitive-select',
	schema: [{ additionalProperties: true, type: 'object' }],
});

export const requireExplicitSensitiveAccessReason = createRule({
	create(context) {
		const [options] = context.options as [
			| {
					reasonArg?: string;
					withSensitiveArg?: string;
			  }
			| undefined,
		];
		return {
			CallExpression(node) {
				const call = parseBetterCall(node);
				if (call?.kind !== 'delegate') return;
				if (!findSensitiveField(call.query)) return;
				const withSensitiveArg =
					options?.withSensitiveArg ?? 'withSensitive';
				if (getBooleanProperty(call.query, withSensitiveArg) !== true)
					return;
				const reasonArg = options?.reasonArg ?? 'reason';
				if (getStringProperty(call.query, reasonArg)) return;
				context.report({ messageId: 'default', node });
			},
		};
	},
	message: 'Sensitive access requires an explicit reason.',
	name: 'require-explicit-sensitive-access-reason',
	schema: [{ additionalProperties: true, type: 'object' }],
});
