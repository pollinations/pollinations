use std::{env, net::SocketAddr};

use url::Url;

#[derive(Clone, Debug)]
pub struct Upstream {
    base: String,
}

impl Upstream {
    pub fn new(raw: &str) -> Result<Self, String> {
        let url = parse_http_url(raw, "upstream")?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err("upstream URL must not contain credentials".to_owned());
        }
        if url.query().is_some() || url.fragment().is_some() {
            return Err("upstream URL must not contain a query or fragment".to_owned());
        }

        Ok(Self {
            base: raw.trim_end_matches('/').to_owned(),
        })
    }

    pub(crate) fn is_loopback(&self) -> bool {
        let Ok(url) = Url::parse(&self.base) else {
            return false;
        };
        let Some(host) = url.host_str() else {
            return false;
        };
        host.parse::<std::net::IpAddr>()
            .map(|address| address.is_loopback())
            .unwrap_or_else(|_| host.eq_ignore_ascii_case("localhost"))
    }

    pub fn url(&self, path_and_query: &str) -> String {
        format!("{}{}", self.base, path_and_query)
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    pub bind_addr: SocketAddr,
    pub gen_upstream: Upstream,
    pub enter_upstream: Upstream,
    pub public_origin: Option<String>,
}

impl Config {
    pub fn new(
        bind_addr: SocketAddr,
        gen_upstream: &str,
        enter_upstream: &str,
        public_origin: Option<&str>,
    ) -> Result<Self, String> {
        let public_origin = public_origin.map(normalize_public_origin).transpose()?;

        Ok(Self {
            bind_addr,
            gen_upstream: Upstream::new(gen_upstream)?,
            enter_upstream: Upstream::new(enter_upstream)?,
            public_origin,
        })
    }

    pub fn from_env() -> Result<Self, String> {
        let bind_addr: SocketAddr = env::var("BIND_ADDR")
            .unwrap_or_else(|_| "127.0.0.1:8790".to_owned())
            .parse()
            .map_err(|error| format!("invalid BIND_ADDR: {error}"))?;
        let gen_upstream =
            env::var("GEN_UPSTREAM_URL").unwrap_or_else(|_| "http://127.0.0.1:8788".to_owned());
        let enter_upstream =
            env::var("ENTER_UPSTREAM_URL").unwrap_or_else(|_| "http://127.0.0.1:3000".to_owned());
        let public_origin = env::var("PUBLIC_ORIGIN").ok();

        Self::new(
            bind_addr,
            &gen_upstream,
            &enter_upstream,
            public_origin.as_deref(),
        )
    }
}

fn parse_http_url(raw: &str, name: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|error| format!("invalid {name} URL: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(format!("{name} URL must be an absolute HTTP(S) URL"));
    }
    Ok(url)
}

fn normalize_public_origin(raw: &str) -> Result<String, String> {
    let url = parse_http_url(raw, "public origin")?;
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err("PUBLIC_ORIGIN must contain only a scheme and host".to_owned());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("PUBLIC_ORIGIN must not contain credentials".to_owned());
    }
    Ok(raw.trim_end_matches('/').to_owned())
}
