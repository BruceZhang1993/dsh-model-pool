/**
* In-memory availability and latency registry for pool routes.
* Pure bookkeeping: no I/O, no timers; callers supply `now`.
* @module dsh-model-pool/lib/health
*/

/** Weight of a fresh latency sample in the EWMA. */
const EWMA_ALPHA = 0.3;

/** Cooldown used when a caller omits one. */
const DEFAULT_COOLDOWN_MS = 60_000;

const SEPARATOR = "\u0000";

/**
* Registry key for one concrete route.
* @param provider - provider id.
* @param model - concrete model id.
* @returns the `provider\0model` key.
*/
function routeKey(provider, model) {
	return `${provider}${SEPARATOR}${model}`;
}

/**
* Fresh health record for a route.
* @param provider - provider id.
* @param model - concrete model id.
* @returns a record in the `unknown` state.
*/
function blankEntry(provider, model) {
	return { provider, model, state: "unknown", failures: 0, successes: 0, uses: 0 };
}

/**
* Per-route health: consecutive failures, successes, EWMA time-to-first-chunk and
* cooldown state. One instance lives on the plugin; every method is synchronous.
*/
export class HealthRegistry {
	constructor() {
		/** @type {Map<string, object>} */
		this.records = new Map();
	}

	/**
	* Record a completed attempt and fold its latency into the EWMA.
	* @param provider - provider id.
	* @param model - concrete model id.
	* @param latencyMs - time to first chunk, in milliseconds.
	* @param now - clock reading for the success timestamp.
	* @returns the updated record.
	*/
	recordSuccess(provider, model, latencyMs, now = Date.now()) {
		const entry = this.#entry(provider, model);
		entry.state = "ok";
		entry.failures = 0;
		entry.successes += 1;
		entry.uses += 1;
		entry.lastOkAt = now;
		// `reason` and the cooldown describe the *current* outage only. The last
		// failure text and its timestamp stay: a recovered route is exactly where
		// "what went wrong last time" is worth reading.
		delete entry.reason;
		delete entry.cooldownUntil;
		if (Number.isFinite(latencyMs)) {
			entry.latencyMs =
				entry.latencyMs === undefined
					? latencyMs
					: (1 - EWMA_ALPHA) * entry.latencyMs + EWMA_ALPHA * latencyMs;
		}
		return entry;
	}

	/**
	* Record a failed attempt and open its cooldown window.
	*
	* `reason` is the short failure code the UI lists, while `message` keeps the
	* provider's own explanation. The Settings page shows the full text on hover so
	* an operator can tell a quota wall from a transient network error instead of
	* guessing from `QUOTA` / `ECONNRESET` alone. Both survive a later success:
	* "the last thing that went wrong with this route" stays useful for
	* troubleshooting even after it recovered.
	*
	* @param provider - provider id.
	* @param model - concrete model id.
	* @param reason - failure code or message.
	* @param now - clock reading for the failure timestamp.
	* @param cooldownMs - cooldown length used for the stored `cooldownUntil`.
	* @param message - full provider error text for the tooltip, when one was reported.
	* @returns the updated record.
	*/
	recordFailure(provider, model, reason, now = Date.now(), cooldownMs = DEFAULT_COOLDOWN_MS, message = undefined) {
		const entry = this.#entry(provider, model);
		entry.state = "unavailable";
		entry.failures += 1;
		entry.uses += 1;
		entry.lastErrorAt = now;
		entry.cooldownUntil = now + cooldownMs;
		if (reason !== undefined) entry.reason = reason;
		if (typeof message === "string" && message !== "") entry.message = message;
		return entry;
	}

	/**
	* Current state of a route at `now`.
	* @param provider - provider id.
	* @param model - concrete model id.
	* @param now - clock reading.
	* @param cooldownMs - cooldown length applied to the last error.
	* @returns `unknown` before first use, `ok` while healthy, `unavailable` inside the
	* cooldown window and `degraded` after it.
	*/
	statusOf(provider, model, now = Date.now(), cooldownMs = DEFAULT_COOLDOWN_MS) {
		const entry = this.records.get(routeKey(provider, model));
		if (entry === undefined) return "unknown";
		if (entry.failures === 0) {
			entry.state = entry.successes > 0 ? "ok" : "unknown";
			delete entry.cooldownUntil;
			return entry.state;
		}
		const cooldownUntil = (entry.lastErrorAt ?? now) + cooldownMs;
		entry.cooldownUntil = cooldownUntil;
		entry.state = now < cooldownUntil ? "unavailable" : "degraded";
		return entry.state;
	}

	/**
	* Whether a route may be routed to at `now`.
	* @param provider - provider id.
	* @param model - concrete model id.
	* @param now - clock reading.
	* @param cooldownMs - cooldown length applied to the last error.
	* @returns false only inside the cooldown window.
	*/
	isAvailable(provider, model, now = Date.now(), cooldownMs = DEFAULT_COOLDOWN_MS) {
		return this.statusOf(provider, model, now, cooldownMs) !== "unavailable";
	}

	/**
	* Read one record without creating it.
	* @param provider - provider id.
	* @param model - concrete model id.
	* @returns a copy of the record, or undefined when the route was never used.
	*/
	entryOf(provider, model) {
		const entry = this.records.get(routeKey(provider, model));
		return entry === undefined ? undefined : { ...entry };
	}

	/**
	* Every record, in first-seen order.
	* @returns copies of all records.
	*/
	entries() {
		return [...this.records.values()].map((entry) => ({ ...entry }));
	}

	/**
	* JSON-friendly view for the HTTP state route.
	* @returns a `provider/model` keyed map of record copies.
	*/
	snapshot() {
		const out = {};
		for (const entry of this.records.values()) out[`${entry.provider}/${entry.model}`] = { ...entry };
		return out;
	}

	/** Drop every record. */
	reset() {
		this.records.clear();
	}

	/**
	* Get or create the record for a route.
	* @param provider - provider id.
	* @param model - concrete model id.
	* @returns the live record.
	*/
	#entry(provider, model) {
		const key = routeKey(provider, model);
		let entry = this.records.get(key);
		if (entry === undefined) {
			entry = blankEntry(provider, model);
			this.records.set(key, entry);
		}
		return entry;
	}
}
