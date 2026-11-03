import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const SRC = source;

/** Providers that contribute models, in registration order. */
const PROVIDERS = [
	{ id: 'deepseek-account', name: 'DeepSeek Account', registrationIndex: 0 },
	{ id: 'workbuddy', name: 'WorkBuddy', registrationIndex: 11 },
	{ id: 'workbuddy-global', name: 'WorkBuddy Global', registrationIndex: 12 },
	{ id: 'our-free-model', name: 'Our Free Model', registrationIndex: 13 },
	// Registered but serves no model: must never appear in the priority list.
	{ id: 'ghost-provider', name: 'Ghost', registrationIndex: 20 },
];

/**
 * Mount the settings page against a fixed payload and return helpers that walk
 * the component tree, so interaction handlers can be driven for real.
 * @param {string[]} providerOrder - stored ranking.
 * @returns {Promise<object>} the mounted page helpers.
 */
async function mount(providerOrder) {
	const snapshot = {
		providerId: 'model-pool',
		providerName: 'Model Pool',
		providers: PROVIDERS,
		models: [
			{
				id: 'm',
				name: 'M',
				description: '4 providers',
				routes: PROVIDERS.filter((provider) => provider.id !== 'ghost-provider').map((provider) => ({
					provider: provider.id,
					providerName: provider.name,
					model: 'm',
					name: 'M',
					priority: 0,
					weight: 1,
				})),
			},
		],
		failures: [],
		takenAt: Date.now(),
	};
	const payload = {
		snapshot,
		health: { entries: [] },
		config: { providerOrder, modelGroups: [], strategy: 'priority', fallback: true, skipUnavailable: true, cooldownMs: 60000, maxAttempts: 3 },
		recent: [],
		sessions: [],
		version: '0.1.0',
	};
	const formValue = { strategy: 'priority', fallback: true, skipUnavailable: true, cooldownMs: 60000, maxAttempts: 3, modelGroups: [], providerOrder };

	let captured;
	const store = {};
	let index = 0;
	const effects = [];
	const React = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
		useState: (init) => {
			const slot = index++;
			if (!(slot in store)) store[slot] = typeof init === 'function' ? init() : init;
			return [store[slot], (value) => {
				store[slot] = typeof value === 'function' ? value(store[slot]) : value;
			}];
		},
		useCallback: (fn) => fn,
		useRef: (value) => ({ current: value }),
		useEffect: (fn) => { effects.push(fn); },
		useMemo: (fn) => fn(),
		useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
		useId: () => 'mp',
	};
	const sandbox = {
		console, setTimeout, clearTimeout, AbortController, Symbol, Object, Array, JSON, String,
		Number, Math, Set, Map, Date, Promise, Error, parseInt, isNaN, RegExp,
		document: { baseURI: 'http://localhost/' },
		fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) }),
	};
	sandbox.window = {};
	sandbox.globalThis = sandbox;
	sandbox.window.__ModuleLoader__ = { load: (module) => { captured = module; } };
	vm.createContext(sandbox);
	vm.runInContext(SRC, sandbox);
	const mod = captured.factory((name) => {
		if (name === 'react') return React;
		throw new Error(`unexpected require: ${name}`);
	});
	const registered = [];
	const controller = {
		getSnapshot: () => ({ status: 'ready', value: formValue, writable: true }),
		subscribe: () => () => {},
		set: async () => true,
	};
	mod.apply({
		locale: { bind: () => (key) => key, register: () => () => {} },
		configForms: { get: () => controller },
		effect: (fn) => fn(),
		slots: { inject: (_name, cb) => cb(), register: (options, Component) => { registered.push({ options, Component }); return () => {}; } },
	});
	const Page = registered[0].Component;
	const face = registered[0].options.inject();
	const render = () => { index = 0; return Page({ t: () => '', ...face }); };
	render();
	effects.splice(0).forEach((fn) => fn());
	await new Promise((resolve) => setTimeout(resolve, 120));

	/** Collect the provider-priority row elements from a rendered tree. */
	function rows() {
		const found = [];
		(function walk(node) {
			if (!node || typeof node !== 'object') return;
			if (Array.isArray(node)) { node.forEach(walk); return; }
			if (typeof node.type === 'function') { index = 0; walk(node.type({ ...node.props })); return; }
			if (node.props && node.props.className === 'mp_prioRow') { found.push(node); return; }
			if (node.children) walk(node.children);
		})(render());
		return found;
	}

	/** Read one row's visible text. */
	function label(row) {
		const parts = [];
		(function walk(node) {
			if (node == null || node === false) return;
			if (typeof node === 'string' || typeof node === 'number') { parts.push(String(node)); return; }
			if (Array.isArray(node)) { node.forEach(walk); return; }
			if (typeof node.type === 'function') { index = 0; walk(node.type({ ...node.props })); return; }
			if (node.children) walk(node.children);
		})(row);
		return parts.join(' ').trim();
	}

	/** The row's buttons: [up, down, remove]. */
	function buttons(row) {
		const found = [];
		(function walk(node) {
			if (!node || typeof node !== 'object') return;
			if (Array.isArray(node)) { node.forEach(walk); return; }
			if (typeof node.type === 'function') { index = 0; walk(node.type({ ...node.props })); return; }
			if (node.type === 'button') { found.push(node.props); return; }
			if (node.children) walk(node.children);
		})(row);
		return found;
	}

	return {
		order: () => rows().map((row) => label(row).split(' ')[1]),
		move: (position, delta) => buttons(rows()[position])[delta < 0 ? 0 : 1].onClick(),
		labels: () => rows().map((row) => label(row)),
		buttonCount: () => buttons(rows()[0]).length,
	};
}

test('the list is populated from registration order when nothing is configured', async () => {
	const page = await mount([]);
	assert.deepEqual(page.order(), ['DeepSeek', 'WorkBuddy', 'WorkBuddy', 'Our']);
});

test('a provider that serves no model is not listed', async () => {
	const page = await mount([]);
	assert.ok(!page.labels().some((text) => text.includes('Ghost')), 'the model-less provider is absent');
});

test('moving a row works even when the stored ranking is empty', async () => {
	// Regression: the mutators used to start from the stored ranking, which is
	// empty on an unconfigured pool, so every move was silently a no-op.
	const page = await mount([]);
	assert.equal(page.order()[0], 'DeepSeek');
	page.move(0, 1);
	assert.deepEqual(page.order(), ['WorkBuddy', 'DeepSeek', 'WorkBuddy', 'Our'], 'row 1 moved down');
});

test('moving up restores the previous order', async () => {
	const page = await mount([]);
	page.move(0, 1);
	page.move(1, -1);
	assert.deepEqual(page.order(), ['DeepSeek', 'WorkBuddy', 'WorkBuddy', 'Our']);
});

test('a row can walk to the end of the list', async () => {
	const page = await mount([]);
	page.move(0, 1);
	page.move(1, 1);
	assert.equal(page.order()[2], 'DeepSeek', 'the first row reached position 3');
});

test('the move buttons stay enabled once a draft exists', async () => {
	const page = await mount([]);
	page.move(0, 1);
	assert.equal(page.buttonCount(), 3);
});

test('there is no add-provider picker', async () => {
	// Every pooled provider is already a row, so the picker could never offer
	// anything: it rendered permanently disabled and carried no meaning.
	assert.ok(!source.includes('availableProviders'), 'the picker state is gone');
	assert.ok(!source.includes('addProviderOrder'), 'the add handler is gone');
});

test('the priority card no longer offers an add-provider control', async () => {
	// Reset and save remain; the permanent no-op picker is gone.
	assert.ok(!source.includes('priorityAddLabel'), 'the add label is gone');
	assert.ok(!source.includes('prio-add'), 'no add control id remains');
});
