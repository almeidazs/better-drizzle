import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import eslintPlugin from '../../src/plugins/eslint';
import plugin, { configs } from '../../src/plugins/oxlint';
import { cases } from '../eslint/cases';

const root = resolve(import.meta.dir, '../..');

const run = (command: string[], cwd: string) => {
	const { exitCode, stdout, stderr } = Bun.spawnSync(command, { cwd });
	return { exitCode, output: `${stdout}${stderr}` };
};

describe('better-drizzle/oxlint', () => {
	it('shares the rules and preset levels of the ESLint entry', () => {
		expect(plugin.rules).toBe(eslintPlugin.rules);
		for (const preset of ['safe', 'recommended', 'strict'] as const)
			expect(configs[preset].rules).toEqual(
				eslintPlugin.configs[preset][0].rules as never,
			);
	});

	it('passes the shared rule cases under the oxlint RuleTester', () => {
		const { exitCode, output } = run(
			['node', '--import', 'tsx', 'tests/oxlint/rule-tester.ts'],
			root,
		);
		const total = Object.values(cases).reduce(
			(sum, { valid, invalid }) => sum + valid.length + invalid.length,
			0,
		);

		expect(exitCode, output).toBe(0);
		expect(output).toContain(`pass ${total}`);
	}, 30_000);
});

describe('oxlint binary', () => {
	const bin = join(root, 'node_modules/.bin/oxlint');
	let project: string;

	// A project with the built entry installed as `better-drizzle/oxlint`.
	beforeAll(async () => {
		project = await mkdtemp(join(tmpdir(), 'better-drizzle-oxlint-'));
		const installed = join(project, 'node_modules/better-drizzle');
		const build = await Bun.build({
			entrypoints: [join(root, 'src/plugins/oxlint/index.ts')],
			outdir: installed,
			target: 'node',
			naming: 'oxlint.js',
		});
		if (!build.success) throw new AggregateError(build.logs);

		await Bun.write(
			join(installed, 'package.json'),
			JSON.stringify({
				name: 'better-drizzle',
				type: 'module',
				exports: { './oxlint': './oxlint.js' },
			}),
		);
		await Bun.write(
			join(project, 'query.ts'),
			`const client = {} as any;
client.users.deleteMany();
client.users.findMany({ where: { id: 1 }, limit: 200 });
`,
		);
	}, 30_000);

	afterAll(() => rm(project, { recursive: true, force: true }));

	const lint = async (file: string, content: string) => {
		await Bun.write(join(project, file), content);
		return run([bin, '-c', file, 'query.ts'], project).output;
	};

	it('reports with a preset', async () => {
		const output = await lint(
			'.oxlintrc.json',
			JSON.stringify(configs.recommended),
		);

		expect(output).toContain(
			'better-drizzle(no-delete-many-without-where)',
		);
		expect(output).not.toContain('better-drizzle(max-limit)');
	}, 30_000);

	it.each([
		[
			'extends',
			`extends: [betterDrizzle.configs.recommended],
	rules: { 'better-drizzle/max-limit': ['error', { value: 100 }] },`,
		],
		[
			'a spread',
			`...betterDrizzle.configs.recommended,
	rules: {
		...betterDrizzle.configs.recommended.rules,
		'better-drizzle/max-limit': ['error', { value: 100 }],
	},`,
		],
	])(
		'keeps the preset rules next to an override with %s',
		async (_, body) => {
			const output = await lint(
				'oxlint.config.ts',
				`import betterDrizzle from 'better-drizzle/oxlint';

export default {
	${body}
};
`,
			);

			expect(output).toContain(
				'better-drizzle(no-delete-many-without-where)',
			);
			expect(output).toContain('better-drizzle(max-limit)');
		},
		30_000,
	);
});
