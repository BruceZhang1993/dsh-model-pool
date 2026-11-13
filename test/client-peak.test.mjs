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
];

/** A Beijing Thursday 10:15 — inside the morning window. */
const PEAK_PERIOD = {
	period: 'peak',
	at: Date.UTC(2026, 9, 29, 2, 15),
	timeZone: 'Asia/Shanghai',
	date: '2026-10-29',
	weekday: 4,
	minuteOfDay: 615,
	enabled: true,
	peakDay: true,
	holiday: false,
	makeupWorkday: false,
	windows: [
		{ start: 540, end: 720, label: '09:00-12:00' },
		{ start: 840, end: 1080, label: '14:00-18:00' },
	],
	weekdays: [1, 2, 3, 4, 5],
	nextChangeAt: Date.UTC(2026, 9, 29, 4, 0),
	nextPeriod: 'offPeak',
};

/** A configured policy, as the configForms controller would report it. */
const FORM_VALUE = {
	strategy: 'priority',
	fallback: true,
	skipUnavailable: true,
	cooldownMs: 60000,
	maxAttempts: 3,
	modelGroups: [],
	providerOrder: [],
	peakEnabled: true,
	peakTimeZone: 'Asia/Shanghai',
	peakWindows: ['09:00-12:00', '14:00-18:00'],
	peakWeekdays: [1, 2, 3, 4, 5],
	peakMakeupWorkdays: [],
	peakProviderOrder: [],
	offPeakProviderOrder: [],
	holidaySync: true,
	holidaySource: 'holiday-cn',
	holidayCacheDays: 30,
	holidayUpdateDays: 7,
	holidayOverride: [],
	peakHolidayNames: [],
};

/**
 * A healthy fetched calendar, as `/state.calendar` reports it.
 * The whole-set fields (`years`, `holidayCount`, `makeupCount`) stay in the payload but
 * are deliberately not what the card renders; the current-year triple is.
 */
const CALENDAR = {
	years: [2025, 2026],
	pendingYears: [],
	fetchedAt: Date.UTC(2026, 9, 28, 3, 0),
	source: 'holiday-cn',
	stale: false,
	lastError: null,
	holidayCount: 61,
	makeupCount: 11,
	currentYear: 2026,
	currentHolidayCount: 33,
	currentMakeupCount: 6,
	papers: ['https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm'],
};

/**
 * Mount the settings page against a fixed payload and return helpers that walk
 * the rendered tree, so interaction handlers can be driven for real.
 * @param {object} periodOverride - members merged over PEAK_PERIOD; `null` omits period.
 * @param {object} formOverride - members merged over FORM_VALUE.
 * @param {object|null} calendarOverride - members merged over CALENDAR; `null` omits it.
 * @param {object[]} healthEntries - route health records the page reads instead of an empty list.
 * @returns {Promise<object>} the mounted page helpers.
 */
async function mount(periodOverride, formOverride, calendarOverride, healthEntries = []) {
	const period = periodOverride === null ? undefined : { ...PEAK_PERIOD, ...(periodOverride ?? {}) };
	const calendar = calendarOverride === null ? undefined : { ...CALENDAR, ...(calendarOverride ?? {}) };
	const formValue = { ...FORM_VALUE, ...(formOverride ?? {}) };
	const snapshot = {
		providerId: 'model-pool',
		providerName: 'Model Pool',
		providers: PROVIDERS,
		models: [
			{
				id: 'm',
				name: 'M',
				routes: PROVIDERS.map((provider) => ({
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
		health: { entries: healthEntries },
		config: formValue,
		...(period === undefined ? {} : { period }),
		...(calendar === undefined ? {} : { calendar }),
		recent: [],
		sessions: [],
		version: '0.1.0',
	};

	let captured;
	const effects = [];

	// Hooks are keyed per component instance, not by one flat slot counter: the
	// page and the cards inside it both hold state, so a shared counter would let
	// a child's useState overwrite the page's own state. The instance key comes
	// from the element's key/field/id prop, which is what distinguishes the two
	// period rankings from each other.
	const hooks = new Map();
	let instanceKey = 'page';
	const slotKey = (slot) => `${instanceKey}\u0000${slot}`;
	const React = {
		createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
		useState: (init) => {
			const key = slotKey(index++);
			if (!hooks.has(key)) hooks.set(key, typeof init === 'function' ? init() : init);
			return [hooks.get(key), (value) => {
				hooks.set(key, typeof value === 'function' ? value(hooks.get(key)) : value);
			}];
		},
		useCallback: (fn) => fn,
		useRef: (value) => {
			const key = slotKey(index++);
			if (!hooks.has(key)) hooks.set(key, { current: value });
			return hooks.get(key);
		},
		useEffect: (fn) => { effects.push(fn); },
		useMemo: (fn) => fn(),
		useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
		useId: () => 'mp',
	};
	let index = 0;
	const sandbox = {
		console, setTimeout, clearTimeout, AbortController, Symbol, Object, Array, JSON, String,
		Number, Math, Set, Map, Date, Promise, Error, parseInt, isNaN, RegExp, Intl,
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
	const writes = [];
	const controller = {
		getSnapshot: () => ({ status: 'ready', value: formValue, writable: true }),
		subscribe: () => () => {},
		set: async (field, value) => {
			writes.push({ field, value });
			return true;
		},
	};
	mod.apply({
		locale: { bind: () => (key) => key, register: () => () => {} },
		configForms: { get: () => controller },
		effect: (fn) => fn(),
		slots: { inject: (_name, cb) => cb(), register: (options, Component) => { registered.push({ options, Component }); return () => {}; } },
	});
	const Page = registered[0].Component;
	const face = registered[0].options.inject();
	// Identity translator: the rendered text is the locale key itself, which is
	// what lets these tests assert that the card renders a given phrase without
	// duplicating the dictionary here. A key that carries replacement values
	// renders as `key(v1, v2)`, so a test can assert on the real numbers a
	// placeholder would receive without restating the dictionary.
	const t = (key, params) => {
		if (params === undefined || params === null) return key;
		return `${key}(${Object.values(params).join(',')})`;
	};

	/**
	 * Render one function component with its own hook slots.
	 * @param {object} node - element whose `type` is a component.
	 * @returns {object} the rendered element.
	 */
	function renderComponent(node) {
		const previous = instanceKey;
		const props = node.props;
		// A stable per-instance key: the field/id props are what tell the two
		// period rankings, or two list fields, apart.
		instanceKey = String(props.field ?? props.id ?? props.idPrefix ?? previous);
		index = 0;
		try {
			return node.type(props);
		} finally {
			instanceKey = previous;
			index = 0;
		}
	}
	const render = () => renderComponent({ type: Page, props: { t, ...face } });
	render();
	effects.splice(0).forEach((fn) => fn());
	await new Promise((resolve) => setTimeout(resolve, 120));

	/** Every element matching a predicate, with function components expanded. */
	function collect(predicate) {
		const found = [];
		(function walk(node) {
			if (!node || typeof node !== 'object') return;
			if (Array.isArray(node)) { node.forEach(walk); return; }
			if (typeof node.type === 'function') { walk(renderComponent(node)); return; }
			if (predicate(node)) found.push(node);
			if (node.children) walk(node.children);
		})(render());
		return found;
	}

	/** Visible text of one subtree. */
	function text(node) {
		const parts = [];
		(function walk(current) {
			if (current == null || current === false) return;
			if (typeof current === 'string' || typeof current === 'number') { parts.push(String(current)); return; }
			if (Array.isArray(current)) { current.forEach(walk); return; }
			if (typeof current.type === 'function') { walk(renderComponent(current)); return; }
			if (current.children) walk(current.children);
		})(node);
		return parts.join(' ').replace(/\s+/g, ' ').trim();
	}

	/** The rendered peak card subtree. */
	const card = () => collect((node) => node.props && node.props['data-card'] === 'peak')[0];

	/** One period ranking block, selected by its Config field name. */
	const block = (field) => collect((node) => node.props && node.props['data-order'] === field)[0];

	/** The ranking rows inside one period block, in display order. */
	function rowsIn(field) {
		const found = [];
		(function walk(node) {
			if (!node || typeof node !== 'object') return;
			if (Array.isArray(node)) { node.forEach(walk); return; }
			if (typeof node.type === 'function') { walk(renderComponent(node)); return; }
			if (node.props && node.props.className === 'mp_periodRow') { found.push(node); return; }
			if (node.children) walk(node.children);
		})(block(field));
		return found;
	}

	/** The row's buttons: [up, down, remove]. */
	function buttons(row) {
		const found = [];
		(function walk(node) {
			if (!node || typeof node !== 'object') return;
			if (Array.isArray(node)) { node.forEach(walk); return; }
			if (typeof node.type === 'function') { walk(renderComponent(node)); return; }
			if (node.type === 'button') { found.push(node.props); return; }
			if (node.children) walk(node.children);
		})(row);
		return found;
	}

	/**
	 * Read a ranking's rows.
	 * Row text is `<position> <name> <id> <buttons…>`; the name is the second word.
	 */
	function orderIn(field) {
		return rowsIn(field).map((row) => text(row).split(' ')[1]);
	}

	return {
		card,
		text,
		collect,
		renderComponent,
		writes,
		orderIn,
		rowCount: (field) => rowsIn(field).length,
		move: (field, position, delta) => buttons(rowsIn(field)[position])[delta < 0 ? 0 : 1].onClick(),
		/** Click one named button inside a period block. */
		click: (field, label) => {
			const target = block(field);
			const found = [];
			(function walk(node) {
				if (!node || typeof node !== 'object') return;
				if (Array.isArray(node)) { node.forEach(walk); return; }
				if (typeof node.type === 'function') { walk(renderComponent(node)); return; }
				if (node.type === 'button' && String(text(node)) === label) { found.push(node.props); return; }
				if (node.children) walk(node.children);
			})(target);
			found[0].onClick();
		},
		save: (field) => {
			const target = block(field);
			const found = [];
			(function walk(node) {
				if (!node || typeof node !== 'object') return;
				if (Array.isArray(node)) { node.forEach(walk); return; }
				if (typeof node.type === 'function') { walk(renderComponent(node)); return; }
				if (node.type === 'button' && String(text(node)) === 'peakOrderSave') { found.push(node.props); return; }
				if (node.children) walk(node.children);
			})(target);
			found[0].onClick();
		},
	};
}

test('the peak card renders above the provider-priority card', async () => {
	const page = await mount();
	const cards = page.collect((node) => node.props && node.props['data-card'] === 'peak');
	assert.equal(cards.length, 1, 'exactly one peak card mounts');
	// Card order on the page: peak comes before the priority card.
	const sections = page.collect((node) => node.type === 'section');
	const peakIndex = sections.findIndex((section) => section.props['data-card'] === 'peak');
	const priorityIndex = sections.findIndex((section) => page.text(section).includes('priorityTitle'));
	assert.ok(peakIndex >= 0, 'the peak card is a section');
	assert.ok(priorityIndex > peakIndex, `peak card sits above the priority card (got ${peakIndex} vs ${priorityIndex})`);
});

test('the card shows the current period as a badge', async () => {
	const page = await mount();
	const badges = page.collect((node) => node.props && node.props['data-period'] !== undefined);
	assert.equal(badges.length, 1, 'one period badge');
	assert.equal(badges[0].props['data-period'], 'peak', 'the badge names the live period');
	assert.match(page.text(page.card()), /peakNowPeak/, 'the peak label is rendered');
});

test('an idle payload renders the idle badge', async () => {
	const page = await mount({ period: 'offPeak', minuteOfDay: 1140, nextPeriod: 'peak', holiday: false });
	const badges = page.collect((node) => node.props && node.props['data-period'] !== undefined);
	assert.equal(badges[0].props['data-period'], 'offPeak', 'the badge follows the payload');
	assert.match(page.text(page.card()), /peakNowIdle/, 'the idle label is rendered');
});

test('the card renders the windows and the weekday set', async () => {
	const page = await mount();
	const rendered = page.text(page.card());
	assert.match(rendered, /09:00-12:00/, 'the first window is listed');
	assert.match(rendered, /14:00-18:00/, 'the second window is listed');
	// Monday-Friday collapses into one range rather than five names.
	assert.match(rendered, /peakWeekdayRange/, 'consecutive weekdays render as a range');
});

test('an empty window list and weekday set say so instead of rendering blank', async () => {
	// "Never peak" is a legitimate policy, so the live reading names the empty
	// set rather than leaving a reader to infer it from a blank line.
	const page = await mount({ windows: [], weekdays: [] }, { peakWindows: [], peakWeekdays: [] });
	const rendered = page.text(page.card());
	assert.match(rendered, /peakWindowsNone/, 'the empty window list is named');
	assert.match(rendered, /peakWeekdaysNone/, 'the empty weekday set is named');
});

test('the next flip is shown only when the payload has one', async () => {
	const withFlip = await mount();
	assert.match(withFlip.text(withFlip.card()), /peakNextValue/, 'the next flip is rendered');
	const withoutFlip = await mount({ nextChangeAt: null, nextPeriod: null });
	assert.doesNotMatch(withoutFlip.text(withoutFlip.card()), /peakNextValue/, 'a null nextChangeAt renders nothing');
});

test('a statutory holiday shows the warning', async () => {
	const page = await mount({ period: 'offPeak', holiday: true });
	assert.match(page.text(page.card()), /peakHolidayWarning/, 'the holiday warning renders');
});

test('a make-up workday treated as idle shows the warning', async () => {
	const page = await mount({ period: 'offPeak', makeupWorkday: true, weekday: 6 });
	assert.match(page.text(page.card()), /peakMakeupWarning/, 'the make-up warning renders');
});

test('a make-up workday that is actually peak shows no warning', async () => {
	const page = await mount({ period: 'peak', makeupWorkday: true });
	const rendered = page.text(page.card());
	assert.doesNotMatch(rendered, /peakMakeupWarning/, 'no warning while the pool is genuinely at peak');
	assert.doesNotMatch(rendered, /peakHolidayWarning/, 'no holiday warning either');
});

test('an ordinary working day carries no warning', async () => {
	const page = await mount({ holiday: false, makeupWorkday: false });
	const rendered = page.text(page.card());
	assert.doesNotMatch(rendered, /peakHolidayWarning/, 'no holiday warning');
	assert.doesNotMatch(rendered, /peakMakeupWarning/, 'no make-up warning');
});

test('a missing period payload degrades to a hint instead of crashing', async () => {
	const page = await mount(null);
	assert.ok(page.card(), 'the card still renders');
	assert.match(page.text(page.card()), /peakNoReading/, 'the absent reading is named');
});

test('both period rankings list every pool provider', async () => {
	const page = await mount();
	assert.equal(page.rowCount('peakProviderOrder'), 3, 'peak ranking lists all three providers');
	assert.equal(page.rowCount('offPeakProviderOrder'), 3, 'idle ranking lists all three providers');
});

test('the period rankings do not reuse the priority card row class', async () => {
	// The provider-priority card identifies its rows by 'mp_prioRow'; sharing it
	// made the two lists indistinguishable to anything inspecting the page.
	const page = await mount();
	const shared = page.collect((node) => node.props && node.props.className === 'mp_prioRow');
	assert.equal(shared.length, 3, 'only the base card rows carry mp_prioRow');
});

test('moving a row reorders that list only', async () => {
	const page = await mount();
	const before = page.orderIn('offPeakProviderOrder');
	assert.deepEqual(page.orderIn('peakProviderOrder'), before, 'both lists start identical');
	page.move('peakProviderOrder', 0, 1);
	assert.equal(page.orderIn('peakProviderOrder')[1], before[0], 'the row moved down inside the peak list');
	assert.deepEqual(page.orderIn('offPeakProviderOrder'), before, 'the idle list is untouched');
});

test('moving up restores the previous order', async () => {
	const page = await mount();
	const before = page.orderIn('peakProviderOrder');
	page.move('peakProviderOrder', 0, 1);
	page.move('peakProviderOrder', 1, -1);
	assert.deepEqual(page.orderIn('peakProviderOrder'), before, 'the order round-trips');
});

test('saving a period ranking writes only that field', async () => {
	const page = await mount();
	page.move('peakProviderOrder', 0, 1);
	page.save('peakProviderOrder');
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(page.writes.length, 1, 'exactly one write');
	assert.equal(page.writes[0].field, 'peakProviderOrder', 'the peak ranking field is written');
	assert.deepEqual(page.writes[0].value, ['workbuddy', 'deepseek-account', 'workbuddy-global'], 'the moved order is stored');
});

test('a period ranking that reproduces registration order is stored as empty', async () => {
	// An empty period ranking means "inherit providerOrder", which is exactly what
	// an untouched list is: storing the visible order would pin it instead.
	const page = await mount();
	page.move('peakProviderOrder', 0, 1);
	page.move('peakProviderOrder', 1, -1);
	page.save('peakProviderOrder');
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(page.writes[0].value, [], 'registration order round-trips to an empty ranking');
});

test('clearing a ranking is saved even when the stored ranking equals registration order', async () => {
	// The rows are appended from the provider directory, so "dirty" has to track
	// the user's intent against the stored ranking; otherwise an explicit clear
	// would be a disabled no-op whenever the stored ranking matched registration
	// order. Both cases below end at the same visible rows and must still differ.
	const page = await mount({
		providerOrder: ['deepseek-account', 'workbuddy', 'workbuddy-global'],
	}, { peakProviderOrder: [] });
	page.click('peakProviderOrder', 'peakOrderReset');
	await new Promise((resolve) => setTimeout(resolve, 10));
	page.save('peakProviderOrder');
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(page.writes.length, 1, 'the explicit clear reaches the Host');
	assert.deepEqual(page.writes[0].value, [], 'an empty ranking is written');
});

test('the policy controls write through the config field names', async () => {
	const page = await mount();
	// Every editable control is bound to one Config field; assert the wiring by
	// its presence in the source rather than by simulating every native event.
	for (const field of ['peakEnabled', 'peakTimeZone', 'peakWindows', 'peakWeekdays', 'peakMakeupWorkdays', 'holidaySync', 'holidayOverride']) {
		assert.ok(source.includes(`writeField('${field}'`), `${field} is written through writeField`);
	}
	assert.ok(source.includes("savePeriodOrder('peakProviderOrder'"), 'the peak ranking saves through savePeriodOrder');
	assert.ok(source.includes("savePeriodOrder('offPeakProviderOrder'"), 'the idle ranking saves through savePeriodOrder');
});

test('the holiday calendar is reported, not edited', async () => {
	const page = await mount();
	const rendered = page.text(page.card());
	assert.match(rendered, /holidayCalendarTitle/, 'the calendar block renders');
	assert.match(rendered, /holidaySyncNow/, 'a manual sync button is offered');
	assert.match(rendered, /holidayUpdated/, 'the last fetch time is shown');
	assert.doesNotMatch(rendered, /peakHolidays/, 'no holiday entry control exists');
	assert.ok(!source.includes("writeField('peakHolidays'"), 'nothing writes a holiday list');
});

test('the card shows this year only, not the whole loaded set', async () => {
	// The user's feedback: 这里不用显示全部已载入的，只要展示今年的数据.
	const page = await mount();
	const rendered = page.text(page.card());
	assert.match(rendered, /holidayYearLabel/, 'the year labels the counts row');
	assert.match(rendered, /holidayCounts/, 'the current-year counts are shown');
	// The counts must be the current-year triple, never the whole-set totals.
	const yearRow = page.collect((node) => node.props && node.props['data-calendar-year'] !== undefined)[0];
	assert.ok(yearRow, 'the year row exists');
	assert.equal(yearRow.props['data-calendar-year'], '2026', 'the row names the current year');
	const value = page.text(yearRow);
	assert.ok(value.includes('33') && value.includes('6'), `current-year counts render (got ${value})`);
	assert.ok(!value.includes('61') && !value.includes('11'), 'the whole-set totals are not shown');
	// The other loaded year must not appear as a year. The check is scoped to the
	// calendar block's facts, and to the year row itself rather than the whole panel,
	// because the notice URL carries a year of its own (`.../202511/...`): that is
	// source data, not a rendered year list.
	const block = page.collect((node) => node.props && node.props['data-calendar'] !== undefined)[0];
	const blockFacts = (() => {
		const found = [];
		(function walk(node) {
			if (!node || typeof node !== 'object') return;
			if (Array.isArray(node)) { node.forEach(walk); return; }
			if (typeof node.type === 'function') { walk(page.renderComponent(node)); return; }
			if (node.props && node.props.className === 'mp_periodFacts') { found.push(node); return; }
			if (node.children) walk(node.children);
		})(block);
		return found[0];
	})();
	assert.ok(blockFacts, 'the calendar block has its own facts panel');
	assert.equal(typeof page.renderComponent, 'function', 'the harness exposes its component renderer');
	assert.ok(!page.text(yearRow).includes('2025'), 'the other loaded year is not the row subject');
	assert.ok(!page.text(blockFacts).includes('2025 年'), 'no 2025 year label is rendered');
});

test('the years-list row is gone', async () => {
	const page = await mount();
	assert.doesNotMatch(page.text(page.card()), /holidayYears/, 'no separate years row');
	assert.ok(!source.includes('holidayYears'), 'the years keys are gone from the source');
	// The whole-set fields stay in the payload for diagnostics. The card must never
	// present them as this year's figures — that is what showed '2025、2026' — so a
	// reference is only allowed on the explicitly-labelled fallback row.
	assert.ok(!source.includes('years.join'), 'no year list is rendered');
	const totalsAt = source.indexOf("'data-calendar-totals'");
	assert.ok(totalsAt > 0, 'the labelled totals fallback exists');
	assert.ok(source.slice(totalsAt).includes('calendar.holidayCount'), 'whole-set counts appear on the totals row');
	assert.ok(!source.slice(0, totalsAt).includes('calendar.holidayCount'), 'the per-year row never reads the whole-set count');
});

test('a not-yet-published year says so instead of showing zero holidays', async () => {
	// Every January the current year may still be pending: the State Council publishes
	// in November. '0 holidays' there would read as a broken calendar.
	const pending = await mount({}, {}, {
		years: [2025],
		pendingYears: [2026],
		currentYear: 2026,
		currentHolidayCount: 0,
		currentMakeupCount: 0,
	});
	const row = pending.collect((node) => node.props && node.props['data-calendar-year'] !== undefined)[0];
	assert.match(pending.text(row), /holidayCurrentPending/, 'the pending value is rendered');
	assert.doesNotMatch(pending.text(pending.card()), /holidayCounts/, 'no zero-count text is rendered');
});

test('a year absent from the loaded set also counts as unpublished', async () => {
	const page = await mount({}, {}, {
		years: [2025],
		pendingYears: [],
		currentYear: 2026,
		currentHolidayCount: 0,
		currentMakeupCount: 0,
	});
	const row = page.collect((node) => node.props && node.props['data-calendar-year'] !== undefined)[0];
	assert.match(page.text(row), /holidayCurrentPending/, 'an unloaded year reads as unpublished');
});

test('a year with real counts is never treated as pending', async () => {
	const page = await mount();
	const row = page.collect((node) => node.props && node.props['data-calendar-year'] !== undefined)[0];
	assert.doesNotMatch(page.text(row), /holidayCurrentPending/, 'loaded data is shown as counts');
});

test('an older Host shows labelled cached totals, never a false per-year zero', async () => {
	// A Host that predates the per-year counts reports neither field. Rendering them as 0
	// would claim this year has no holidays while the calendar is fully loaded — the worse
	// of the two lies, because nothing on the card would reveal it.
	const page = await mount({}, {}, { currentYear: undefined, currentHolidayCount: undefined, currentMakeupCount: undefined });
	const perYear = page.collect((node) => node.props && node.props['data-calendar-year'] !== undefined);
	assert.equal(perYear.length, 0, 'no per-year row is claimed');
	const totals = page.collect((node) => node.props && node.props['data-calendar-totals'] !== undefined)[0];
	assert.notEqual(totals, undefined, 'the cached totals row renders instead');
	assert.match(page.text(totals), /holidayTotalsLabel/, 'the row is labelled as cached totals');
	assert.doesNotMatch(page.text(page.card()), /holidayCurrentPending/, 'it is not mistaken for an unpublished year');
});

test('the card offers no date entry for holidays', async () => {
	// Assert the absence structurally, not just by name: no textarea and no date
	// input inside the peak card may be bound to a holiday field.
	const page = await mount();
	const editable = page.collect((node) =>
		node.type === 'textarea' || (node.type === 'input' && node.props && node.props.type === 'date'),
	);
	const bound = editable.map((node) => String(node.props.id ?? '')).filter((id) => /holiday/i.test(id));
	// The one holiday-ish textarea allowed is the advanced override, which is a
	// correction layer rather than the calendar itself.
	assert.deepEqual(bound, ['mp-holiday-override'], 'only the advanced override is a date entry');
	assert.ok(!bound.some((id) => /peak-holidays/i.test(id)), 'the fetched calendar has no entry control');
});

test('the sync button posts to the calendar route', async () => {
	// The handler is wired to the dedicated route and refreshes the payload it
	// answers with, instead of a second GET.
	assert.ok(source.includes("post('/refresh-calendar', ACTION_TIMEOUT_MS)"), 'the sync route is called with the action budget');
	assert.ok(source.includes("setNotice('noticeCalendarSynced')"), 'a success notice is raised');
	const page = await mount();
	const buttons = page.collect((node) => node.type === 'button' && String(page.text(node)) === 'holidaySyncNow');
	assert.equal(buttons.length, 1, 'exactly one sync button is rendered');
});

test('the calendar block reports every sync state', async () => {
	const cases = [
		{ calendar: { ...CALENDAR, lastError: 'HTTP 404' }, status: 'failed' },
		{ calendar: { ...CALENDAR, fetchedAt: null }, status: 'never' },
		{ calendar: { ...CALENDAR, stale: true }, status: 'stale' },
		{ calendar: { ...CALENDAR, stale: false }, status: 'ok' },
	];
	for (const entry of cases) {
		const page = await mount({}, {}, entry.calendar);
		const blocks = page.collect((node) => node.props && node.props['data-calendar'] === entry.status);
		assert.equal(blocks.length, 1, `the calendar reports ${entry.status}`);
	}
});

test('a failed sync shows its reason as an alert', async () => {
	const page = await mount({}, {}, { ...CALENDAR, lastError: 'network down' });
	const alerts = page.collect((node) => node.props && node.props.role === 'alert');
	assert.equal(alerts.length, 1, 'one alert is raised');
	assert.match(page.text(alerts[0]), /holidaySyncError/, 'the failure line is the calendar one');
	// The identity translator renders the key, not the phrase, so the reason

	// travels as a replacement argument; assert the wiring that carries it.
	assert.ok(
		source.includes("t('holidaySyncError', { message: lastError })"),
		'the alert interpolates the fetch failure message',
	);
});

test('every peak locale key exists in both dictionaries', async () => {
	const keys = new Set();
	for (const match of source.matchAll(/\bt\('(peak[A-Za-z0-9]+)'/g)) keys.add(match[1]);
	// Keys reached indirectly: the period facts and the weekday names.
	keys.add('peakNextLabel');
	assert.ok(keys.size >= 20, `the feature has its own copy (${keys.size} keys)`);
	const en = source.slice(source.indexOf('const EN = {'), source.indexOf('const ZH = {'));
	const zh = source.slice(source.indexOf('const ZH = {'), source.indexOf('// ── page styles'));
	for (const key of keys) {
		assert.ok(new RegExp(`\\b${key}:`).test(en), `EN carries ${key}`);
		assert.ok(new RegExp(`\\b${key}:`).test(zh), `ZH carries ${key}`);
	}
	// The weekday names are keyed with a dotted suffix, so check them separately.
	for (const day of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) {
		const marker = `'peakWeekday.${day}':`;
		assert.ok(en.includes(marker), `EN carries peakWeekday.${day}`);
		assert.ok(zh.includes(marker), `ZH carries peakWeekday.${day}`);
	}
});

test('the peak cards styles use theme tokens only', async () => {
	const rules = [...source.matchAll(/'(\.mp_period[A-Za-z_]*)\{([^}]*)\}'/g)];
	assert.ok(rules.length >= 10, `the card has its own rules (${rules.length})`);
	for (const rule of rules) {
		// Any colour must come from a --dsw-alias-* token: a literal hex or a named
		// colour would break under the shell's light and dark themes.
		assert.doesNotMatch(rule[2], /#[0-9a-fA-F]{3,8}\b/, `${rule[1]} carries no literal hex colour`);
		assert.doesNotMatch(rule[2], /:\s*(?:red|green|blue|black|white|gray|grey)\b/, `${rule[1]} carries no named colour`);
	}
});

// ── route health: the last failure is readable on hover ─────────────────────
// The visible line keeps the short code the registry reports (QUOTA, ECONNRESET…).
// That is enough to notice an outage but not to diagnose one, so the full provider
// text and its timestamp ride a native tooltip, and they survive a later recovery
// when the reason line itself is gone.

/** One health record for the shared 'm' route on a provider. */
function routeHealth(overrides = {}) {
	return {
		provider: 'deepseek-account',
		model: 'm',
		state: 'unavailable',
		failures: 2,
		uses: 2,
		lastErrorAt: Date.UTC(2026, 9, 29, 2, 10),
		cooldownUntil: Date.now() + 60_000,
		reason: 'QUOTA',
		message: '402: insufficient balance (quota exhausted for this billing period)',
		...overrides,
	};
}

/** Expand the only pool model so its candidate routes render. */
function expandModel(page) {
	const row = page.collect((node) => node.props && node.props.className === 'mp_row mp_grid')[0];
	assert.ok(row !== undefined, 'the pool model row is rendered');
	row.props.onClick();
}

test('an unavailable route shows its full last failure on hover', async () => {
	const page = await mount(undefined, undefined, undefined, [routeHealth()]);
	expandModel(page);
	const reasons = page.collect((node) => node.props && node.props.className === 'mp_routeReason');
	assert.equal(reasons.length, 1, 'only the route with an error carries a reason line');
	assert.match(page.text(reasons[0]), /reason\(QUOTA\)/, 'the short code stays visible');
	const title = String(reasons[0].props.title);
	assert.match(title, /lastErrorWhen/, 'the tooltip names when it happened');
	assert.match(title, /reason\(QUOTA\)/, 'the tooltip repeats the short code');
	assert.match(title, /insufficient balance/, 'the provider text travels in full');
});

test('a recovered route still exposes the last failure on its state badge', async () => {
	const page = await mount(undefined, undefined, undefined, [
		routeHealth({ state: 'ok', failures: 0, successes: 4, cooldownUntil: undefined, reason: undefined }),
	]);
	expandModel(page);
	assert.equal(
		page.collect((node) => node.props && node.props.className === 'mp_routeReason').length,
		0,
		'no current outage, so no visible reason line',
	);
	const badges = page.collect((node) => node.props && node.props.className === 'mp_routeState');
	const withTitle = badges.filter((node) => typeof node.props.title === 'string' && node.props.title !== '');
	assert.equal(withTitle.length, 1, 'the recovered route keeps its last failure reachable');
	const title = withTitle[0].props.title;
	assert.match(title, /lastErrorWhen/);
	assert.match(title, /insufficient balance/);
});

test('the last-error tooltip key exists in both dictionaries', () => {
	const en = source.slice(source.indexOf('const EN = {'), source.indexOf('const ZH = {'));
	const zh = source.slice(source.indexOf('const ZH = {'), source.indexOf('// ── page styles'));
	assert.ok(en.includes('lastErrorWhen:'), 'EN carries lastErrorWhen');
	assert.ok(zh.includes('lastErrorWhen:'), 'ZH carries lastErrorWhen');
});

// ── functional grouping and feature gating ──────────────────────────────────
// The page is laid out as functional groups, and a feature that is switched
// off hides the settings that only describe it instead of leaving dead inputs
// on screen. The peak/idle schedule is the reference case: turning it off makes
// the time zone, windows, calendar and period rankings disappear.

test('the cards are grouped by function and keep their order', async () => {
	const page = await mount();
	const groups = page.collect((node) => node.props && node.props['data-group'] !== undefined);
	assert.deepEqual(groups.map((node) => node.props['data-group']), ['routing', 'pool'], 'two groups render without catalog failures');
	assert.match(page.text(groups[0]), /groupRouting/, 'the routing group is labelled');
	assert.match(page.text(groups[1]), /groupPool/, 'the pool group is labelled');
	// Grouping must not reshuffle the cards: the peak card still precedes the
	// provider-priority card (an earlier feedback item), and the routing card
	// opens the page.
	const cards = page.collect((node) => node.type === 'section' && node.props && node.props['data-card'] !== undefined);
	assert.deepEqual(cards.map((node) => node.props['data-card']), ['routing', 'peak', 'priority', 'merge', 'pool']);
});

test('the routing card keeps strategy and failover together', async () => {
	const page = await mount();
	const routing = page.collect((node) => node.props && node.props['data-card'] === 'routing')[0];
	assert.ok(routing, 'the routing card renders');
	const rendered = page.text(routing);
	assert.match(rendered, /routingTitle/, 'the block has its own title');
	assert.match(rendered, /routingFailoverTitle/, 'failover is a subdivision of the same block');
	assert.match(rendered, /strategyTitle/, 'the strategy picker lives in it');
	assert.match(rendered, /fallback/, 'failover controls live in it');
	assert.match(rendered, /cooldownMs/, 'the cooldown field lives in it');
});

test('switching the period feature off hides every related setting', async () => {
	const page = await mount({}, { peakEnabled: false });
	const card = page.card();
	assert.ok(card, 'the peak card remains so the switch can be turned back on');
	const rendered = page.text(card);
	assert.match(rendered, /peakEnabled/, 'the master switch stays visible');
	assert.match(rendered, /peakNowDisabled/, 'the off state explains where the settings went');
	assert.doesNotMatch(rendered, /peakStateOn/, 'the header badge says off');
	assert.match(rendered, /peakStateOff/, 'the header badge says off');
	assert.equal(
		page.collect((node) => node.props && node.props['data-period'] !== undefined).length,
		0,
		'no live period badge is rendered',
	);
	assert.equal(
		page.collect((node) => node.props && node.props['data-block'] !== undefined && /^peak-/.test(node.props['data-block'])).length,
		0,
		'no schedule, holiday or ranking subdivisions render',
	);
	assert.equal(
		page.collect((node) => node.props && node.props['data-calendar'] !== undefined).length,
		0,
		'the fetched calendar block is hidden',
	);
	assert.equal(page.collect((node) => node.type === 'textarea').length, 0, 'no related editor is left on screen');
	assert.equal(
		page.collect((node) => node.type === 'button' && String(page.text(node)) === 'holidaySyncNow').length,
		0,
		'the manual sync button is hidden',
	);
});

test('the advanced manual correction stays folded by default', async () => {
	const page = await mount();
	const details = page.collect((node) => node.type === 'details');
	assert.equal(details.length, 1, 'one disclosure holds the advanced correction');
	assert.equal(details[0].props.open, undefined, 'it starts closed');
	assert.match(page.text(details[0]), /holidayAdvanced/, 'its summary names the advanced section');
});

test('a non-priority strategy explains why the priority list still matters', async () => {
	const page = await mount({}, { strategy: 'weighted-random' });
	const priority = page.collect((node) => node.props && node.props['data-card'] === 'priority')[0];
	assert.ok(priority, 'the priority card still renders');
	assert.match(page.text(priority), /priorityStrategyHint/, 'the card explains its role under another strategy');
});

test('turning automatic holiday sync off hides the fetched calendar only', async () => {
	const page = await mount({}, { holidaySync: false });
	const rendered = page.text(page.card());
	assert.match(rendered, /peakHolidayOffHint/, 'the manual-only state is explained');
	assert.match(rendered, /holidaySync/, 'the switch stays available');
	assert.match(rendered, /peakMakeupWorkdays/, 'the manual make-up list stays');
	assert.match(rendered, /holidayOverride/, 'the manual correction stays');
	assert.equal(
		page.collect((node) => node.props && node.props['data-calendar'] !== undefined).length,
		0,
		'the fetched calendar block is hidden',
	);
	assert.equal(
		page.collect((node) => node.type === 'button' && String(page.text(node)) === 'holidaySyncNow').length,
		0,
		'the sync button is hidden with it',
	);
	assert.equal(
		page.collect((node) => node.props && node.props.role === 'alert').length,
		0,
		'a sync failure cannot be reported while sync is off',
	);
});
