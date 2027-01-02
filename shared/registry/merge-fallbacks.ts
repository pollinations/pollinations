import type { ModelDefinition } from "./registry";

/**
 * Each fallback declares its provider and paid balance requirement explicitly.
 *
 * Other fields inherit from the requested model unless the route overrides them.
 * The merge hides each route, marks it fallback-only and removes aliases and
 * further fallbacks.
 */
export type FallbackDefinition = Partial<
    Omit<ModelDefinition, "aliases" | "fallbacks" | "fallbackOnly" | "hidden">
> &
    Pick<ModelDefinition, "provider" | "paidOnly">;

/**
 * Fallback routes, keyed by the model they serve and then by the id each route
 * is registered under — the same key-is-the-id shape as the catalogs they merge
 * into. Routes are tried in key order, ahead of any cross-model `fallbacks` the
 * model declares itself, since a route still serves the model that was asked
 * for.
 */
export type FallbackMap = Record<string, Record<string, FallbackDefinition>>;

/** The ids the merge adds to the catalog. */
type RouteIds<TFallbacks extends FallbackMap> = {
    [ParentId in keyof TFallbacks]: keyof TFallbacks[ParentId];
}[keyof TFallbacks] &
    string;

/**
 * The catalog as it comes out: routes added as models, and every parent
 * carrying the `fallbacks` list the merge injected — which its own declaration
 * in the catalog no longer has to state.
 */
type Merged<TBase, TFallbacks extends FallbackMap> = TBase &
    Record<keyof TFallbacks, { fallbacks: string[] }> &
    Record<RouteIds<TFallbacks>, ModelDefinition>;

/**
 * Merges fallback routes into a service catalog: every parent gains the
 * `fallbacks` list naming its routes in order, and each route is expanded into
 * a full model definition placed directly after it, so ids and order match what
 * the catalog would look like if the routes were written out by hand.
 */
export function mergeFallbacks<
    TFallbacks extends FallbackMap,
    TBase extends Record<string, ModelDefinition> &
        Record<keyof TFallbacks, ModelDefinition>,
>(base: TBase, fallbacks: TFallbacks): Merged<TBase, TFallbacks> {
    const merged: Record<string, ModelDefinition> = {};
    for (const [parentId, parent] of Object.entries(base)) {
        const routes = (fallbacks as FallbackMap)[parentId];
        if (!routes) {
            merged[parentId] = parent;
            continue;
        }
        merged[parentId] = {
            ...parent,
            fallbacks: [...Object.keys(routes), ...(parent.fallbacks ?? [])],
        };
        const {
            aliases: _aliases,
            fallbacks: _fallbacks,
            fallbackOnly: _fallbackOnly,
            hidden: _hidden,
            ...inherited
        } = parent;
        for (const [routeId, overrides] of Object.entries(routes)) {
            merged[routeId] = {
                ...inherited,
                ...overrides,
                aliases: [],
                hidden: true,
                fallbackOnly: true,
            };
        }
    }
    return merged as Merged<TBase, TFallbacks>;
}
