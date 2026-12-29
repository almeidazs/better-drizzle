import {
	recommended as runtimeRecommended,
	safe as runtimeSafe,
	strict as runtimeStrict,
} from 'better-drizzle/rules';

import { ruleModules } from '../eslint/rules';
import type { SupportedRuntimeRuleKey } from '../eslint/shared/names';
import {
	createRulesConfig,
	type RuntimeOptions,
} from '../eslint/shared/rules-config';
import { version } from './version';

type Severity = 1 | 2;

/** A rule as oxlint's `jsPlugins` loads it. */
export type OxlintBetterDrizzleRule = {
	create: (context: never) => unknown;
	meta?: object;
};

export type OxlintBetterDrizzleConfig = {
	jsPlugins: string[];
	rules: Record<string, Severity | [Severity, Record<string, unknown>]>;
};

// oxlint prefixes rule ids with `meta.name`, so it cannot carry `/oxlint`.
const meta = { name: 'better-drizzle', version };

export const rules: Record<string, OxlintBetterDrizzleRule> = ruleModules;

const createConfig = (settings: RuntimeOptions): OxlintBetterDrizzleConfig => ({
	jsPlugins: ['better-drizzle/oxlint'],
	rules: createRulesConfig(settings) as OxlintBetterDrizzleConfig['rules'],
});

export const safe = createConfig(runtimeSafe());
export const recommended = createConfig(runtimeRecommended());
export const strict = createConfig(runtimeStrict());

export const configs = { recommended, safe, strict };

const plugin = {
	configs,
	meta,
	rules,
};

export { version };

export type OxlintBetterDrizzleRuleKey = SupportedRuntimeRuleKey;

export default plugin;
