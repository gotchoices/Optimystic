#!/usr/bin/env node
/**
 * Release finish: everything `yarn release` does once npm serves every package at the new version.
 *
 * Every step here runs after an irreversible publish, so a failure is an unfinished release, not a
 * failed one. Each step is attempted even when an earlier one failed (they do not depend on each
 * other), and the script ends by naming the commands still left to run, then exits non-zero.
 *
 * Steps, in order:
 *   1. `gh-release`: the GitHub release page from `.release-notes.pending.md` (`scripts/gh-release.mjs`,
 *      which also removes that section, commits and pushes).
 *   2. `fixture`: record what this release writes for `packages/upgrade-check`
 *      (`yarn workspace @optimystic/upgrade-check write-fixture <version>`), then commit and push it.
 *      Skipped when the fixture directory already exists, so a re-run after a partial finish is safe.
 *
 * `--only <step>` runs one step (`gh-release` or `fixture`); the recovery text points at it.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { argv, exit, platform, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = join('packages', 'upgrade-check', 'fixtures');
const STEPS = Object.freeze(['gh-release', 'fixture']);

/** @param {string} file @param {string[]} args */
function run(file, args) {
	execFileSync(file, args, { cwd: ROOT, stdio: 'inherit' });
}

/**
 * `yarn` is a `.cmd` shim on win32, which only a shell resolves. The shell joins arguments unquoted,
 * so only arguments without spaces or shell characters go through here (a version, a workspace name).
 * @param {string[]} args
 */
function yarn(args) {
	execFileSync('yarn', args, { cwd: ROOT, stdio: 'inherit', shell: platform === 'win32' });
}

/** @param {string} file @param {string[]} args */
function capture(file, args) {
	return execFileSync(file, args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

function rootVersion() {
	return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
}

function ghRelease() {
	run('node', ['scripts/gh-release.mjs']);
}

/** @param {string} version */
function recordFixture(version) {
	const dir = join(FIXTURES, version);
	if (existsSync(join(ROOT, dir))) {
		stdout.write(`Fixture ${dir} already exists; not recording it again\n`);
	} else {
		yarn(['workspace', '@optimystic/upgrade-check', 'write-fixture', version]);
	}
	run('git', ['add', dir]);
	if (capture('git', ['diff', '--cached', '--name-only', '--', dir]) === '') {
		stdout.write(`Fixture ${dir} is already committed\n`);
	} else {
		run('git', ['commit', '-m', `test(upgrade-check): record the ${version} fixture`]);
	}
	run('git', ['push']);
}

/** @param {string} step @param {string} version */
function recoveryCommand(step, version) {
	return step === 'fixture'
		? `node scripts/release-finish.mjs --only fixture   (or: yarn workspace @optimystic/upgrade-check write-fixture ${version}, commit, push)`
		: 'yarn gh-release';
}

/** @returns {string[]} */
function selectedSteps() {
	const at = argv.indexOf('--only');
	if (at === -1) return [...STEPS];
	const step = argv[at + 1];
	if (!STEPS.includes(step)) {
		stdout.write(`--only takes one of: ${STEPS.join(', ')}\n`);
		exit(2);
	}
	return [step];
}

function main() {
	const version = rootVersion();
	const actions = { 'gh-release': ghRelease, fixture: () => recordFixture(version) };
	const steps = selectedSteps();
	const failed = [];
	for (const step of steps) {
		stdout.write(`\n── release-finish: ${step} (v${version})\n`);
		try {
			actions[step]();
		} catch (error) {
			stdout.write(`${step} failed: ${error instanceof Error ? error.message : String(error)}\n`);
			failed.push(step);
		}
	}
	if (failed.length === 0) {
		stdout.write(steps.length === STEPS.length
			? `\nv${version} is finished: release page created and upgrade fixture recorded.\n`
			: `\nv${version}: ${steps.join(', ')} done.\n`);
		return;
	}
	stdout.write(`\nnpm publish of v${version} succeeded, but the release is NOT finished. Still to run:\n`);
	for (const step of failed) stdout.write(`  ${recoveryCommand(step, version)}\n`);
	exit(1);
}

main();
