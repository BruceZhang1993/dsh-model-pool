import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

test('the version reported by the settings API matches package.json', () => {
	const match = /const VERSION = '([^']+)';/.exec(source);
	assert.ok(match, 'index.js declares VERSION');
	assert.equal(match[1], packageJson.version, 'a release bump cannot leave the API reporting the old version');
});
