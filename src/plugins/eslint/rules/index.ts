import type { Rule } from 'eslint';

import { ruleIdByRuntimeKey } from '../shared/names';
import {
	noDeleteManyWithoutWhere,
	noDeleteWithoutWhere,
	noEmptyWhere,
	noUpdateManyWithoutWhere,
	noUpdateWithoutWhere,
} from './destructive';
import { maxIncludeDepth, maxIncludeRelations } from './include';
import {
	noInvalidLockCombination,
	noLockWithInclude,
	requireLimitForSkipLocked,
	requireOrderByForSkipLocked,
} from './locks';
import { noPluginBypassWithoutReason, noWithoutPlugins } from './plugins';
import {
	maxLimit,
	noUnboundedFindMany,
	requireExplicitLimit,
	requireOrderByForCursor,
	requireOrderByForLimit,
	requireOrderByForPagination,
	requireStableOrderByForCursor,
} from './query';
import {
	noRawMutation,
	noRawUnsafe,
	requireQueryComment,
	requireRawComment,
	requireRawTimeout,
} from './raw';
import {
	noSensitiveSelect,
	requireExplicitSensitiveAccessReason,
} from './sensitive';

export const ruleModules = {
	[ruleIdByRuntimeKey.maxIncludeDepth]: maxIncludeDepth,
	[ruleIdByRuntimeKey.maxIncludeRelations]: maxIncludeRelations,
	[ruleIdByRuntimeKey.maxLimit]: maxLimit,
	[ruleIdByRuntimeKey.noDeleteManyWithoutWhere]: noDeleteManyWithoutWhere,
	[ruleIdByRuntimeKey.noDeleteWithoutWhere]: noDeleteWithoutWhere,
	[ruleIdByRuntimeKey.noEmptyWhere]: noEmptyWhere,
	[ruleIdByRuntimeKey.noInvalidLockCombination]: noInvalidLockCombination,
	[ruleIdByRuntimeKey.noLockWithInclude]: noLockWithInclude,
	[ruleIdByRuntimeKey.noPluginBypassWithoutReason]:
		noPluginBypassWithoutReason,
	[ruleIdByRuntimeKey.noRawMutation]: noRawMutation,
	[ruleIdByRuntimeKey.noRawUnsafe]: noRawUnsafe,
	[ruleIdByRuntimeKey.noSensitiveSelect]: noSensitiveSelect,
	[ruleIdByRuntimeKey.noUnboundedFindMany]: noUnboundedFindMany,
	[ruleIdByRuntimeKey.noUpdateManyWithoutWhere]: noUpdateManyWithoutWhere,
	[ruleIdByRuntimeKey.noUpdateWithoutWhere]: noUpdateWithoutWhere,
	[ruleIdByRuntimeKey.noWithoutPlugins]: noWithoutPlugins,
	[ruleIdByRuntimeKey.requireExplicitLimit]: requireExplicitLimit,
	[ruleIdByRuntimeKey.requireExplicitSensitiveAccessReason]:
		requireExplicitSensitiveAccessReason,
	[ruleIdByRuntimeKey.requireLimitForSkipLocked]: requireLimitForSkipLocked,
	[ruleIdByRuntimeKey.requireOrderByForCursor]: requireOrderByForCursor,
	[ruleIdByRuntimeKey.requireOrderByForLimit]: requireOrderByForLimit,
	[ruleIdByRuntimeKey.requireOrderByForPagination]:
		requireOrderByForPagination,
	[ruleIdByRuntimeKey.requireOrderByForSkipLocked]:
		requireOrderByForSkipLocked,
	[ruleIdByRuntimeKey.requireQueryComment]: requireQueryComment,
	[ruleIdByRuntimeKey.requireRawComment]: requireRawComment,
	[ruleIdByRuntimeKey.requireRawTimeout]: requireRawTimeout,
	[ruleIdByRuntimeKey.requireStableOrderByForCursor]:
		requireStableOrderByForCursor,
} satisfies Record<string, Rule.RuleModule>;
