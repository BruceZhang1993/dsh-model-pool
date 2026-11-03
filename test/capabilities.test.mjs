import test from 'node:test';
import assert from 'node:assert/strict';
import {
	TEXT,
	IMAGE,
	normalizeModalities,
	routeModalities,
	routeServes,
	foldInputModalities,
	contentHasImage,
	requiredModalities,
	filterByModalities,
	acceptsImages,
} from '../lib/capabilities.js';
import { readPoolSnapshot } from '../lib/catalog.js';

// ── advertised modality ids ────────────────────────────────────────────────

test('the advertised modality ids are the runtime spellings', () => {
	assert.equal(TEXT, 'text');
	assert.equal(IMAGE, 'image');
});

// ── normalizeModalities ────────────────────────────────────────────────────

test('normalizeModalities returns a fresh deduplicated array', () => {
	const declared = ['text', 'image', 'text'];
	const normalized = normalizeModalities(declared);
	assert.deepEqual(normalized, ['text', 'image']);
	assert.notEqual(normalized, declared, 'the route metadata is never handed back');
});

test('normalizeModalities trims and lowercases each entry', () => {
	assert.deepEqual(normalizeModalities(['  IMAGE ', 'Text']), ['image', 'text']);
});

test('normalizeModalities drops entries that are not modality names', () => {
	assert.deepEqual(normalizeModalities(['text', '', '   ', 3, null, { id: 'image' }]), ['text']);
});

test('normalizeModalities reports an undeclared capability as undefined', () => {
	assert.equal(normalizeModalities(undefined), undefined);
	assert.equal(normalizeModalities(null), undefined);
	assert.equal(normalizeModalities('image'), undefined, 'a bare string is not a declaration');
	assert.equal(normalizeModalities([]), undefined);
	assert.equal(normalizeModalities(['']), undefined);
});

// ── routeModalities ────────────────────────────────────────────────────────

test('routeModalities puts text under an image-only declaration', () => {
	assert.deepEqual(routeModalities({ inputModalities: ['image'] }), ['text', 'image']);
});

test('routeModalities treats an undeclared route as text only', () => {
	assert.deepEqual(routeModalities({}), ['text']);
	assert.deepEqual(routeModalities(undefined), ['text']);
});

test('routeModalities does not repeat a text the route already declared', () => {
	assert.deepEqual(routeModalities({ inputModalities: ['text'] }), ['text']);
	assert.deepEqual(routeModalities({ inputModalities: ['TEXT', 'text', 'image'] }), ['text', 'image']);
});

test('routeModalities reads a route without touching its declaration', () => {
	const route = { inputModalities: ['image'] };
	routeModalities(route);
	assert.deepEqual(route.inputModalities, ['image']);
});

// ── routeServes ────────────────────────────────────────────────────────────

test('routeServes accepts a requirement the route declares', () => {
	assert.equal(routeServes({ inputModalities: ['text', 'image'] }, ['text', 'image']), true);
});

test('routeServes refuses an image on a text-only route', () => {
	assert.equal(routeServes({ inputModalities: ['text'] }, ['text', 'image']), false);
});

test('routeServes refuses an image on a route that declares nothing', () => {
	// Undeclared is not evidence of capability: routing an image there is the bug
	// this module exists to prevent.
	assert.equal(routeServes({}, ['text', 'image']), false);
	assert.equal(routeServes({ inputModalities: [] }, ['text', 'image']), false);
});

test('routeServes still allows a text-only request on an undeclared route', () => {
	assert.equal(routeServes({}, ['text']), true);
});

test('routeServes accepts anything when the request needs no modality', () => {
	assert.equal(routeServes({ inputModalities: ['text'] }, []), true);
	assert.equal(routeServes({ inputModalities: ['text'] }, undefined), true);
});

// ── foldInputModalities: the union, not the intersection ───────────────────

test('foldInputModalities advertises the union of the candidates', () => {
	// The original bug: one text-only candidate made the whole pool text-only.
	const union = foldInputModalities([
		{ inputModalities: ['text'] },
		{ inputModalities: ['text', 'image'] },
	]);
	assert.deepEqual(union, ['text', 'image']);
	assert.notDeepEqual(union, ['text'], 'the pool must not narrow to the weakest candidate');
});

test('foldInputModalities reads text first whatever order the routes arrived in', () => {
	assert.deepEqual(foldInputModalities([{ inputModalities: ['image'] }, { inputModalities: ['text'] }]), ['text', 'image']);
	assert.deepEqual(foldInputModalities([{ inputModalities: ['text'] }, { inputModalities: ['image'] }]), ['text', 'image']);
});

test('foldInputModalities deduplicates a modality every candidate declares', () => {
	assert.deepEqual(
		foldInputModalities([
			{ inputModalities: ['text', 'image'] },
			{ inputModalities: ['text', 'image'] },
			{ inputModalities: ['text'] },
		]),
		['text', 'image'],
	);
});

test('foldInputModalities reports undefined when no candidate declares anything', () => {
	assert.equal(foldInputModalities([{}, {}]), undefined);
	assert.equal(foldInputModalities([]), undefined);
	assert.equal(foldInputModalities(undefined), undefined);
});

test('foldInputModalities ignores routes that declare nothing when others do', () => {
	// An undeclared route adds nothing to the union; only real declarations do.
	assert.deepEqual(foldInputModalities([{}, { inputModalities: ['image'] }]), ['text', 'image'], 'text is the floor even when every candidate declares only image');
	assert.deepEqual(foldInputModalities([{}, { inputModalities: ['text', 'image'] }]), ['text', 'image']);
});

test('foldInputModalities ignores malformed declarations', () => {
	assert.deepEqual(
		foldInputModalities([{ inputModalities: 'image' }, { inputModalities: [null, 'Text'] }, { inputModalities: [] }]),
		['text'],
	);
});

test('the advertised union is recognised as image-capable', () => {
	// Ties the admissal side to the routing side: the pool advertises what it can
	// route, so the user is never offered an upload the router then refuses.
	const union = foldInputModalities([{ inputModalities: ['text'] }, { inputModalities: ['text', 'image'] }]);
	assert.equal(acceptsImages(union), true);
});

// ── contentHasImage ────────────────────────────────────────────────────────

test('contentHasImage sees a direct image block', () => {
	assert.equal(contentHasImage([{ type: 'text', text: 'look' }, { type: 'image', image: 'data:...' }]), true);
});

test('contentHasImage sees an image nested in a tool result', () => {
	// A screenshot returned by a tool is exactly the request a shallow scan would
	// send to a text-only provider.
	assert.equal(
		contentHasImage([
			{ type: 'text', text: 'what is this?' },
			{ type: 'tool-result', toolCallId: 't1', content: [{ type: 'image', image: 'data:...' }] },
		]),
		true,
	);
});

test('contentHasImage walks a deeply nested tool result', () => {
	assert.equal(
		contentHasImage([{ type: 'tool-result', content: [{ type: 'tool-result', content: [{ type: 'image' }] }] }]),
		true,
	);
});

test('contentHasImage is false for text-only content', () => {
	assert.equal(contentHasImage([{ type: 'text', text: 'hello' }]), false);
	assert.equal(contentHasImage([{ type: 'tool-result', content: [{ type: 'text', text: 'ok' }] }]), false);
	assert.equal(contentHasImage([]), false);
});

test('contentHasImage tolerates missing and malformed content', () => {
	assert.equal(contentHasImage(undefined), false);
	assert.equal(contentHasImage('text'), false);
	assert.equal(contentHasImage([null, 3, 'image']), false);
});

// ── requiredModalities ─────────────────────────────────────────────────────

test('requiredModalities asks only for text on a text-only request', () => {
	assert.deepEqual(requiredModalities([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]), ['text']);
});

test('requiredModalities adds image when any message carries one', () => {
	assert.deepEqual(
		requiredModalities([
			{ role: 'user', content: [{ type: 'text', text: 'see this' }, { type: 'image' }] },
			{ role: 'assistant', content: [{ type: 'text', text: 'looking' }] },
		]),
		['text', 'image'],
	);
});

test('requiredModalities sees an image inside a tool result', () => {
	assert.deepEqual(
		requiredModalities([{ role: 'user', content: [{ type: 'tool-result', content: [{ type: 'image' }] }] }]),
		['text', 'image'],
	);
});

test('requiredModalities names image once however many messages carry one', () => {
	assert.deepEqual(
		requiredModalities([
			{ role: 'user', content: [{ type: 'image' }] },
			{ role: 'tool', content: [{ type: 'image' }] },
		]),
		['text', 'image'],
	);
});

test('requiredModalities always includes text', () => {
	assert.deepEqual(requiredModalities([]), ['text']);
	assert.deepEqual(requiredModalities(undefined), ['text']);
	assert.deepEqual(requiredModalities([null, 'user', { role: 'user' }]), ['text']);
});

// ── filterByModalities ─────────────────────────────────────────────────────

const IMAGE_ROUTE = { provider: 'A', model: 'm-a', inputModalities: ['text', 'image'] };
const TEXT_ROUTE = { provider: 'B', model: 'm-b', inputModalities: ['text'] };
const UNDECLARED_ROUTE = { provider: 'C', model: 'm-c' };

test('filterByModalities keeps the routes that can see an image', () => {
	const filtered = filterByModalities([TEXT_ROUTE, IMAGE_ROUTE], ['text', 'image']);
	assert.deepEqual(filtered.map((route) => route.provider), ['A']);
});

test('filterByModalities keeps every route for a text-only request', () => {
	const routes = [TEXT_ROUTE, IMAGE_ROUTE, UNDECLARED_ROUTE];
	assert.deepEqual(filterByModalities(routes, ['text']).map((route) => route.provider), ['B', 'A', 'C']);
});

test('filterByModalities leaves an undeclared route out of an image request', () => {
	const filtered = filterByModalities([UNDECLARED_ROUTE, IMAGE_ROUTE], ['text', 'image']);
	assert.deepEqual(filtered.map((route) => route.provider), ['A']);
});

test('filterByModalities never empties a non-empty list', () => {
	// The pool has already promised the user an image, but if nothing can see it
	// the runtime projection degrades the image rather than failing the call.
	const routes = [TEXT_ROUTE, UNDECLARED_ROUTE];
	const filtered = filterByModalities(routes, ['text', 'image']);
	assert.equal(filtered.length, 2);
	assert.deepEqual(filtered.map((route) => route.provider), ['B', 'C']);
});

test('filterByModalities hands back the original list when nothing is capable', () => {
	const routes = [TEXT_ROUTE];
	assert.equal(filterByModalities(routes, ['text', 'image']), routes, 'the exact list is returned, not a copy');
});

test('filterByModalities tolerates empty and malformed input', () => {
	assert.deepEqual(filterByModalities([], ['text', 'image']), []);
	assert.deepEqual(filterByModalities(undefined, ['text', 'image']), []);
	assert.deepEqual(filterByModalities([TEXT_ROUTE], undefined).map((route) => route.provider), ['B']);
});

// ── the advertised capability, end to end through the catalog ──────────────

/** A fake `llm` service: one provider per entry, each with its own model metadata. */
function fakeLlm(providers) {
	return {
		listProviders: () => providers.map((provider) => ({ id: provider.id, name: provider.name })),
		listModels: async (providerId) => {
			const provider = providers.find((entry) => entry.id === providerId);
			return provider.models.map((model) => ({ id: model.id, name: model.name }));
		},
		resolveModelInfo: async (providerId, modelId) => {
			const provider = providers.find((entry) => entry.id === providerId);
			const model = provider.models.find((entry) => entry.id === modelId);
			return { provider: providerId, id: modelId, name: model.name, ...model.info };
		},
	};
}

const POOL_CONFIG = {
	providerName: 'Model Pool',
	modelGroups: [],
	providerOrder: [],
	include: undefined,
	exclude: undefined,
	excludeModels: undefined,
};

test('the pool advertises the union of its candidates, not the intersection', async () => {
	// The exact field report: one provider's route is text-only while the rest
	// read images. The pool must still offer image input.
	const llm = fakeLlm([
		{ id: 'alpha', name: 'Alpha', models: [{ id: 'flash', name: 'Flash', info: { inputModalities: ['text', 'image'] } }] },
		{ id: 'beta', name: 'Beta', models: [{ id: 'flash', name: 'Flash', info: { inputModalities: ['text'] } }] },
	]);
	const { snapshot } = await readPoolSnapshot(llm, POOL_CONFIG, 'model-pool');
	const pooled = snapshot.models.find((model) => model.id === 'flash');
	assert.deepEqual(pooled.inputModalities, ['text', 'image'], 'the text-only candidate must not narrow the pool');
	assert.equal(acceptsImages(pooled.inputModalities), true);
});

test('the pool advertises nothing when no candidate declares a modality set', async () => {
	const llm = fakeLlm([
		{ id: 'alpha', name: 'Alpha', models: [{ id: 'plain', name: 'Plain', info: {} }] },
		{ id: 'beta', name: 'Beta', models: [{ id: 'plain', name: 'Plain', info: {} }] },
	]);
	const { snapshot } = await readPoolSnapshot(llm, POOL_CONFIG, 'model-pool');
	const pooled = snapshot.models.find((model) => model.id === 'plain');
	assert.equal(pooled.inputModalities, undefined, 'an absent declaration stays absent');
});

// ── acceptsImages ──────────────────────────────────────────────────────────

test('acceptsImages reports an advertised image modality', () => {
	assert.equal(acceptsImages(['text', 'image']), true);
	assert.equal(acceptsImages(['image']), true);
	assert.equal(acceptsImages(['IMAGE']), true);
});

test('acceptsImages reports a set without images', () => {
	assert.equal(acceptsImages(['text']), false);
	assert.equal(acceptsImages(undefined), false);
	assert.equal(acceptsImages([]), false);
	assert.equal(acceptsImages('image'), false);
});
