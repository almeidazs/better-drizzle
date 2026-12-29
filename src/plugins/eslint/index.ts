import { ruleModules } from './rules';
import { createConfigs } from './shared/config';
import type { SupportedRuntimeRuleKey } from './shared/names';
import { version } from './version';

export const rules = ruleModules;

const generatedConfigs = createConfigs({
	meta: {
		name: 'better-drizzle/eslint',
		version,
	},
	rules,
});

export const configs = generatedConfigs.configs;
export const recommended = generatedConfigs.recommended;
export const safe = generatedConfigs.safe;
export const strict = generatedConfigs.strict;

const plugin = {
	configs,
	meta: {
		name: 'better-drizzle/eslint',
		version,
	},
	rules,
};

export { version };

export type EslintBetterDrizzleRuleKey = SupportedRuntimeRuleKey;

export default plugin;
