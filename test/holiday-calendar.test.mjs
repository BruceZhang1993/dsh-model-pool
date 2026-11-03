import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	DEFAULT_SOURCE_URLS,
	HolidayCalendar,
	buildUrl,
	mergeCalendars,
	mergeOverride,
	needsRefresh,
	parseSourceDocument,
	sourceUrls,
	toCalendar,
	yearsAround,
} from "../lib/holiday-calendar.js";

/** One day in milliseconds. */
const DAY_MS = 86_400_000;

/**
 * A source document for one year.
 *
 * Real data has the same shape: one entry per closed day (`isOffDay: true`) and one per
 * 调休上班日 (`isOffDay: false`), plus the URL of the State Council notice it came from.
 * @param year - calendar year.
 * @param offDays - dates closed that year.
 * @param workDays - 调休上班日 that year.
 * @returns the JSON text served for that year.
 */
function sourceDocument(year, offDays = [`${year}-01-01`], workDays = [`${year}-01-04`]) {
	return JSON.stringify({
		year,
		papers: [`https://www.gov.cn/zhengce/${year}`],
		days: [
			...offDays.map((date) => ({ name: "节假日", date, isOffDay: true })),
			...workDays.map((date) => ({ name: "调休", date, isOffDay: false })),
		],
	});
}

/**
 * A temporary data directory, removed with the test.
 * @returns {Promise<string>} the directory path.
 */
async function tempDir() {
	return mkdtemp(join(tmpdir(), "dsh-model-pool-cal-"));
}

/**
 * A fetch stub that records every URL and can be told how to fail.
 *
 * Tests inject this so the suite never touches the network: the module's only I/O is the
 * one call it makes through this function.
 *
 * @param options - `{ status, failYears, body, offline }` failure controls.
 * @returns {{ fetchImpl: Function, urls: string[] }} the stub and its recorded URLs.
 */
function fetchStub(options = {}) {
	const urls = [];
	const fetchImpl = async (url) => {
		urls.push(url);
		const year = Number(/(\d{4})\.json$/.exec(url)?.[1]);
		if (options.offline === true) throw new Error("network unreachable");
		if (options.status !== undefined) {
			return { ok: false, status: options.status, text: async () => "" };
		}
		if (Array.isArray(options.failYears) && options.failYears.includes(year)) {
			return { ok: false, status: 500, text: async () => "" };
		}
		if (options.body !== undefined) {
			return { ok: true, status: 200, text: async () => options.body };
		}
		if (options.unpublished !== undefined && year === options.unpublished) {
			// The real dataset pre-creates the file: an unpublished year answers 200 with an
			// empty days array. A 404 means the same thing and is tested separately.
			if (options.unpublishedAs404 === true) return { ok: false, status: 404, text: async () => "" };
			return { ok: true, status: 200, text: async () => sourceDocument(year, [], []) };
		}
		return { ok: true, status: 200, text: async () => sourceDocument(year) };
	};
	return { fetchImpl, urls };
}

// ── pure parsing ────────────────────────────────────────────────────────────

test("parseSourceDocument reads a year, its papers and its days", () => {
	const parsed = parseSourceDocument(sourceDocument(2026, ["2026-10-01", "2026-10-02"], ["2026-10-10"]));
	assert.equal(parsed.year, 2026);
	assert.deepEqual(parsed.papers, ["https://www.gov.cn/zhengce/2026"]);
	assert.deepEqual(parsed.days, [
		{ date: "2026-10-01", isOffDay: true, name: "节假日" },
		{ date: "2026-10-02", isOffDay: true, name: "节假日" },
		{ date: "2026-10-10", isOffDay: false, name: "调休" },
	]);
});

test("parseSourceDocument accepts JSON text and drops entries it cannot trust", () => {
	// The document arrives over the network, so every field is untrusted: a truncated or
	// corrupted response must degrade to fewer known holidays, never to an exception.
	const parsed = parseSourceDocument(JSON.stringify({
		year: 2026,
		papers: [42, "", "  https://example.gov.cn/notice  ", null],
		days: [
			{ date: "2026-10-01", isOffDay: true },
			{ date: "2026-02-30", isOffDay: true },
			{ date: "not-a-date", isOffDay: true },
			{ date: "2026-10-02" },
			{ date: "2026-10-03", isOffDay: "yes" },
			null,
			"garbage",
		],
	}));
	assert.deepEqual(parsed.days, [{ date: "2026-10-01", isOffDay: true }]);
	// A paper URL is display-only; unusable ones are dropped, the usable one is trimmed.
	assert.deepEqual(parsed.papers, ["https://example.gov.cn/notice"]);
});

test("parseSourceDocument rejects a document that is not a calendar at all", () => {
	for (const raw of [null, 42, "[]", JSON.stringify({}), JSON.stringify({ days: "nope" })]) {
		assert.throws(() => parseSourceDocument(raw), undefined, String(raw));
	}
});

test("toCalendar splits closed days from make-up workdays and sorts them", () => {
	const calendar = toCalendar([
		{ date: "2026-10-03", isOffDay: true },
		{ date: "2026-10-01", isOffDay: true },
		{ date: "2026-10-10", isOffDay: false },
		{ date: "2026-10-01", isOffDay: true },
		{ date: "bad", isOffDay: true },
		{ date: "2026-10-04", isOffDay: "other" },
	]);
	assert.deepEqual(calendar.holidays, ["2026-10-01", "2026-10-03"]);
	assert.deepEqual(calendar.makeupWorkdays, ["2026-10-10"]);
});

test("mergeCalendars unions several years into one sorted calendar", () => {
	const merged = mergeCalendars(
		{ holidays: ["2026-01-01"], makeupWorkdays: ["2026-01-04"] },
		{ holidays: ["2025-01-01", "2026-01-01"], makeupWorkdays: [] },
		{ holidays: ["garbage"], makeupWorkdays: ["2025-01-26"] },
	);
	assert.deepEqual(merged.holidays, ["2025-01-01", "2026-01-01"]);
	assert.deepEqual(merged.makeupWorkdays, ["2025-01-26", "2026-01-04"]);
});

test("mergeOverride adds a manual date and moves it out of the other set", () => {
	// The point of the move: an operator correction must not be silently beaten by the
	// "holiday wins over make-up" precedence rule, which would happen if the date stayed
	// in both sets.
	const calendar = { holidays: ["2026-10-01"], makeupWorkdays: ["2026-10-10"] };
	const corrected = mergeOverride(calendar, { holidays: ["2026-10-10"] });
	assert.deepEqual(corrected.holidays, ["2026-10-01", "2026-10-10"]);
	assert.deepEqual(corrected.makeupWorkdays, [], "the date left the make-up set");

	const reopened = mergeOverride(calendar, { makeupWorkdays: ["2026-10-01"] });
	assert.deepEqual(reopened.holidays, [], "the date left the holiday set");
	assert.deepEqual(reopened.makeupWorkdays, ["2026-10-01", "2026-10-10"]);
});

test("mergeOverride ignores unusable dates and tolerates a missing calendar", () => {
	assert.deepEqual(mergeOverride(undefined, { holidays: ["2026-10-01", "nope"] }), {
		holidays: ["2026-10-01"],
		makeupWorkdays: [],
	});
	assert.deepEqual(mergeOverride({ holidays: ["2026-10-01"] }), {
		holidays: ["2026-10-01"],
		makeupWorkdays: [],
	});
});

// ── URLs and refresh policy ─────────────────────────────────────────────────

test("buildUrl expands the {year} placeholder or falls back to the source default", () => {
	assert.equal(buildUrl("", 2026), "https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/2026.json");
	assert.equal(buildUrl("https://example.com/{year}.json", 2026), "https://example.com/2026.json");
	assert.equal(buildUrl("  https://example.com/{year}.json  ", 2026), "https://example.com/2026.json");
	// An unknown source with no template has nowhere to fetch from.
	assert.equal(buildUrl("", 2026, "unknown-source"), undefined);
});

test("sourceUrls tries the CDN mirrors in order and ends at GitHub itself", () => {
	const urls = sourceUrls("", 2026);
	assert.ok(urls.length >= 2, "more than one mirror, so one slow host is not fatal");
	// The property that matters: jsDelivr first (fastest), GitHub raw last (most durable),
	// and every candidate expanded for the requested year.
	assert.match(urls[0], /^https:\/\/cdn\.jsdelivr\.net\//);
	assert.match(urls.at(-1), /^https:\/\/raw\.githubusercontent\.com\//);
	for (const url of urls) assert.ok(url.includes("/2026.json"), url);
	assert.deepEqual(urls, DEFAULT_SOURCE_URLS["holiday-cn"].map((url) => url.replace("{year}", "2026")));
	// A configured template replaces the source list entirely.
	assert.deepEqual(sourceUrls("https://example.com/{year}.json", 2025), ["https://example.com/2025.json"]);
});

test("needsRefresh ages the cache and notices a year it has never loaded", () => {
	const now = Date.parse("2026-10-29T00:00:00Z");
	assert.equal(needsRefresh({ fetchedAt: now, years: [2025, 2026] }, now, { cacheDays: 30, years: [2025, 2026] }), false);
	assert.equal(needsRefresh({ fetchedAt: now - 31 * DAY_MS, years: [2025, 2026] }, now, { cacheDays: 30 }), true);
	// An unpublished year is the normal case in November: it is worth one request.
	assert.equal(needsRefresh({ fetchedAt: now, years: [2025, 2026] }, now, { cacheDays: 30, years: [2025, 2026, 2027] }), true);
	// No cache at all always refreshes.
	assert.equal(needsRefresh({}, now, { cacheDays: 30 }), true);
});

test("yearsAround covers the previous year, this year and the next", () => {
	assert.deepEqual(yearsAround(Date.parse("2026-10-29T00:00:00Z")), [2025, 2026, 2027]);
	assert.deepEqual(yearsAround(Date.parse("2026-01-01T00:00:00Z")), [2025, 2026, 2027]);
});

// ── the calendar over a fake network ────────────────────────────────────────

test("a cold refresh fetches every requested year and caches them", async () => {
	const dir = await tempDir();
	try {
		const { fetchImpl, urls } = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		const status = await calendar.refresh({ years: [2025, 2026] });
		assert.equal(urls.length, 2, "one request per requested year");
		assert.deepEqual(status.years, [2025, 2026]);
		assert.equal(status.holidayCount, 2);
		assert.equal(status.makeupCount, 2);
		assert.equal(status.lastError, null);
		assert.equal(status.stale, false);
		assert.equal(calendar.ready(), true);
		assert.deepEqual([...calendar.holidays()].sort(), ["2025-01-01", "2026-01-01"]);
		assert.deepEqual([...calendar.makeupWorkdays()].sort(), ["2025-01-04", "2026-01-04"]);
		// The cache is on disk, so a restart does not re-download.
		const cached = JSON.parse(await readFile(join(dir, "calendar.json"), "utf8"));
		assert.equal(cached.source, "holiday-cn");
		assert.deepEqual(cached.years.map((entry) => entry.year), [2025, 2026]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a fresh cache performs no network I/O at all", async () => {
	const dir = await tempDir();
	try {
		const now = Date.parse("2026-10-29T00:00:00Z");
		const first = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl: first.fetchImpl, now: () => now });
		await calendar.refresh({ cacheDays: 30, years: [2025, 2026] });
		assert.equal(first.urls.length, 2);

		// Second refresh, same years, cache still younger than holidayCacheDays.
		calendar.now = () => now + DAY_MS;
		const second = fetchStub();
		calendar.fetchImpl = second.fetchImpl;
		await calendar.refresh({ cacheDays: 30, years: [2025, 2026] });
		assert.equal(second.urls.length, 0, "a restart inside the cache window re-downloads nothing");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a fresh cache missing a year re-asks that year alone", async () => {
	const dir = await tempDir();
	try {
		const now = Date.parse("2026-10-29T00:00:00Z");
		const first = fetchStub({ unpublished: 2027 });
		const calendar = new HolidayCalendar({ dir, fetchImpl: first.fetchImpl, now: () => now });
		await calendar.refresh({ cacheDays: 30, years: [2025, 2026, 2027] });
		assert.deepEqual(calendar.status().pendingYears, [2027]);

		// The cache is fresh, so only the year it lacks is worth a request. Asking for
		// every known year again would make each sync cost one request per year.
		const second = fetchStub({ unpublished: 2027 });
		calendar.fetchImpl = second.fetchImpl;
		const status = await calendar.refresh({ cacheDays: 30, years: [2025, 2026, 2027] });
		assert.deepEqual(second.urls.map((url) => /(\d{4})\.json$/.exec(url)[1]), ["2027"]);
		assert.deepEqual(status.years, [2025, 2026]);
		assert.deepEqual(status.pendingYears, [2027]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a published year stops being pending on the next sync", async () => {
	// This is the November moment: the notice lands and the year becomes usable without
	// a restart, which is the whole reason pending years are not recorded as settled.
	const dir = await tempDir();
	try {
		const now = Date.parse("2026-11-20T00:00:00Z");
		const first = fetchStub({ unpublished: 2027 });
		const calendar = new HolidayCalendar({ dir, fetchImpl: first.fetchImpl, now: () => now });
		await calendar.refresh({ cacheDays: 30, years: [2026, 2027] });
		assert.deepEqual(calendar.status().pendingYears, [2027]);
		assert.equal(calendar.holidays().has("2027-01-01"), false);

		const later = fetchStub();
		calendar.fetchImpl = later.fetchImpl;
		const status = await calendar.refresh({ cacheDays: 30, years: [2026, 2027] });
		assert.deepEqual(status.pendingYears, [], "the year is published now");
		assert.deepEqual(status.years, [2026, 2027]);
		assert.equal(calendar.holidays().has("2027-01-01"), true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a stale refresh re-asks only the newest loaded year and any missing year", async () => {
	const dir = await tempDir();
	try {
		let now = Date.parse("2026-10-29T00:00:00Z");
		const first = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl: first.fetchImpl, now: () => now });
		await calendar.refresh({ years: [2024, 2025, 2026] });
		assert.equal(first.urls.length, 3);

		// Past the cache window, with 2027 not yet published. Asking blindly would cost four
		// requests; a settled past year is already known and cannot change.
		now += 40 * DAY_MS;
		const second = fetchStub();
		calendar.fetchImpl = second.fetchImpl;
		await calendar.refresh({ cacheDays: 30, years: [2024, 2025, 2026, 2027] });
		assert.equal(second.urls.length, 2, "only 2026 and 2027 were asked for");
		assert.deepEqual(second.urls.map((url) => /(\d{4})\.json$/.exec(url)[1]), ["2026", "2027"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("force re-fetches every requested year even when the cache is fresh", async () => {
	const dir = await tempDir();
	try {
		const now = Date.parse("2026-10-29T00:00:00Z");
		const first = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl: first.fetchImpl, now: () => now });
		await calendar.refresh({ years: [2025, 2026] });

		const forced = fetchStub();
		calendar.fetchImpl = forced.fetchImpl;
		// "Sync now" in Settings: the operator asked, so settled years are not skipped.
		await calendar.refresh({ force: true, years: [2025, 2026] });
		assert.equal(forced.urls.length, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an unpublished year is pending, not loaded and not an error", async () => {
	const dir = await tempDir();
	try {
		const { fetchImpl, urls } = fetchStub({ unpublished: 2027 });
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		const status = await calendar.refresh({ years: [2025, 2026, 2027] });
		assert.equal(urls.length, 3, "the year was still asked for");
		assert.deepEqual(status.years, [2025, 2026], "an unpublished year holds no dates");
		// Pending is what keeps the November notice landing on the next sync instead of
		// waiting out the cache age: the year is named so Settings can say so, but it is
		// deliberately not "loaded".
		assert.deepEqual(status.pendingYears, [2027]);
		assert.equal(status.lastError, null, "a missing year is expected, not a failure");
		assert.equal(calendar.ready(), true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a 404 for an unpublished year means exactly the same as an empty document", async () => {
	const dir = await tempDir();
	try {
		const { fetchImpl } = fetchStub({ unpublished: 2027, unpublishedAs404: true });
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		const status = await calendar.refresh({ years: [2026, 2027] });
		assert.deepEqual(status.years, [2026]);
		assert.deepEqual(status.pendingYears, [2027]);
		assert.equal(status.lastError, null);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("concurrent refreshes share one run", async () => {
	const dir = await tempDir();
	try {
		const { fetchImpl, urls } = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		// The Settings page and the mount refresh can overlap; they must not double-fetch.
		await Promise.all([
			calendar.refresh({ force: true, years: [2025] }),
			calendar.refresh({ force: true, years: [2025] }),
			calendar.refresh({ force: true, years: [2025] }),
		]);
		assert.equal(urls.length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// ── resilience: routing must never break on the network ────────────────────

test("a fetch failure yields an empty calendar and a status, never an exception", async () => {
	const dir = await tempDir();
	try {
		for (const options of [
			{ offline: true },
			{ status: 500 },
			{ body: "this is not json" },
			{ body: JSON.stringify({ nope: true }) },
		]) {
			const { fetchImpl } = fetchStub(options);
			const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
			const status = await calendar.refresh({ years: [2025] });
			assert.equal(calendar.ready(), false, JSON.stringify(options));
			assert.equal(status.holidayCount, 0);
			assert.equal(status.makeupCount, 0);
			assert.equal(status.lastError !== null, true, "the failure is reported, not hidden");
			assert.deepEqual([...calendar.holidays()], [], "routing falls back to the weekday rule");
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a failed refresh keeps serving the calendar it already had", async () => {
	const dir = await tempDir();
	try {
		let now = Date.parse("2026-10-29T00:00:00Z");
		const first = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl: first.fetchImpl, now: () => now });
		await calendar.refresh({ years: [2025, 2026] });
		assert.equal(calendar.holidays().has("2026-01-01"), true);

		// The network dies later. The holiday set must survive, because a routing decision
		// that forgot a holiday would rank a closed day as peak. 2027 is unpublished, so the
		// refresh genuinely has a year it could not get — that is what makes the failure
		// reportable rather than invisible.
		now += 40 * DAY_MS;
		calendar.fetchImpl = fetchStub({ offline: true }).fetchImpl;
		const status = await calendar.refresh({ cacheDays: 30, years: [2025, 2026, 2027] });
		assert.equal(calendar.holidays().has("2026-01-01"), true);
		assert.equal(status.holidayCount, 2);
		assert.equal(status.stale, true, "the age of the cache is still reported");
		assert.match(String(status.lastError), /unavailable/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an offline refresh of an already-complete year set keeps the cache and stays quiet", async () => {
	// The newest loaded year is always re-asked, so a failure there is not counted as a
	// missing year when the cache already holds it: the data is intact, only its age is
	// out of date. `stale` is the honest signal here; there is nothing new to report.
	const dir = await tempDir();
	try {
		let now = Date.parse("2026-10-29T00:00:00Z");
		const first = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl: first.fetchImpl, now: () => now });
		await calendar.refresh({ years: [2025, 2026] });
		now += 40 * DAY_MS;
		const failures = [];
		calendar.fetchImpl = fetchStub({ offline: true }).fetchImpl;
		calendar.logger = { warn: (...args) => failures.push(args.join(" ")) };
		const status = await calendar.refresh({ cacheDays: 30, years: [2025, 2026] });
		assert.equal(status.holidayCount, 2, "the cache still answers");
		assert.equal(status.stale, true);
		assert.equal(status.lastError, null, "no year is actually missing");
		assert.deepEqual(failures, [], "a cache-hit failure is not escalated to a warning");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a corrupt cache file is ignored instead of thrown", async () => {
	const dir = await tempDir();
	try {
		await writeFile(join(dir, "calendar.json"), "{ this is not json", "utf8");
		const { fetchImpl } = fetchStub({ offline: true });
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		assert.equal(await calendar.load(), false);
		const status = await calendar.refresh({ years: [2026] });
		assert.equal(calendar.ready(), false);
		assert.equal(status.holidayCount, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a cache written by a different source is not reused", async () => {
	const dir = await tempDir();
	try {
		await writeFile(join(dir, "calendar.json"), JSON.stringify({
			version: 1,
			source: "some-other-source",
			fetchedAt: Date.parse("2026-10-29T00:00:00Z"),
			years: [{ year: 2026, holidays: ["2026-10-01"], makeupWorkdays: [], papers: [] }],
		}), "utf8");
		const { fetchImpl } = fetchStub({ offline: true });
		const calendar = new HolidayCalendar({ dir, fetchImpl, source: "holiday-cn" });
		assert.equal(await calendar.load(), false, "another source's dates are not this source's");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an unwritable data directory warns but still serves the calendar in memory", async () => {
	const dir = await tempDir();
	try {
		const warnings = [];
		const { fetchImpl } = fetchStub();
		const calendar = new HolidayCalendar({
			dir,
			fetchImpl,
			now: () => Date.parse("2026-10-29T00:00:00Z"),
			logger: { warn: (...args) => warnings.push(args.join(" ")) },
		});
		// A read-only data directory must not break routing: the calendar is a cache, not
		// a requirement.
		await chmod(dir, 0o500);
		const status = await calendar.refresh({ years: [2026] });
		await chmod(dir, 0o700);
		assert.equal(calendar.ready(), true);
		assert.equal(status.holidayCount, 1);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /holiday cache/);
	} finally {
		await chmod(dir, 0o700).catch(() => {});
		await rm(dir, { recursive: true, force: true });
	}
});

test("reconfigure switches source and drops the years loaded from the old one", async () => {
	const dir = await tempDir();
	try {
		const { fetchImpl } = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		await calendar.refresh({ years: [2026] });
		assert.equal(calendar.ready(), true);

		assert.equal(calendar.reconfigure({ source: "holiday-cn", urlTemplate: "" }), false, "no change");
		assert.equal(calendar.ready(), true);

		// Mixing two sources' dates would produce a calendar nobody can reason about.
		assert.equal(calendar.reconfigure({ source: "another-source" }), true);
		assert.equal(calendar.ready(), false);
		assert.equal(calendar.status().source, "another-source");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("an injected template is used for every year and is recorded as the source", async () => {
	const dir = await tempDir();
	try {
		const { fetchImpl, urls } = fetchStub();
		const calendar = new HolidayCalendar({
			dir,
			fetchImpl,
			urlTemplate: "https://example.com/cal/{year}.json",
			now: () => Date.parse("2026-10-29T00:00:00Z"),
		});
		const status = await calendar.refresh({ years: [2026] });
		assert.deepEqual(urls, ["https://example.com/cal/2026.json"]);
		assert.deepEqual(status.papers, ["https://www.gov.cn/zhengce/2026"]);
		assert.equal(status.years[0], 2026);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

// ── current-year figures (Settings headline) ────────────────────────────────

test("status reports the current year's counts separately from the whole loaded set", async () => {
	const dir = await tempDir();
	try {
		// Two years with deliberately different volumes, so a bug that reports the whole
		// set as "this year" cannot accidentally pass.
		const { fetchImpl } = fetchStub();
		const calendar = new HolidayCalendar({
			dir,
			fetchImpl: async (url) => {
				const year = Number(/(\d{4})\.json$/.exec(url)[1]);
				const offDays = year === 2025
					? ["2025-01-01", "2025-01-02", "2025-01-03", "2025-01-04"]
					: ["2026-10-01"];
				const workDays = year === 2025 ? ["2025-01-26"] : [];
				return { ok: true, status: 200, text: async () => sourceDocument(year, offDays, workDays) };
			},
			now: () => Date.parse("2026-10-29T00:00:00Z"),
		});
		await calendar.refresh({ years: [2025, 2026] });
		const status = calendar.status();
		assert.equal(status.currentYear, 2026, "the year comes from the clock when not given");
		assert.equal(status.currentHolidayCount, 1, "2026's single holiday");
		assert.equal(status.currentMakeupCount, 0);
		// The whole-set fields still describe everything loaded: routing consumes all of it.
		assert.deepEqual(status.years, [2025, 2026]);
		assert.equal(status.holidayCount, 5);
		assert.equal(status.makeupCount, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("options.year overrides the clock for the current-year figures", async () => {
	const dir = await tempDir();
	try {
		const { fetchImpl } = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		await calendar.refresh({ years: [2025, 2026] });
		const status = calendar.status({ year: 2025 });
		assert.equal(status.currentYear, 2025);
		assert.equal(status.currentHolidayCount, 1);
		assert.equal(status.currentMakeupCount, 1);
		// Asking about another year must not change what the whole-set fields say.
		assert.deepEqual(status.years, [2025, 2026]);
		assert.equal(status.holidayCount, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a year that is not loaded reports zero rather than borrowing a neighbour's counts", async () => {
	const dir = await tempDir();
	try {
		const { fetchImpl } = fetchStub({ unpublished: 2027 });
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		await calendar.refresh({ years: [2025, 2026, 2027] });
		// 2027 is pending, not loaded: "nothing known for this year" is the honest answer.
		// Falling back to 2026 would tell the reader today's calendar is covered when it is not.
		const pending = calendar.status({ year: 2027 });
		assert.equal(pending.currentYear, 2027);
		assert.equal(pending.currentHolidayCount, 0);
		assert.equal(pending.currentMakeupCount, 0);
		assert.deepEqual(pending.pendingYears, [2027]);
		assert.equal(pending.holidayCount, 2, "the loaded years are untouched");

		// A year never mentioned by the source behaves the same way.
		const unknown = calendar.status({ year: 2030 });
		assert.equal(unknown.currentYear, 2030);
		assert.equal(unknown.currentHolidayCount, 0);
		assert.equal(unknown.currentMakeupCount, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the current-year fields do not disturb any whole-set field", async () => {
	// The regression that matters: routing reads the whole set through holidays() and
	// makeupWorkdays(), so status() adding a per-year view must leave both untouched.
	const dir = await tempDir();
	try {
		const { fetchImpl } = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		await calendar.refresh({ years: [2025, 2026] });
		const before = {
			holidays: [...calendar.holidays()].sort(),
			makeup: [...calendar.makeupWorkdays()].sort(),
			status: calendar.status(),
		};
		// Poll it the way the Settings page does, in several years.
		for (const year of [2025, 2026, 2027, 2030]) calendar.status({ year });
		const after = {
			holidays: [...calendar.holidays()].sort(),
			makeup: [...calendar.makeupWorkdays()].sort(),
			status: calendar.status(),
		};
		assert.deepEqual(after.holidays, before.holidays, "routing still sees every loaded year");
		assert.deepEqual(after.makeup, before.makeup);
		assert.deepEqual(after.status, before.status);
		assert.deepEqual(after.status.years, [2025, 2026]);
		assert.equal(after.status.holidayCount, 2);
		assert.equal(after.status.makeupCount, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("status is a pure read", async () => {
	const dir = await tempDir();
	try {
		const { fetchImpl } = fetchStub();
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		await calendar.refresh({ years: [2025, 2026] });
		const first = calendar.status({ year: 2026 });
		const second = calendar.status({ year: 2026 });
		assert.deepEqual(second, first);
		// No cache write, no new loaded years, no pending change, no error recorded.
		assert.equal(calendar.byYear.size, 2);
		assert.equal(calendar.pending.size, 0);
		assert.equal(calendar.lastError, undefined);
		const cached = JSON.parse(await readFile(join(dir, "calendar.json"), "utf8"));
		assert.equal(cached.fetchedAt, calendar.fetchedAt, "status did not rewrite the cache");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a fresh calendar reports the current year with zero counts", async () => {
	// The cold-start state: nothing loaded yet, but the payload shape is already complete
	// so the Settings card never has to branch on it.
	const dir = await tempDir();
	try {
		const { fetchImpl } = fetchStub({ offline: true });
		const calendar = new HolidayCalendar({ dir, fetchImpl, now: () => Date.parse("2026-10-29T00:00:00Z") });
		const status = calendar.status();
		assert.equal(status.currentYear, 2026);
		assert.equal(status.currentHolidayCount, 0);
		assert.equal(status.currentMakeupCount, 0);
		assert.deepEqual(status.years, []);
		assert.equal(status.holidayCount, 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the current-year counts filter by date prefix, not by which bucket holds them", async () => {
	// A source is untrusted, and a document for 2026 could carry a stray 2027 date. The
	// per-year counts must be about the year, so a cross-year entry cannot inflate them —
	// while the whole-set figures still include everything that was loaded.
	const dir = await tempDir();
	try {
		const calendar = new HolidayCalendar({
			dir,
			now: () => Date.parse("2026-10-29T00:00:00Z"),
			fetchImpl: async (url) => {
				const year = Number(/(\d{4})\.json$/.exec(url)[1]);
				const days = [
					{ date: `${year}-10-01`, isOffDay: true },
					{ date: `${year + 1}-01-01`, isOffDay: true },
				];
				return { ok: true, status: 200, text: async () => JSON.stringify({ year, papers: [], days }) };
			},
		});
		await calendar.refresh({ years: [2026] });
		const status = calendar.status({ year: 2026 });
		assert.equal(status.currentHolidayCount, 1, "only the 2026 date counts for 2026");
		assert.equal(status.holidayCount, 2, "the whole set still holds both dates");
		assert.equal(calendar.holidays().has("2027-01-01"), true, "routing still sees the stray date");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
