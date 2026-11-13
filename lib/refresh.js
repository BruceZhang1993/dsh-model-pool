/**
 * Coalescing refresh queue for `dsh-model-pool`.
 *
 * The Host dispatches `llm/adapters-updated` synchronously from every provider
 * register and unregister (`dsh-llm/lib/index.js` `emitAdaptersUpdated`), and
 * startup mounts one provider plugin after another, so a burst of refresh
 * requests arrives while the pool's first catalog read is still in flight. The
 * naive `if (busy) return busy` merge dropped those requests outright: the pass
 * they asked for never ran, and providers that registered after the read began
 * stayed missing from the snapshot until somebody clicked "refresh".
 *
 * This queue never drops a request. A request that arrives during a pass records
 * that one more pass is needed, and every waiting caller is settled by the pass
 * that finally covers it:
 *
 * - at most one `run` executes at a time — concurrent reads would only race for
 *   the same registry, and the last writer would win by accident;
 * - any number of requests during a pass collapse into exactly one rerun, so a
 *   startup storm cannot build an unbounded backlog;
 * - waiters settle together at the end of the last pass of a burst. A request is
 *   evidence that the catalog may have moved, so the snapshot it reports should
 *   be the one taken after the burst, not the one taken when the request
 *   happened to arrive; settling early would hand callers a snapshot already
 *   known to be stale;
 * - a failed pass rejects everyone waiting on it and clears the state cleanly,
 *   so the next request starts from scratch instead of inheriting a stuck
 *   "refreshing" flag.
 *
 * Pure logic: no timers, no I/O, no module-level state. The caller owns the work,
 * the error policy and the teardown; this module owns only the ordering.
 *
 * @module dsh-model-pool/lib/refresh
 */

/**
 * Build a refresh queue around one async reader.
 *
 * @param {() => Promise<unknown>} run - performs the real read and applies its result.
 * @returns {{ request: () => Promise<void>, readonly busy: boolean }} the queue.
 */
export function createRefresher(run) {
	/** Whether a pass is executing now; also what `busy` reports. */
	let running = false;
	/** Whether a request arrived during the current pass and bought exactly one rerun. */
	let rerun = false;
	/** Callers waiting for the burst to settle, in arrival order. */
	let waiters = [];

	/**
	 * Settle every current waiter, in arrival order.
	 * @param {"resolve"|"reject"} kind - which promise callback to invoke.
	 * @param {unknown} value - rejection reason; ignored when resolving.
	 */
	const settle = (kind, value) => {
		const pending = waiters;
		waiters = [];
		for (const waiter of pending) waiter[kind](value);
	};

	/**
	 * Drive the queue until no request is left waiting on a rerun.
	 *
	 * `rerun` is cleared at the START of each iteration: a request that arrives
	 * while `run` is awaiting sets it again and buys one more pass. Checking it
	 * after the pass (rather than before) is what makes a mid-read registration
	 * land in the snapshot before anyone who asked for it is told the read is done.
	 *
	 * Never rejects: the pass's rejection is delivered to the waiters, which keeps
	 * a fire-and-forget `void request()` from producing an unhandled rejection.
	 */
	const loop = async () => {
		running = true;
		try {
			do {
				rerun = false;
				await run();
			} while (rerun);
			settle("resolve");
		} catch (error) {
			settle("reject", error);
		} finally {
			running = false;
		}
	};

	return {
		/**
		 * Ask for a pass that starts no earlier than this call.
		 *
		 * The returned promise settles when the pass covering this request has
		 * finished: immediately for an idle queue, at the end of the burst when one
		 * was already running. It rejects if that pass throws.
		 *
		 * @returns {Promise<void>} settles with the covering pass.
		 */
		request() {
			return new Promise((resolve, reject) => {
				waiters.push({ resolve, reject });
				// A request during a pass only marks the rerun; the running loop
				// already owns settlement, so nothing is started here.
				if (running) {
					rerun = true;
					return;
				}
				void loop();
			});
		},
		/** Whether a pass is executing. Diagnostic only; never a gate. */
		get busy() {
			return running;
		},
	};
}
