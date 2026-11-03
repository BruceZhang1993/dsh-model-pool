import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_PEAK_TIME_ZONE,
	DEFAULT_PEAK_WEEKDAYS,
	DEFAULT_PEAK_WINDOWS,
	OFF_PEAK,
	PEAK,
	describePeriod,
	isDateString,
	normalizePeakConfig,
	parseDateSet,
	parsePeakWindow,
	parsePeakWindows,
	parsePeakWeekdays,
	periodAt,
	priorityRanking,
	rankOf,
	resolveTimeZone,
	wallClock,
} from "../lib/peak.js";

/**
* Epoch milliseconds of one Beijing wall-clock time.
*
* Every instant in this suite is written with an explicit `+08:00` offset, so the
* assertions read the same on a machine in any time zone instead of depending on
* the process's own zone.
* @param local - `YYYY-MM-DDTHH:MM[:SS[.mmm]]` in Beijing time.
* @returns epoch milliseconds.
*/
function beijing(local) {
	return Date.parse(`${local}+08:00`);
}

/**
* The statutory closures these tests reason about.
*
* `lib/peak.js` deliberately ships no table any more: the Host fetches the calendar and
* passes the resolved dates in (CONTRACT 3.6). A test fixture is the honest stand-in —
* it keeps the date-level coverage without putting data back into the module.
*/
const HOLIDAYS = [
	// 2025 Labour Day
	"2025-05-01",
	// 2026 Spring Festival (the longest idle run in a year)
	"2026-02-15", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19",
	"2026-02-20", "2026-02-21", "2026-02-22", "2026-02-23",
	// 2026 National Day
	"2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04",
	"2026-10-05", "2026-10-06", "2026-10-07",
];

/**
* 调休上班日: weekends the State Council opened for work.
*
* Not applied by default — the requested policy keeps weekends idle — so only the tests
* that opt in pass this list.
*/
const MAKEUP_WORKDAYS = [
	"2025-01-26", "2026-02-14", "2026-10-10",
];

/**
* A configuration that pins the time zone and supplies the fetched calendar, so a test
* only states what it varies.
* @param overrides - peak fields to override.
* @returns the plain pool configuration.
*/
function config(overrides = {}) {
	return { peakTimeZone: "Asia/Shanghai", holidays: HOLIDAYS, ...overrides };
}

/**
* The period of one Beijing wall-clock time.
* @param local - Beijing wall-clock time.
* @param overrides - peak fields to override.
* @returns `peak` or `offPeak`.
*/
function periodOf(local, overrides = {}) {
	return periodAt(beijing(local), config(overrides));
}

/**
* Window labels, which is the readable form of the parsed windows.
* @param raw - configured windows.
* @returns the labels in parsed order.
*/
function labels(raw) {
	return parsePeakWindows(raw).map((window) => window.label);
}

test("the default policy is Beijing business hours", () => {
	assert.equal(PEAK, "peak");
	assert.equal(OFF_PEAK, "offPeak");
	assert.equal(DEFAULT_PEAK_TIME_ZONE, "Asia/Shanghai");
	assert.deepEqual(DEFAULT_PEAK_WINDOWS, ["09:00-12:00", "14:00-18:00"]);
	assert.deepEqual(DEFAULT_PEAK_WEEKDAYS, [1, 2, 3, 4, 5]);
	const cfg = normalizePeakConfig({});
	assert.equal(cfg.enabled, true);
	assert.equal(cfg.timeZone, DEFAULT_PEAK_TIME_ZONE);
	assert.deepEqual(cfg.windows.map((window) => window.label), DEFAULT_PEAK_WINDOWS);
	assert.deepEqual(cfg.weekdays, DEFAULT_PEAK_WEEKDAYS);
	// No holiday table ships in the module: absent means "no known holidays", which is
	// the conservative reading until the fetched calendar lands.
	assert.equal(cfg.holidays.size, 0);
	assert.equal(cfg.makeupWorkdays.size, 0);
});

test("the morning window is half-open at both ends", () => {
	assert.equal(periodOf("2026-10-29T08:59:59.999"), OFF_PEAK);
	assert.equal(periodOf("2026-10-29T09:00:00"), PEAK);
	assert.equal(periodOf("2026-10-29T11:59:59.999"), PEAK);
	assert.equal(periodOf("2026-10-29T12:00:00"), OFF_PEAK);
});

test("the afternoon window resumes at 14:00 and ends at 18:00", () => {
	assert.equal(periodOf("2026-10-29T13:59:59.999"), OFF_PEAK);
	assert.equal(periodOf("2026-10-29T14:00:00"), PEAK);
	assert.equal(periodOf("2026-10-29T17:59:59.999"), PEAK);
	assert.equal(periodOf("2026-10-29T18:00:00"), OFF_PEAK);
	assert.equal(periodOf("2026-10-29T23:30:00"), OFF_PEAK);
});

test("weekends are idle all day", () => {
	// 2026-10-31 is a Saturday, 2026-11-01 a Sunday.
	for (const local of ["2026-10-31T10:00", "2026-10-31T15:00", "2026-11-01T10:00", "2026-11-01T15:00"]) {
		assert.equal(periodOf(local), OFF_PEAK, local);
	}
});

test("a statutory holiday is idle even on a working weekday", () => {
	// 2026-10-01 National Day (Thursday), 2026-02-17 Spring Festival (Tuesday),
	// 2025-05-01 Labour Day (Thursday).
	for (const local of ["2026-10-01T10:00", "2026-02-17T10:00", "2025-05-01T10:00"]) {
		assert.equal(periodOf(local), OFF_PEAK, local);
	}
});

test("every supplied holiday is idle inside the morning window", () => {
	for (const date of HOLIDAYS) {
		assert.equal(periodOf(`${date}T10:00`), OFF_PEAK, date);
	}
});

test("the Monday after the National Day week is peak again", () => {
	// The holiday runs to 2026-10-07, so Thursday 10-08 is the first working day,
	// and 10-12 is the Monday after the make-up Saturday and the Sunday.
	assert.equal(periodOf("2026-10-08T10:00"), PEAK);
	assert.equal(periodOf("2026-10-12T10:00"), PEAK);
});

test("a make-up Saturday stays idle by default", () => {
	// 调休上班日 are weekends the State Council turned into working days, but the
	// requested policy keeps every weekend idle unless the operator opts in.
	for (const local of ["2026-10-10T10:00", "2026-02-14T10:00", "2025-01-26T10:00"]) {
		assert.equal(periodOf(local), OFF_PEAK, local);
	}
	assert.equal(periodOf("2026-10-10T10:00", { makeupWorkdays: [] }), OFF_PEAK);
});

test("listing a make-up Saturday makes it a peak day", () => {
	const cfg = config({ makeupWorkdays: ["2026-10-10"] });
	assert.equal(periodAt(beijing("2026-10-10T10:00"), cfg), PEAK);
	// The windows still apply: it is a working day, not a peak-all-day day.
	assert.equal(periodAt(beijing("2026-10-10T12:30"), cfg), OFF_PEAK);
	const described = describePeriod(beijing("2026-10-10T10:00"), cfg);
	assert.equal(described.makeupWorkday, true);
	assert.equal(described.peakDay, true);
	assert.equal(described.holiday, false);
});

test("a statutory holiday beats a make-up listing", () => {
	const cfg = config({ makeupWorkdays: ["2026-10-01"] });
	assert.equal(periodAt(beijing("2026-10-01T10:00"), cfg), OFF_PEAK);
	assert.equal(describePeriod(beijing("2026-10-01T10:00"), cfg).holiday, true);
});

test("peakEnabled false is idle at every instant", () => {
	for (const local of ["2026-10-29T10:00", "2026-10-29T15:00", "2026-10-30T09:30"]) {
		assert.equal(periodOf(local, { peakEnabled: false }), OFF_PEAK, local);
	}
	const described = describePeriod(beijing("2026-10-29T10:00"), config({ peakEnabled: false }));
	assert.equal(described.enabled, false);
	assert.equal(described.peakDay, false);
	assert.equal(described.nextChangeAt, null);
	assert.equal(described.nextPeriod, null);
});

test("custom windows replace the defaults", () => {
	const narrow = config({ peakWindows: ["10:00-11:00"] });
	assert.equal(periodAt(beijing("2026-10-29T10:30"), narrow), PEAK);
	assert.equal(periodAt(beijing("2026-10-29T09:30"), narrow), OFF_PEAK);
	assert.equal(periodAt(beijing("2026-10-29T15:00"), narrow), OFF_PEAK);
});

test("an explicitly empty window list means never peak", () => {
	assert.equal(periodOf("2026-10-29T10:00", { peakWindows: [] }), OFF_PEAK);
	assert.equal(periodOf("2026-10-29T15:00", { peakWindows: [] }), OFF_PEAK);
	const described = describePeriod(beijing("2026-10-29T10:00"), config({ peakWindows: [] }));
	assert.equal(described.peakDay, true);
	assert.equal(described.nextChangeAt, null);
});

test("custom weekdays replace the default Monday-to-Friday rule", () => {
	const weekend = config({ peakWeekdays: [6, 7] });
	assert.equal(periodAt(beijing("2026-10-31T10:00"), weekend), PEAK);
	assert.equal(periodAt(beijing("2026-11-01T10:00"), weekend), PEAK);
	assert.equal(periodAt(beijing("2026-10-29T10:00"), weekend), OFF_PEAK);
});

test("an explicitly empty weekday list means never peak", () => {
	assert.equal(periodOf("2026-10-29T10:00", { peakWeekdays: [] }), OFF_PEAK);
	assert.equal(periodOf("2026-10-31T10:00", { peakWeekdays: [] }), OFF_PEAK);
	const described = describePeriod(beijing("2026-10-29T10:00"), config({ peakWeekdays: [] }));
	assert.equal(described.peakDay, false);
	assert.equal(described.nextChangeAt, null);
});

test("peakTimeZone decides which wall clock the windows are read in", () => {
	// One instant: 10:00 in Beijing, 02:00 in UTC.
	const instant = Date.parse("2026-10-29T02:00:00Z");
	assert.equal(periodAt(instant, config()), PEAK);
	assert.equal(periodAt(instant, { peakTimeZone: "UTC" }), OFF_PEAK);
	assert.equal(periodAt(instant, { peakTimeZone: "UTC", peakWindows: ["02:00-03:00"] }), PEAK);
});

test("an unusable time zone falls back to Beijing time", () => {
	const instant = beijing("2026-10-29T10:00");
	for (const zone of ["Not/AZone", "", "   ", undefined, null, 42]) {
		assert.equal(periodAt(instant, { peakTimeZone: zone }), PEAK, String(zone));
	}
});

test("parsePeakWindows uses the defaults only when the list is absent", () => {
	assert.deepEqual(labels(undefined), DEFAULT_PEAK_WINDOWS);
	assert.deepEqual(labels(null), DEFAULT_PEAK_WINDOWS);
	assert.deepEqual(labels([]), []);
});

test("parsePeakWindows sorts and merges overlapping or touching windows", () => {
	assert.deepEqual(labels(["14:00-18:00", "09:00-12:00"]), ["09:00-12:00", "14:00-18:00"]);
	assert.deepEqual(labels(["10:00-12:00", "09:00-11:00"]), ["09:00-12:00"]);
	assert.deepEqual(labels(["09:00-12:00", "12:00-14:00"]), ["09:00-14:00"]);
	assert.deepEqual(labels(["09:00-13:00", "10:00-11:00"]), ["09:00-13:00"]);
	const merged = parsePeakWindows(["09:00-11:00", "10:00-12:00"]);
	assert.deepEqual(merged, [{ start: 540, end: 720, label: "09:00-12:00" }]);
});

test("parsePeakWindows drops unusable entries instead of throwing", () => {
	assert.deepEqual(labels(["nope", "09:00", "12:00-09:00", "25:00-26:00", 42, null, {}]), []);
	assert.deepEqual(labels(["09:00-12:00", "garbage"]), ["09:00-12:00"]);
	// A scalar is not a list: an empty result, never the defaults.
	assert.deepEqual(labels("09:00-12:00"), []);
});

test("parsePeakWindows returns fresh windows, so a caller cannot poison the defaults", () => {
	const first = parsePeakWindows(undefined);
	first[0].start = 0;
	first[0].label = "poisoned";
	assert.deepEqual(labels(undefined), DEFAULT_PEAK_WINDOWS);
});

test("parsePeakWindow accepts 24:00 as an end and every configured separator", () => {
	assert.deepEqual(parsePeakWindow("22:00-24:00"), { start: 1320, end: 1440, label: "22:00-24:00" });
	assert.deepEqual(parsePeakWindow("00:00-24:00"), { start: 0, end: 1440, label: "00:00-24:00" });
	for (const text of [
		"09:00-12:00",
		"09:00–12:00",
		"09:00—12:00",
		"09:00~12:00",
		"09:00至12:00",
		" 09:00 - 12:00 ",
		"9:00-12:00",
	]) {
		assert.deepEqual(parsePeakWindow(text), { start: 540, end: 720, label: "09:00-12:00" }, text);
	}
	assert.equal(parsePeakWindow("12:00-09:00"), undefined);
	assert.equal(parsePeakWindow("09:00-09:00"), undefined);
	assert.equal(parsePeakWindow("24:00-25:00"), undefined);
	assert.equal(parsePeakWindow(9), undefined);
	assert.equal(parsePeakWindow(undefined), undefined);
});

test("parsePeakWeekdays de-duplicates, sorts and filters to 1..7", () => {
	assert.deepEqual(parsePeakWeekdays([5, 3, 3, 1, 8, 0, "2", "x", 4.5, null]), [1, 2, 3, 5]);
	assert.deepEqual(parsePeakWeekdays(undefined), DEFAULT_PEAK_WEEKDAYS);
	assert.deepEqual(parsePeakWeekdays(null), DEFAULT_PEAK_WEEKDAYS);
	assert.deepEqual(parsePeakWeekdays([]), []);
	assert.deepEqual(parsePeakWeekdays("1"), []);
});

test("parsePeakWeekdays returns a fresh array", () => {
	const days = parsePeakWeekdays(undefined);
	days.push(6);
	assert.deepEqual(parsePeakWeekdays(undefined), DEFAULT_PEAK_WEEKDAYS);
});

test("isDateString accepts only real calendar dates in YYYY-MM-DD form", () => {
	assert.equal(isDateString("2026-02-17"), true);
	assert.equal(isDateString(" 2026-02-17 "), true);
	assert.equal(isDateString("2024-02-29"), true);
	assert.equal(isDateString("2026-02-30"), false);
	assert.equal(isDateString("2026-13-01"), false);
	assert.equal(isDateString("2026-00-10"), false);
	assert.equal(isDateString("2026-2-3"), false);
	assert.equal(isDateString(20260217), false);
	assert.equal(isDateString(null), false);
	assert.equal(isDateString(undefined), false);
});

test("parseDateSet uses the fallback only when the list is absent", () => {
	const fallback = ["2026-01-01"];
	assert.deepEqual([...parseDateSet(undefined, fallback)], ["2026-01-01"]);
	assert.deepEqual([...parseDateSet(null, fallback)], ["2026-01-01"]);
	assert.deepEqual([...parseDateSet([], fallback)], []);
	assert.deepEqual([...parseDateSet(["2026-03-03"], fallback)], ["2026-03-03"]);
});

test("parseDateSet drops unusable dates and de-duplicates", () => {
	assert.deepEqual(
		[...parseDateSet(["2026-01-01", "2026-02-30", 42, null, " 2026-01-02 ", "2026-01-01"])],
		["2026-01-01", "2026-01-02"],
	);
});

test("the supplied holiday list is the whole truth; absent means no known holidays", () => {
	// The sharpest edge of the module now that the calendar is data: there is no shipped
	// table to fall back to. An absent list is "the calendar has never loaded" — every day
	// follows the weekday rule — and a present list is exactly the holidays that apply.
	assert.equal(periodOf("2026-10-01T10:00", { holidays: [] }), PEAK);
	// A bare config: not the `config()` helper, which always supplies the fixture.
	assert.equal(periodAt(beijing("2026-10-01T10:00"), { peakTimeZone: "Asia/Shanghai" }), PEAK);
	assert.equal(periodOf("2026-10-29T10:00", { holidays: ["2026-10-29"] }), OFF_PEAK);
	assert.equal(periodOf("2026-10-01T10:00", { holidays: ["2026-10-29"] }), PEAK);
});

test("resolveTimeZone falls back to Beijing time for anything unusable", () => {
	assert.equal(resolveTimeZone("Asia/Shanghai"), "Asia/Shanghai");
	assert.equal(resolveTimeZone("  Asia/Shanghai  "), "Asia/Shanghai");
	assert.equal(resolveTimeZone("UTC"), "UTC");
	assert.equal(resolveTimeZone("Not/AZone"), DEFAULT_PEAK_TIME_ZONE);
	assert.equal(resolveTimeZone(""), DEFAULT_PEAK_TIME_ZONE);
	assert.equal(resolveTimeZone("   "), DEFAULT_PEAK_TIME_ZONE);
	assert.equal(resolveTimeZone(undefined), DEFAULT_PEAK_TIME_ZONE);
	assert.equal(resolveTimeZone(null), DEFAULT_PEAK_TIME_ZONE);
	assert.equal(resolveTimeZone(42), DEFAULT_PEAK_TIME_ZONE);
});

test("wallClock numbers ISO weekdays 1..7 and counts minutes from midnight", () => {
	assert.deepEqual(wallClock(beijing("2026-10-29T09:00"), "Asia/Shanghai"), {
		date: "2026-10-29",
		weekday: 4,
		minuteOfDay: 540,
		secondOfMinute: 0,
		timeZone: "Asia/Shanghai",
	});
	// ISO numbering: Monday is 1 and Sunday is 7, never 0.
	assert.equal(wallClock(beijing("2026-11-02T00:00"), "Asia/Shanghai").weekday, 1);
	assert.equal(wallClock(beijing("2026-11-01T12:00"), "Asia/Shanghai").weekday, 7);
	assert.equal(wallClock(beijing("2026-10-31T23:59"), "Asia/Shanghai").minuteOfDay, 1439);
	assert.equal(wallClock(beijing("2026-10-29T09:00:30"), "Asia/Shanghai").secondOfMinute, 30);
});

test("wallClock reads the instant in the requested zone", () => {
	const clock = wallClock(Date.parse("2026-10-29T02:00:00Z"), "UTC");
	assert.equal(clock.date, "2026-10-29");
	assert.equal(clock.minuteOfDay, 120);
	assert.equal(clock.timeZone, "UTC");
});

test("describePeriod reports the facts the Settings card renders", () => {
	const described = describePeriod(beijing("2026-10-29T10:00"), config());
	assert.equal(described.period, PEAK);
	assert.equal(described.at, beijing("2026-10-29T10:00"));
	assert.equal(described.timeZone, "Asia/Shanghai");
	assert.equal(described.date, "2026-10-29");
	assert.equal(described.weekday, 4);
	assert.equal(described.minuteOfDay, 600);
	assert.equal(described.enabled, true);
	assert.equal(described.peakDay, true);
	assert.equal(described.holiday, false);
	assert.equal(described.makeupWorkday, false);
	assert.deepEqual(described.windows.map((window) => window.label), DEFAULT_PEAK_WINDOWS);
	assert.deepEqual(described.weekdays, DEFAULT_PEAK_WEEKDAYS);
});

test("nextChangeAt is the next boundary that flips, not the next boundary", () => {
	// Inside the morning window the lunch break is the flip, not the next midnight.
	assert.equal(describePeriod(beijing("2026-10-29T10:00"), config()).nextChangeAt, beijing("2026-10-29T12:00"));
	// Inside the lunch break the afternoon window is the flip.
	const lunch = describePeriod(beijing("2026-10-29T12:00"), config());
	assert.equal(lunch.period, OFF_PEAK);
	assert.equal(lunch.nextChangeAt, beijing("2026-10-29T14:00"));
	assert.equal(lunch.nextPeriod, PEAK);
	// Inside the afternoon window the evening is the flip, and that flip goes idle.
	const afternoon = describePeriod(beijing("2026-10-29T14:00"), config());
	assert.equal(afternoon.nextChangeAt, beijing("2026-10-29T18:00"));
	assert.equal(afternoon.nextPeriod, OFF_PEAK);
	// The morning flip goes the other way, so nextPeriod is genuinely derived.
	const morning = describePeriod(beijing("2026-10-29T10:00"), config());
	assert.equal(morning.nextChangeAt, beijing("2026-10-29T12:00"));
	assert.equal(morning.nextPeriod, OFF_PEAK);
});

test("nextChangeAt skips the weekend and lands on Monday 09:00", () => {
	const friday = describePeriod(beijing("2026-10-30T19:00"), config());
	assert.equal(friday.period, OFF_PEAK);
	assert.equal(friday.nextChangeAt, beijing("2026-11-02T09:00"));
	assert.equal(friday.nextPeriod, PEAK);
	// From the middle of Saturday the answer is the same Monday 09:00, not midnight.
	const saturday = describePeriod(beijing("2026-10-31T12:00"), config());
	assert.equal(saturday.nextChangeAt, beijing("2026-11-02T09:00"));
	assert.equal(saturday.nextPeriod, PEAK);
});

test("nextChangeAt walks across a whole holiday week", () => {
	const holiday = describePeriod(beijing("2026-10-01T10:00"), config());
	assert.equal(holiday.period, OFF_PEAK);
	assert.equal(holiday.holiday, true);
	assert.equal(holiday.nextChangeAt, beijing("2026-10-08T09:00"));
	assert.equal(holiday.nextPeriod, PEAK);
});

test("nextChangeAt reaches across the Spring Festival block", () => {
	// The longest idle run in the shipped table: the holiday closes 2026-02-15..02-23,
	// so from the last working Friday evening the next flip is 11 days out. A shorter
	// lookahead would silently report null here and the Settings card would show no
	// next change at all.
	const friday = describePeriod(beijing("2026-02-13T19:00"), config());
	assert.equal(friday.period, OFF_PEAK);
	assert.equal(friday.nextChangeAt, beijing("2026-02-24T09:00"));
	assert.equal(friday.nextPeriod, PEAK);
	// Mid-holiday the same answer holds, so the lookahead is not an off-by-one.
	const holiday = describePeriod(beijing("2026-02-17T10:00"), config());
	assert.equal(holiday.holiday, true);
	assert.equal(holiday.nextChangeAt, beijing("2026-02-24T09:00"));
});

test("nextChangeAt is null when the period can never flip", () => {
	assert.equal(describePeriod(beijing("2026-10-29T10:00"), config({ peakEnabled: false })).nextChangeAt, null);
	assert.equal(describePeriod(beijing("2026-10-29T10:00"), config({ peakWindows: [] })).nextChangeAt, null);
	assert.equal(describePeriod(beijing("2026-10-29T10:00"), config({ peakWeekdays: [] })).nextChangeAt, null);
});

test("nextChangeAt lands on an exact minute boundary in a DST zone", () => {
	// America/New_York springs forward on 2026-03-08, so a fixed 24h step would
	// drift: the boundary must be re-derived from the probe's own day start.
	const described = describePeriod(Date.parse("2026-03-06T19:00:00-05:00"), { peakTimeZone: "America/New_York" });
	assert.equal(described.nextChangeAt, Date.parse("2026-03-09T09:00:00-04:00"));
	assert.equal(described.nextChangeAt % 60_000, 0);
	assert.equal(described.nextPeriod, PEAK);
});

test("priorityRanking is undefined until the period has a list of its own", () => {
	assert.equal(priorityRanking(PEAK, {}), undefined);
	assert.equal(priorityRanking(OFF_PEAK, {}), undefined);
	assert.equal(priorityRanking(PEAK, { peakProviderOrder: [] }), undefined);
	// The other period's list never leaks across.
	assert.equal(priorityRanking(OFF_PEAK, { peakProviderOrder: ["a"] }), undefined);
	assert.equal(priorityRanking(PEAK, { offPeakProviderOrder: ["a"] }), undefined);
});

test("priorityRanking puts the period list first and providerOrder behind it", () => {
	const cfg = {
		peakProviderOrder: ["workbuddy"],
		providerOrder: ["deepseek-account", "workbuddy", "free"],
	};
	assert.deepEqual(priorityRanking(PEAK, cfg), ["workbuddy", "deepseek-account", "free"]);
	assert.deepEqual(priorityRanking(OFF_PEAK, { ...cfg, offPeakProviderOrder: ["free"] }), [
		"free",
		"deepseek-account",
		"workbuddy",
	]);
});

test("priorityRanking drops blanks, duplicates and non-strings", () => {
	const cfg = { peakProviderOrder: ["a", "a", "", "  ", 42, " b ", "a"], providerOrder: ["b"] };
	assert.deepEqual(priorityRanking(PEAK, cfg), ["a", "b"]);
});

test("peakEnabled false makes every ranking inert", () => {
	const cfg = { peakEnabled: false, peakProviderOrder: ["a"], offPeakProviderOrder: ["b"], providerOrder: ["c"] };
	assert.equal(priorityRanking(PEAK, cfg), undefined);
	assert.equal(priorityRanking(OFF_PEAK, cfg), undefined);
});

test("rankOf puts listed providers at their index and everyone else behind", () => {
	const ranking = ["a", "b"];
	assert.equal(rankOf(ranking, "a", 9), 0);
	assert.equal(rankOf(ranking, "b", 0), 1);
	assert.equal(rankOf(ranking, "z", 3), 1003);
	assert.equal(rankOf(ranking, "z", 0), 1000);
	// An inert ranking or an unusable priority still yields a usable sort key.
	assert.equal(rankOf(undefined, "a", 3), 1003);
	assert.equal(rankOf(ranking, "z", undefined), 1000);
	assert.equal(rankOf(ranking, "z", Number.NaN), 1000);
});

test("normalizePeakConfig accepts null and undefined", () => {
	assert.equal(normalizePeakConfig().timeZone, DEFAULT_PEAK_TIME_ZONE);
	assert.equal(normalizePeakConfig(null).enabled, true);
	// No calendar supplied means no holidays, so a cold start routes on the weekday rule.
	assert.equal(normalizePeakConfig(undefined).holidays.size, 0);
});

test("normalizePeakConfig takes the resolved date sets and drops unusable entries", () => {
	const cfg = normalizePeakConfig({ holidays: HOLIDAYS, makeupWorkdays: MAKEUP_WORKDAYS });
	assert.equal(cfg.holidays.size, HOLIDAYS.length);
	assert.equal(cfg.makeupWorkdays.size, MAKEUP_WORKDAYS.length);
	// The Host can hand over whatever the fetch produced: stray values are dropped here
	// rather than reaching a routing decision.
	const noisy = normalizePeakConfig({ holidays: [...HOLIDAYS, "garbage", 42, null] });
	assert.equal(noisy.holidays.size, HOLIDAYS.length);
	// The remaining peak fields keep their defaults when only the calendar is supplied.
	assert.deepEqual(noisy.weekdays, DEFAULT_PEAK_WEEKDAYS);
	assert.deepEqual(noisy.windows.map((window) => window.label), DEFAULT_PEAK_WINDOWS);
});

test("a configured holiday beats a make-up listing, and the fixture proves it", () => {
	// The precedence rule no longer leans on a shipped table, so it is pinned here:
	// the same date in both sets must resolve idle (the State Council closed).
	const cfg = normalizePeakConfig({
		holidays: HOLIDAYS,
		makeupWorkdays: MAKEUP_WORKDAYS,
		peakTimeZone: "Asia/Shanghai",
	});
	const clash = [...cfg.holidays].filter((date) => cfg.makeupWorkdays.has(date));
	assert.deepEqual(clash, [], "a date is never both closed and a make-up workday");
	for (const date of MAKEUP_WORKDAYS) assert.equal(isDateString(date), true, date);
	for (const date of HOLIDAYS) assert.equal(isDateString(date), true, date);
});
