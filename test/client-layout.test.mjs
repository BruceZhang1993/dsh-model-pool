import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

/**
 * Pull one CSS rule body out of the stylesheet array.
 * @param {string} selector - exact selector prefix.
 * @returns {string|undefined} the declarations, without braces.
 */
function rule(selector) {
	const index = source.indexOf(`'${selector}{`);
	if (index < 0) return undefined;
	const end = source.indexOf("}',", index);
	return source.slice(index + selector.length + 2, end);
}

test('the checkbox row does not reserve height when stacked vertically', () => {
	const base = rule('.mp_check');
	assert.ok(base, '.mp_check exists');
	// `flex: 1 1 220px` in a column flex parent becomes a 220px *height*, which is
	// what blew up the merged-group card. The basis belongs to the horizontal row.
	assert.ok(!/flex:1 1 220px/.test(base), '.mp_check must not carry the horizontal flex basis');
	assert.ok(!/min-width:220px/.test(base), '.mp_check must not reserve 220px width on its own');
});

test('the horizontal checkbox row still spreads its items', () => {
	const scoped = rule('.mp_checks>.mp_check');
	assert.ok(scoped, 'the horizontal variant is scoped');
	assert.match(scoped, /min-width:220px/);
	assert.match(scoped, /flex:1 1 220px/);
});

test('the merged-group body is a column that hugs its content', () => {
	const body = rule('.mp_mergeBody');
	assert.ok(body, '.mp_mergeBody exists');
	assert.match(body, /flex-direction:column/);
	assert.ok(!/height:/.test(body), 'no fixed height');
});

test('the textarea is compact by default', () => {
	const css = rule('.mp_textarea');
	assert.ok(css, '.mp_textarea exists');
	const min = /min-height:(\d+)px/.exec(css ?? '');
	assert.ok(min, 'a min-height is declared');
	assert.ok(Number(min[1]) <= 40, `min-height stays compact (got ${min[1]}px)`);
});

test('the stylesheet is installed at the document level, not inside one slot', () => {
	// Regression: the CSS used to ship inside the Settings page's own tree, so the
	// composer dock (a different slot) rendered completely unstyled.
	assert.match(source, /function installStyles\(/, 'installStyles exists');
	assert.match(source, /document\.head\.appendChild/, 'it appends to document.head');
	assert.ok(
		!/h\('style', \{ 'data-plugin': 'dsh-model-pool'/.test(source),
		'no component renders the stylesheet inside its own tree',
	);
});

test('the stylesheet installs only once', () => {
	assert.match(source, /document\.querySelector\(`style\[data-plugin="\$\{STYLE_TAG_ID\}"\]`\)/, 'it checks for an existing tag first');
});

test('the dock pill matches the shipped statistics type scale', () => {
	const pill = rule('.mp_dockPill');
	assert.ok(pill, '.mp_dockPill exists');
	assert.match(pill, /font:inherit/, 'inherits the dock font size');
	assert.match(pill, /tabular-nums/, 'numerals align like the shipped pills');
	const dock = rule('.mp_dock');
	assert.match(dock ?? '', /content-font-size-secondary/, 'follows the shell type scale');
});
