/**
 * Input-modality capabilities for `dsh-model-pool`.
 *
 * A pool model is one logical model served by several concrete routes, and those
 * routes do not always agree about what they accept. `deepseek-v4.1-flash` is
 * served by four routes that take images and one (`deepseek-v4.1-flash-sg`) that
 * does not, so a single answer is needed to two different questions:
 *
 * - **What may the user send?** The runtime gates attachment admission on the
 *   *advertised* capability (`dsh-api-session-controller`: a prompt carrying an
 *   image is refused with `MODEL_DOES_NOT_SUPPORT_IMAGES` when the resolved
 *   `inputModalities` exists and omits `image`). Withholding `image` because
 *   *one* candidate is text-only makes the pool reject an upload the majority of
 *   its candidates handle natively. So the advertised set is the **union**: the
 *   pool offers every modality at least one candidate accepts.
 *
 * - **Where may this call go?** The router must then honour that promise, so a
 *   request carrying an image is only routed to routes that accept images. The
 *   union is therefore paired with a per-request filter, and a call never lands
 *   on a text-only route while an image-capable one is available.
 *
 * Undeclared capabilities stay undeclared. A route that reports no
 * `inputModalities` is not evidence of anything, so the pool advertises
 * `undefined` when *no* candidate declares a set (the runtime treats an absent
 * set as "no constraint"), and treats an undeclared route as text-only when a
 * request actually needs images.
 *
 * Pure: no I/O, no service access. Everything here is a function of its inputs.
 *
 * @module dsh-model-pool/lib/capabilities
 */

/** Modality id for text input. */
export const TEXT = 'text';

/** Modality id for image input. */
export const IMAGE = 'image';

/**
 * Coerce one advertised modality list into a deduplicated string array.
 *
 * A route may hand back a frozen array, a plain array, or nothing at all. The
 * result is always a fresh array, so a caller can never mutate a route's own
 * metadata through the snapshot.
 *
 * @param {unknown} value - the raw `inputModalities` value.
 * @returns {string[]|undefined} the modalities, or undefined when none were declared.
 */
export function normalizeModalities(value) {
  if (!Array.isArray(value)) return undefined;
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const modality = entry.trim().toLowerCase();
    if (modality === '' || out.includes(modality)) continue;
    out.push(modality);
  }
  return out.length === 0 ? undefined : out;
}

/**
 * The modalities one route is known to accept, with text as the floor.
 *
 * Text is implicit everywhere: every LLM route in the registry accepts text, and
 * a route that advertises `['image']` alone still carries the text blocks that
 * surround its images. Adding the floor keeps the filter below from ever
 * classifying a route as unable to take a text-only call.
 *
 * @param {object} route - a pool route or a concrete model entry.
 * @returns {string[]} accepted modalities, always including `text`.
 */
export function routeModalities(route) {
  const declared = normalizeModalities(route?.inputModalities) ?? [];
  return declared.includes(TEXT) ? declared : [TEXT, ...declared];
}

/**
 * Whether one route accepts every modality a request needs.
 *
 * An undeclared route is text-only here on purpose: routing an image into a
 * route whose capability is unknown risks the provider rejecting the whole
 * call, while the reverse (treating it as capable) is exactly the bug this
 * module exists to fix.
 *
 * @param {object} route - a pool route.
 * @param {string[]} required - modalities the request carries.
 * @returns {boolean} true when every required modality is accepted.
 */
export function routeServes(route, required) {
  if (!Array.isArray(required) || required.length === 0) return true;
  const accepted = routeModalities(route);
  return required.every((modality) => accepted.includes(modality));
}

/**
 * Fold the candidates' modalities into the set the pool advertises.
 *
 * The union, not the intersection: see the module comment. Duplicates are
 * dropped and `text` is kept first so the advertised order reads naturally.
 *
 * @param {object[]} routes - pool routes with their per-route capabilities.
 * @returns {string[]|undefined} the union, or undefined when no route declares one.
 */
export function foldInputModalities(routes) {
  const declared = (Array.isArray(routes) ? routes : [])
    .map((route) => normalizeModalities(route?.inputModalities))
    .filter((value) => value !== undefined);
  if (declared.length === 0) return undefined;
  const union = [];
  for (const modality of declared.flat()) {
    if (!union.includes(modality)) union.push(modality);
  }
  // Text first and always present: it is the floor every route accepts, the
  // client renders this set, and a pool advertising `['image']` alone would be
  // nonsense even if every candidate happened to declare only that.
  return [TEXT, ...union.filter((modality) => modality !== TEXT)];
}

/**
 * Whether one content block array carries an image, walking tool results.
 *
 * Deliberately deeper than the shipped runtime's `contentHasImage`
 * (`dsh-llm/lib/types/content.js` checks only top-level blocks): its image
 * projection is shallow too, so a screenshot returned inside a tool result is
 * never degraded for a text-only route — it reaches that adapter raw and some
 * adapters reject images in non-user messages outright. Walking tool results
 * here routes those calls to a route that can actually read the image. Repeated
 * locally rather than imported because the pool is duck-typed against a possibly
 * different physical copy of `@deepseek-ai/dsh-llm`.
 *
 * @param {unknown} content - one message's content blocks.
 * @returns {boolean} true when an image block is present at any depth.
 */
export function contentHasImage(content) {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === IMAGE) return true;
    if (block.type === 'tool-result' && contentHasImage(block.content)) return true;
  }
  return false;
}

/**
 * The modalities one request needs, derived from its messages.
 *
 * Only what the messages actually carry is required: a pool that advertises
 * images must not refuse a text-only call, and a call with an image must not
 * land on a route that cannot see it.
 *
 * @param {object[]} messages - the request messages (`{ role, content }`).
 * @returns {string[]} required modalities, always including `text`.
 */
export function requiredModalities(messages) {
  const required = [TEXT];
  if (!Array.isArray(messages)) return required;
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue;
    if (contentHasImage(message.content)) {
      required.push(IMAGE);
      break;
    }
  }
  return required;
}

/**
 * Keep only the routes that can serve this request.
 *
 * Never returns an empty list for a non-empty input: the requirement is a
 * preference the pool has already promised the user it can honour, so when a
 * stale snapshot or an over-tight filter leaves nothing capable, the unfiltered
 * list is returned and the runtime's own projection degrades the image instead
 * of failing the call outright.
 *
 * @param {object[]} routes - candidate routes.
 * @param {string[]} required - modalities the request carries.
 * @returns {object[]} capable routes, or the original list when none are capable.
 */
export function filterByModalities(routes, required) {
  if (!Array.isArray(routes) || routes.length === 0) return Array.isArray(routes) ? routes : [];
  const capable = routes.filter((route) => routeServes(route, required));
  return capable.length > 0 ? capable : routes;
}

/**
 * Whether an advertised modality set can take an image.
 *
 * Used by the client to render the pool-level capability badge without
 * duplicating the `includes('image')` rule in two languages.
 *
 * @param {unknown} modalities - an advertised modality list.
 * @returns {boolean} true when image input is advertised.
 */
export function acceptsImages(modalities) {
  const normalized = normalizeModalities(modalities);
  return normalized !== undefined && normalized.includes(IMAGE);
}
