//! Port of `shared/product-pages.ts`: the page routes whose traffic the
//! Cloudflare and Search Console syncs report on.

pub const ENTER_PAGES: &[&str] = &[
    "/",
    "/top-up",
    "/sign-in",
    "/app/sign-in",
    "/authorize",
    "/grant",
    "/device",
    "/edit-key",
    "/error",
    "/privacy",
    "/terms",
    "/refunds",
    "/news",
    "/help",
    "/pollen",
    "/keys",
    "/models",
    "/agents",
    "/my-models",
    "/sandboxes",
    "/quests",
    "/activity",
    "/media",
    "/account",
];

pub const WEBSITE_PAGES: &[&str] = &[
    "/",
    "/apps",
    "/community",
    "/play",
    "/privacy",
    "/refunds",
    "/subprocessors",
    "/terms",
];

/// Traffic reports include visits to the website documentation redirect.
pub const WEBSITE_TRAFFIC_PAGES: &[&str] = &[
    "/",
    "/apps",
    "/community",
    "/play",
    "/privacy",
    "/refunds",
    "/subprocessors",
    "/terms",
    "/docs",
];

/// The `trafficPages` map as (host, paths) pairs in insertion order.
pub fn traffic_pages() -> Vec<(&'static str, &'static [&'static str])> {
    vec![
        ("pollinations.ai", WEBSITE_TRAFFIC_PAGES),
        ("www.pollinations.ai", WEBSITE_TRAFFIC_PAGES),
        ("enter.pollinations.ai", ENTER_PAGES),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn traffic_pages_covers_the_three_hosts_in_order() {
        let pages = traffic_pages();
        assert_eq!(pages.len(), 3);
        assert_eq!(pages[0].0, "pollinations.ai");
        assert_eq!(pages[1].0, "www.pollinations.ai");
        assert_eq!(pages[2].0, "enter.pollinations.ai");
        assert!(pages[0].1.contains(&"/docs"));
        assert!(!pages[2].1.contains(&"/docs"));
        assert!(pages[2].1.contains(&"/agents"));
    }
}
