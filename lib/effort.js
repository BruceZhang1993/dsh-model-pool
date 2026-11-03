/**
* Reasoning-effort vocabulary and rank mapping shared by every pool route.
* Pure: no I/O, no clocks, no randomness.
* @module dsh-model-pool/lib/effort
*/

/** Canonical effort tiers, ascending. */
export const EFFORT_RANK = ["off", "minimal", "low", "medium", "high", "max", "xhigh"];

/**
* Provider ids that mean the same tier under a different name.
*
* Adapters disagree on spelling: one advertises `off`, another calls the same
* thing `disabled`. Without this alias table a pool that aggregates both would
* offer two entries labelled "Off" and route each to a different wire value.
*/
const EFFORT_ALIASES = new Map([
	// Observed in this deployment: one adapter advertises the off tier as `off`
	// and another as `disabled`; both report the display name "Off".
	["disabled", "off"],
]);

const RANKS = new Map(EFFORT_RANK.map((id, index) => [id, index]));

/**
* Canonical tier key for an effort id, folding aliases onto the canonical name.
* @param id - effort id as advertised by a provider.
* @returns the canonical tier id, or the trimmed lower-cased input when unknown.
*/
export function canonicalEffortId(id) {
	if (typeof id !== "string") return "";
	const key = id.trim().toLowerCase();
	return EFFORT_ALIASES.get(key) ?? key;
}

/**
* Canonical rank of an effort id.
* @param id - effort id, matched case-insensitively.
* @returns the ascending tier index, or -1 when the id is unknown.
*/
export function rankOf(id) {
	if (typeof id !== "string") return -1;
	return RANKS.get(canonicalEffortId(id)) ?? -1;
}

/**
* Order efforts by canonical rank; unknown ids keep their relative order at the end.
* @param efforts - efforts to order.
* @returns a new ordered array; malformed entries are dropped.
*/
export function rankEfforts(efforts) {
	const known = [];
	const unknown = [];
	for (const effort of Array.isArray(efforts) ? efforts : []) {
		if (effort === null || typeof effort !== "object" || typeof effort.id !== "string") continue;
		(rankOf(effort.id) < 0 ? unknown : known).push(effort);
	}
	known.sort((left, right) => rankOf(left.id) - rankOf(right.id));
	return [...known, ...unknown];
}

/**
* Union several effort lists by id.
* @param lists - effort lists in candidate order.
* @returns the ranked union; the first occurrence of an id wins its name and description.
*/
export function unionEfforts(lists) {
	// Deduplicate by canonical tier, not raw id: two providers naming the same
	// tier differently (`off` / `disabled`) must collapse into one entry, or the
	// picker shows the label twice.
	const byTier = new Map();
	for (const list of Array.isArray(lists) ? lists : []) {
		for (const effort of Array.isArray(list) ? list : []) {
			if (effort === null || typeof effort !== "object" || typeof effort.id !== "string") continue;
			const tier = canonicalEffortId(effort.id);
			if (tier === "") continue;
			if (!byTier.has(tier)) byTier.set(tier, effort);
		}
	}
	return rankEfforts([...byTier.values()]);
}

/**
* Map a requested effort onto the nearest tier a target route supports.
* Exact matches win; otherwise the smallest rank distance wins and ties go to the
* higher tier.
* @param targetEfforts - the concrete target route's efforts.
* @param requestedId - the effort requested for the pooled model.
* @returns the chosen target effort id, or undefined when the target has no efforts
* or the request is missing/unknown.
*/
export function pickEffort(targetEfforts, requestedId) {
	const efforts = (Array.isArray(targetEfforts) ? targetEfforts : []).filter(
		(effort) => effort !== null && typeof effort === "object" && typeof effort.id === "string",
	);
	if (efforts.length === 0) return undefined;
	if (typeof requestedId !== "string" || requestedId.trim() === "") return undefined;
	const wanted = requestedId.trim();
	const wantedTier = canonicalEffortId(wanted);
	// Match on the canonical tier, not the raw spelling: a route advertising
	// `disabled` satisfies a request for `off`, and vice versa. Returning that
	// route's own id keeps the wire value legal for it.
	const exact = efforts.find((effort) => effort.id === wanted || canonicalEffortId(effort.id) === wantedTier);
	if (exact !== undefined) return exact.id;
	const wantedRank = rankOf(wanted);
	if (wantedRank < 0) return undefined;

	// `off` means "do not reason". A route with no off tier cannot honour that,
	// and rounding it up to `medium`/`high` would silently spend more reasoning
	// than asked. Fall back to that route's cheapest tier instead — the closest
	// thing it has to "off" — so the adjustment is always toward less work.
	if (wantedTier === "off") {
		let cheapest;
		for (const effort of efforts) {
			const rank = rankOf(effort.id);
			if (rank < 0) continue;
			if (cheapest === undefined || rank < rankOf(cheapest.id)) cheapest = effort;
		}
		if (cheapest !== undefined) return cheapest.id;
	}
	let best;
	let bestDistance = Infinity;
	for (const effort of efforts) {
		const rank = rankOf(effort.id);
		if (rank < 0) continue;
		const distance = Math.abs(rank - wantedRank);
		if (distance < bestDistance || (distance === bestDistance && (best === undefined || rank > rankOf(best.id)))) {
			best = effort;
			bestDistance = distance;
		}
	}
	return best?.id;
}

/**
* Whether an effort list contains an id.
* @param efforts - efforts to search.
* @param id - effort id, matched case-insensitively.
* @returns true when a matching effort exists.
*/
export function isSupported(efforts, id) {
	if (typeof id !== "string") return false;
	const wanted = id.trim().toLowerCase();
	return (Array.isArray(efforts) ? efforts : []).some(
		(effort) =>
			effort !== null &&
			typeof effort === "object" &&
			typeof effort.id === "string" &&
			effort.id.trim().toLowerCase() === wanted,
	);
}
