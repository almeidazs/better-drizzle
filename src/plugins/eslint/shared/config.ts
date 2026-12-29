import parser from '@typescript-eslint/parser';
import {
	recommended as runtimeRecommended,
	safe as runtimeSafe,
	strict as runtimeStrict,
} from 'better-drizzle/rules';

import { createRulesConfig, type RuntimeOptions } from './rules-config';

export const createConfigs = (plugin: object) => {
	const createFlatConfig = (settings: RuntimeOptions) => [
		{
			files: ['**/*.{ts,tsx,mts,cts}'],
			languageOptions: {
				parser,
				sourceType: 'module' as const,
			},
			plugins: {
				'better-drizzle': plugin,
			},
			rules: createRulesConfig(settings),
		},
	];

	const safe = createFlatConfig(runtimeSafe());
	const recommended = createFlatConfig(runtimeRecommended());
	const strict = createFlatConfig(runtimeStrict());

	return {
		configs: {
			recommended,
			safe,
			strict,
		},
		recommended,
		safe,
		strict,
	};
};
