// oxlint's RuleTester does not run under Bun, so `oxlint.test.ts` runs this
// file with Node.
import { describe, it } from 'node:test';

import { RuleTester } from 'oxlint/plugins-dev';

import plugin from '../../src/plugins/oxlint';
import { cases } from '../eslint/cases';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({
	languageOptions: {
		parserOptions: { lang: 'ts' },
		sourceType: 'module',
	},
});

for (const [name, ruleCases] of Object.entries(cases))
	tester.run(name, plugin.rules[name] as never, ruleCases);
