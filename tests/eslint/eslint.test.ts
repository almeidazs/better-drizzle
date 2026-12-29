import { describe } from 'bun:test';

import parser from '@typescript-eslint/parser';
import { RuleTester } from 'eslint';

import plugin from '../../src/plugins/eslint';
import { cases } from './cases';

const tester = new RuleTester({
	languageOptions: {
		ecmaVersion: 'latest',
		parser,
		sourceType: 'module',
	},
});

describe('better-drizzle/eslint', () => {
	for (const [name, ruleCases] of Object.entries(cases))
		tester.run(name, plugin.rules[name], ruleCases);
});
