/**
 * A client-side navigation keeps focus on the header link that was activated:
 * the new page is never named, and its content sits behind the whole header in
 * the tab order. Start the page where its content starts instead.
 */
export function focusPageStart(page: HTMLElement | null) {
    const target = page?.querySelector<HTMLElement>("h1") ?? page;
    target?.focus({ preventScroll: true });
}
