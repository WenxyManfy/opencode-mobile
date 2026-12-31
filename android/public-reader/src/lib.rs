//! Public, credential-free static reader broker. No UI, agent tool, JNI or
//! automatic load is registered here. A later caller must invoke fetch_explicit
//! only from an explicit user navigation, on a bounded worker, and display the
//! returned document as inert offline content. Never navigate its text as HTML.
//!
//! Integration gates: keep the transport executable separate from Desktop's
//! Cargo graph. The build's exact ureq feature check forbids gzip, brotli and
//! cookies (automatic decoding can remove Content-Encoding before our check).
//! Do not route ureq DEBUG/TRACE logs (URL path, IP, redirect Location) to
//! shared logs, or log page text. Address-class filtering is not an absolute
//! VPN/routing/OS network sandbox: public-class IPs can be routed privately.
//! Standalone host fixtures are in-memory only; they do not prove actual system
//! DNS, live TLS/network, Android executable or Activity behavior. The broker
//! crate itself registers no UI, tool, JNI entry or automatic navigation.
#![forbid(unsafe_code)]

mod links;
mod protocol;
pub use protocol::serve_explicit;

use std::{
    fmt, io,
    net::{IpAddr, SocketAddr, ToSocketAddrs},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};
use ureq::{
    Agent, Error,
    config::Config,
    http::{HeaderMap, Uri, header},
    tls::{RootCerts, TlsConfig, TlsProvider},
    unversioned::{
        resolver::{ResolvedSocketAddrs, Resolver},
        transport::{Connector, NextTimeout, RustlsConnector, TcpConnector},
    },
};

const MAX_URL: usize = 2048;
const MAX_BODY: usize = 512 * 1024;
const MAX_TEXT: usize = 16 * 1024;
const MAX_ADDRESSES: usize = 16;
const DNS_TIMEOUT: Duration = Duration::from_secs(3);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReaderError {
    InvalidUrl,
    NonPublicDestination,
    Busy,
    Network,
    Timeout,
    RedirectBlocked,
    HttpStatus(u16),
    UnsupportedContent,
    UnsupportedEncoding,
    TooLarge,
    InvalidUtf8,
    Empty,
}

impl fmt::Display for ReaderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never echo the URL, DNS replies, response headers, page text or
        // transport error strings (they can contain sensitive destinations).
        match self {
            Self::InvalidUrl => f.write_str("Use a public HTTP(S) page address without credentials, queries or fragments."),
            Self::NonPublicDestination => f.write_str("The reader blocked a non-public or ambiguous destination."),
            Self::Busy => f.write_str("A previous reader request is still in progress."),
            Self::Network => f.write_str("Could not establish a verified connection or read the page."),
            Self::Timeout => f.write_str("The public page request timed out."),
            Self::RedirectBlocked => f.write_str("This page redirects. Enter its public destination explicitly."),
            Self::HttpStatus(code) => write!(f, "The page returned HTTP {code}."),
            Self::UnsupportedContent => f.write_str("Only UTF-8 HTML and plain text pages are supported."),
            Self::UnsupportedEncoding => f.write_str("Compressed or non-UTF-8 pages are not supported."),
            Self::TooLarge => f.write_str("This page is larger than the reader's limit."),
            Self::InvalidUtf8 => f.write_str("The page is not valid UTF-8."),
            Self::Empty => f.write_str("No readable static text was found."),
        }
    }
}

impl std::error::Error for ReaderError {}

struct Navigation {
    uri: Uri,
    host: String,
    literal: Option<IpAddr>,
    port: u16,
}

impl Navigation {
    fn parse(input: &str) -> Result<Self, ReaderError> {
        // Use the same parsed URI for HTTP request, resolver and TLS host.
        // Reject normalization surprises and query strings in this limited
        // anonymous reader (queries frequently contain session/login tokens).
        if input.is_empty()
            || input.len() > MAX_URL
            || !input.is_ascii()
            || input.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
            || input.contains(['\\', '?', '#'])
            || !(input.starts_with("https://") || input.starts_with("http://"))
        {
            return Err(ReaderError::InvalidUrl);
        }
        let uri: Uri = input.parse().map_err(|_| ReaderError::InvalidUrl)?;
        let scheme = uri.scheme_str().ok_or(ReaderError::InvalidUrl)?;
        let authority = uri.authority().ok_or(ReaderError::InvalidUrl)?;
        let default_port = match scheme {
            "http" => 80,
            "https" => 443,
            _ => return Err(ReaderError::InvalidUrl),
        };
        if authority.as_str().contains(['@', '%'])
            || uri.query().is_some()
            || authority.port_u16().is_some_and(|p| p != default_port)
            || (authority.port().is_some() && authority.port_u16().is_none())
        {
            return Err(ReaderError::InvalidUrl);
        }
        if !browser_policy::is_public_http_url(input) {
            return Err(ReaderError::NonPublicDestination);
        }
        let host = authority.host();
        let unbracketed = host
            .strip_prefix('[')
            .and_then(|h| h.strip_suffix(']'))
            .unwrap_or(host);
        let literal = unbracketed.parse::<IpAddr>().ok();
        if let Some(ip) = literal {
            if !public_ip(ip) {
                return Err(ReaderError::NonPublicDestination);
            }
            // IPv4 alternate encodings accepted by some DNS/URL parsers are
            // not permitted. IPv6 literals must retain their brackets.
            if (ip.is_ipv4() && host != ip.to_string())
                || (ip.is_ipv6() && !(host.starts_with('[') && host.ends_with(']')))
            {
                return Err(ReaderError::InvalidUrl);
            }
        } else {
            // No single-label hosts, DNS search suffixes, ambiguous numeric IP
            // spellings, reserved local/custom names or trailing-dot aliases.
            let last = host.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
            if !host.contains('.')
                || host.ends_with('.')
                || last.bytes().all(|b| b.is_ascii_digit())
                || last.starts_with("0x")
                || matches!(last.as_str(), "onion" | "test" | "invalid" | "example")
                || host.contains(['[', ']', ':'])
            {
                return Err(ReaderError::InvalidUrl);
            }
        }
        let host = unbracketed.to_owned();
        Ok(Self { uri, host, literal, port: default_port })
    }
}

/// Additional conservative IPv6 restrictions beyond the pinned shared policy.
/// IPv4-embedded, NAT64, 6to4, IETF special/transition and documentation IPv6
/// ranges are intentionally not usable by the anonymous reader.
fn public_ip(ip: IpAddr) -> bool {
    if !browser_policy::is_public_ip(ip) {
        return false;
    }
    match ip {
        IpAddr::V4(_) => true,
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            // Only ordinary global-unicast 2000::/3; exclude 2001::/23 special
            // assignments, 2002::/16 6to4, and 3fff::/20 documentation.
            (seg[0] & 0xe000) == 0x2000
                && !(seg[0] == 0x2001 && seg[1] < 0x0200)
                && seg[0] != 0x2002
                && !(seg[0] == 0x3fff && seg[1] < 0x1000)
        }
    }
}

fn denied() -> Error {
    Error::Io(io::Error::new(io::ErrorKind::PermissionDenied, "reader blocked resolution"))
}
fn busy() -> Error {
    Error::Io(io::Error::new(io::ErrorKind::WouldBlock, "reader resolver busy"))
}

fn approved_addresses(addrs: &ResolvedSocketAddrs, port: u16) -> bool {
    !addrs.is_empty()
        && addrs.iter().all(|addr| {
            addr.port() == port
                && public_ip(addr.ip())
                && !matches!(addr, SocketAddr::V6(v6) if v6.scope_id() != 0 || v6.flowinfo() != 0)
        })
}

/// ureq passes this exact returned SocketAddr list to TcpConnector. No separate
/// preflight DNS followed by a second, unvalidated lookup. Mixed answers fail
/// closed, rather than filtering a private candidate and silently dialing another.
#[derive(Debug)]
struct PublicResolver<R>(R);

impl<R: Resolver> Resolver for PublicResolver<R> {
    fn resolve(
        &self,
        uri: &Uri,
        config: &Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, Error> {
        let nav = Navigation::parse(&uri.to_string()).map_err(|_| denied())?;
        if config.proxy().is_some() {
            return Err(denied());
        }
        let addrs = self.0.resolve(uri, config, timeout)?;
        if !approved_addresses(&addrs, nav.port)
            || nav.literal.is_some_and(|ip| addrs.iter().any(|addr| addr.ip() != ip))
        {
            return Err(denied());
        }
        Ok(addrs)
    }
}

// System DNS is not cancellable on every platform. Keep at most one unresolved
// worker alive even after a timeout; subsequent calls fail rather than spawn
// an unbounded number of abandoned getaddrinfo threads. No live DNS in tests.
static DNS_ACTIVE: AtomicBool = AtomicBool::new(false);
static REQUEST_ACTIVE: AtomicBool = AtomicBool::new(false);

struct Lease(&'static AtomicBool);
impl Lease {
    fn take(slot: &'static AtomicBool) -> Option<Self> {
        slot.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self(slot))
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[derive(Debug, Default)]
struct SystemResolver;

impl Resolver for SystemResolver {
    fn resolve(
        &self,
        uri: &Uri,
        _: &Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, Error> {
        let nav = Navigation::parse(&uri.to_string()).map_err(|_| denied())?;
        let mut out = self.empty();
        if let Some(ip) = nav.literal {
            out.push(SocketAddr::new(ip, nav.port));
            return Ok(out);
        }
        let lease = Lease::take(&DNS_ACTIVE).ok_or_else(busy)?;
        let limit = if timeout.after.is_not_happening() {
            DNS_TIMEOUT
        } else {
            DNS_TIMEOUT.min(*timeout.after)
        };
        let (tx, rx) = mpsc::sync_channel(1);
        // Absolute DNS name avoids local search suffixes. The original host in
        // nav.uri is unchanged for the HTTP Host field and TLS verification.
        let host = format!("{}.", nav.host);
        let port = nav.port;
        thread::Builder::new().name("reader-dns".into()).spawn(move || {
            let _lease = lease;
            let resolved = (host.as_str(), port).to_socket_addrs().and_then(|iter| {
                let mut unique = Vec::new();
                for addr in iter {
                    if !unique.contains(&addr) {
                        if unique.len() == MAX_ADDRESSES {
                            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "reader DNS answer limit"));
                        }
                        unique.push(addr);
                    }
                }
                Ok(unique)
            });
            let _ = tx.send(resolved);
        })?;
        let resolved = match rx.recv_timeout(limit) {
            Ok(result) => result?,
            Err(mpsc::RecvTimeoutError::Timeout) => return Err(Error::Timeout(timeout.reason)),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(Error::HostNotFound),
        };
        for addr in resolved {
            out.push(addr);
        }
        if out.is_empty() {
            return Err(Error::HostNotFound);
        }
        Ok(out)
    }
}

fn config() -> Config {
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .root_certs(RootCerts::WebPki)
        .client_cert(None)
        .use_sni(true)
        .disable_verification(false)
        .build();
    Agent::config_builder()
        .proxy(None) // Important: config defaults otherwise inspect ambient proxy env.
        .tls_config(tls)
        .max_redirects(0)
        .http_status_as_error(false)
        .max_idle_connections(0)
        .max_idle_connections_per_host(0)
        .max_response_header_size(16 * 1024)
        .timeout_global(Some(TOTAL_TIMEOUT))
        .timeout_resolve(Some(DNS_TIMEOUT))
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_per_read(Some(Duration::from_secs(4)))
        .timeout_per_write(Some(Duration::from_secs(4)))
        .user_agent("OpenCodeMobile-StaticReader/1")
        .accept("text/html, text/plain;q=0.9")
        .accept_encoding("identity")
        .build()
}

fn error(e: Error) -> ReaderError {
    match e {
        Error::Timeout(_) => ReaderError::Timeout,
        Error::Io(e) if e.kind() == io::ErrorKind::PermissionDenied => ReaderError::NonPublicDestination,
        Error::Io(e) if e.kind() == io::ErrorKind::WouldBlock => ReaderError::Busy,
        Error::BodyExceedsLimit(_) => ReaderError::TooLarge,
        _ => ReaderError::Network,
    }
}

/// Bounded inert text and untrusted same-origin source address suggestions.
/// No automatic navigation. Suggestions may only populate a user-editable
/// address; a separate explicit Read revalidates the full broker policy.
/// Do not feed text or URLs from it to an agent or render active markup.
#[derive(PartialEq, Eq)]
pub struct ReaderPage {
    text: String,
    truncated: bool,
    links: Vec<String>,
}
// A result may be observed in debug output by a future bridge. Never expose
// public webpage text (which can still contain personal or sensitive content).
impl fmt::Debug for ReaderPage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReaderPage").field("bytes", &self.text.len())
            .field("truncated", &self.truncated).field("links", &self.links.len()).finish()
    }
}

impl ReaderPage {
    pub fn text(&self) -> &str {
        &self.text
    }
    pub fn truncated(&self) -> bool {
        self.truncated
    }
    pub fn links(&self) -> &[String] {
        &self.links
    }

    /// Constant offline shell, with content escaped as text. No links, images,
    /// CSS from the server, forms, script, frames or native bridge. The eventual
    /// WebView caller must keep its own network/file/content/JS blocking settings.
    pub fn offline_html(&self) -> String {
        let mut html = String::from(
            "<!doctype html><html><head><meta charset=\"utf-8\">\
             <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
             <meta name=\"referrer\" content=\"no-referrer\">\
             <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'\">\
             <style>body{margin:18px;font:16px sans-serif;line-height:1.55}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}</style></head><body><pre>",
        );
        for ch in self.text.chars() {
            match ch {
                '&' => html.push_str("&amp;"),
                '<' => html.push_str("&lt;"),
                '>' => html.push_str("&gt;"),
                '"' => html.push_str("&quot;"),
                '\'' => html.push_str("&#39;"),
                _ => html.push(ch),
            }
        }
        if self.truncated {
            html.push_str("\n\n[Text truncated by the reader]");
        }
        html.push_str("</pre></body></html>");
        html
    }
}

/// The only real-network entry point. Call once after explicit user navigation
/// on a worker, not during startup, from model output or from preview HTML.
/// Ordinary HTTP is unauthenticated/unencrypted; HTTPS verifies WebPKI/SNI.
/// No login/cookies/session, redirect following, proxy or resource fetching.
pub fn fetch_explicit(input: &str) -> Result<ReaderPage, ReaderError> {
    let nav = Navigation::parse(input)?;
    let _lease = Lease::take(&REQUEST_ACTIVE).ok_or(ReaderError::Busy)?;
    // Explicit TCP+TLS connector, not a proxy-aware/default platform connector.
    let connector = ().chain(TcpConnector::default()).chain(RustlsConnector::default());
    let agent = Agent::with_parts(config(), connector, PublicResolver(SystemResolver));
    fetch_with_agent(&agent, nav)
}

fn one_header<'a>(headers: &'a HeaderMap, name: header::HeaderName) -> Result<Option<&'a str>, ReaderError> {
    let values = headers.get_all(name);
    let mut iter = values.iter();
    let value = iter.next();
    if iter.next().is_some() {
        return Err(ReaderError::UnsupportedContent);
    }
    value.map(|v| v.to_str().map_err(|_| ReaderError::UnsupportedContent)).transpose()
}

fn fetch_with_agent(agent: &Agent, nav: Navigation) -> Result<ReaderPage, ReaderError> {
    let mut response = agent.get(nav.uri.clone()).header("Connection", "close").call().map_err(error)?;
    let status = response.status().as_u16();
    if (300..400).contains(&status) {
        return Err(ReaderError::RedirectBlocked);
    }
    if status != 200 {
        return Err(ReaderError::HttpStatus(status));
    }
    let headers = response.headers();
    if one_header(headers, header::CONTENT_ENCODING)?
        .is_some_and(|value| !value.trim().eq_ignore_ascii_case("identity"))
    {
        return Err(ReaderError::UnsupportedEncoding);
    }
    if one_header(headers, header::CONTENT_DISPOSITION)?
        .is_some_and(|value| !value.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("inline"))
    {
        return Err(ReaderError::UnsupportedContent);
    }
    if let Some(length) = one_header(headers, header::CONTENT_LENGTH)? {
        let value = length.parse::<u64>().map_err(|_| ReaderError::UnsupportedContent)?;
        if value > MAX_BODY as u64 {
            return Err(ReaderError::TooLarge);
        }
    }
    let content_type = one_header(headers, header::CONTENT_TYPE)?.ok_or(ReaderError::UnsupportedContent)?;
    let (html, ascii) = parse_content_type(content_type)?;
    // The limit reader reports an error on the next read after reaching its
    // limit, so use MAX+1; a separate length check handles exact over-limit.
    let bytes = response.body_mut().with_config().limit((MAX_BODY + 1) as u64).read_to_vec().map_err(error)?;
    if bytes.len() > MAX_BODY {
        return Err(ReaderError::TooLarge);
    }
    if ascii && !bytes.is_ascii() {
        return Err(ReaderError::InvalidUtf8);
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| ReaderError::InvalidUtf8)?;
    let mut page = if html { html_text(text) } else { plain_text(text) };
    if html {
        page.links = links::source_links(text, &nav.uri);
    }
    if page.text.trim().is_empty() {
        return Err(ReaderError::Empty);
    }
    Ok(page)
}

fn parse_content_type(value: &str) -> Result<(bool, bool), ReaderError> {
    let mut parts = value.split(';');
    let mime = parts.next().unwrap_or("").trim();
    let html = if mime.eq_ignore_ascii_case("text/html") {
        true
    } else if mime.eq_ignore_ascii_case("text/plain") {
        false
    } else {
        return Err(ReaderError::UnsupportedContent);
    };
    let mut charset = None;
    for part in parts {
        let (name, value) = part.trim().split_once('=').ok_or(ReaderError::UnsupportedContent)?;
        if !name.trim().eq_ignore_ascii_case("charset") || charset.is_some() {
            return Err(ReaderError::UnsupportedContent);
        }
        let value = value.trim();
        let value = value.strip_prefix('"').and_then(|v| v.strip_suffix('"')).unwrap_or(value);
        charset = Some(value);
    }
    let ascii = match charset {
        None => false,
        Some(v) if v.eq_ignore_ascii_case("utf-8") => false,
        Some(v) if v.eq_ignore_ascii_case("us-ascii") => true,
        _ => return Err(ReaderError::UnsupportedEncoding),
    };
    Ok((html, ascii))
}

#[derive(Default)]
struct Text {
    out: String,
    truncated: bool,
}
impl Text {
    fn push(&mut self, ch: char) {
        if self.truncated {
            return;
        }
        // Strip control/formatting characters that obscure text boundaries.
        if (ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
            || matches!(ch, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
        {
            return;
        }
        let ch = if ch == '\r' { '\n' } else if ch == '\t' { ' ' } else { ch };
        if self.out.len() + ch.len_utf8() > MAX_TEXT {
            self.truncated = true;
        } else {
            self.out.push(ch);
        }
    }
    fn space(&mut self, line: bool) {
        if self.out.is_empty() || self.truncated {
            return;
        }
        if line {
            while self.out.ends_with(' ') {
                self.out.pop();
            }
            if !self.out.ends_with('\n') {
                self.push('\n');
            }
        } else if !self.out.ends_with([' ', '\n']) {
            self.push(' ');
        }
    }
    fn finish(mut self) -> ReaderPage {
        self.out.truncate(self.out.trim_end().len());
        ReaderPage { text: self.out, truncated: self.truncated, links: Vec::new() }
    }
}

fn plain_text(input: &str) -> ReaderPage {
    let mut text = Text::default();
    for ch in input.chars() {
        text.push(ch);
        if text.truncated {
            break;
        }
    }
    text.finish()
}

// This is intentionally a small best-effort text extractor, not an HTML
// sanitizer/parser. Malformed markup and hidden elements may yield incomplete
// plain text. Security NEVER depends on tag recognition: all extracted text is
// escaped when rendered by ReaderPage::offline_html, even text from hostile tags.
fn html_text(input: &str) -> ReaderPage {
    let lower = input.to_ascii_lowercase();
    let mut pos = 0;
    let mut text = Text::default();
    while pos < input.len() && !text.truncated {
        let rest = &input[pos..];
        if rest.starts_with("<!--") {
            match rest[4..].find("-->") {
                Some(i) => pos += 4 + i + 3,
                None => break,
            }
            continue;
        }
        if rest.starts_with('<') {
            let Some(end) = tag_end(rest) else {
                // Incomplete/malformed tag: do not interpret remaining bytes.
                break;
            };
            let raw = &lower[pos + 1..pos + end];
            let name = raw.trim_start_matches(['/', ' ']).split(|c: char| c.is_ascii_whitespace() || c == '/').next().unwrap_or("");
            if matches!(name, "br" | "p" | "div" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "li" | "ul" | "ol" | "tr" | "main" | "section" | "article" | "header" | "footer" | "blockquote" | "pre" | "table") {
                text.space(true);
            }
            pos += end + 1;
            if !raw.starts_with('/') && matches!(name, "script" | "style" | "head" | "template" | "noscript" | "svg" | "math" | "iframe" | "object" | "canvas") {
                if let Some(next) = raw_end(&lower, pos, name) {
                    pos = next;
                } else {
                    break;
                }
            }
            continue;
        }
        if rest.starts_with('&') {
            if let Some((ch, n)) = entity(rest) {
                if ch.is_whitespace() { text.space(false); } else { text.push(ch); }
                pos += n;
                continue;
            }
        }
        let ch = rest.chars().next().expect("nonempty remaining text");
        if ch.is_whitespace() { text.space(false); } else { text.push(ch); }
        pos += ch.len_utf8();
    }
    text.finish()
}

fn tag_end(rest: &str) -> Option<usize> {
    let mut quote = 0u8;
    for (i, b) in rest.bytes().enumerate().skip(1) {
        if quote != 0 {
            if b == quote { quote = 0; }
        } else if b == b'\'' || b == b'"' {
            quote = b;
        } else if b == b'>' {
            return Some(i);
        }
    }
    None
}

fn raw_end(lower: &str, mut pos: usize, name: &str) -> Option<usize> {
    let needle = format!("</{name}");
    while let Some(index) = lower[pos..].find(&needle) {
        let at = pos + index;
        let after = at + needle.len();
        if lower.as_bytes().get(after).is_some_and(|b| b.is_ascii_whitespace() || matches!(b, b'>' | b'/')) {
            return tag_end(&lower[at..]).map(|end| at + end + 1);
        }
        pos = after;
    }
    None
}

fn entity(rest: &str) -> Option<(char, usize)> {
    // Limit lookahead to a few ASCII bytes; no unbounded scans on '&' runs.
    let end = rest.bytes().take(17).position(|b| b == b';')?;
    let value = rest.get(1..end)?;
    let ch = match value {
        "amp" => '&', "lt" => '<', "gt" => '>', "quot" => '"', "apos" => '\'',
        "nbsp" => ' ',
        _ => {
            let digits = value.strip_prefix('#')?;
            let n = if let Some(hex) = digits.strip_prefix('x').or_else(|| digits.strip_prefix('X')) {
                u32::from_str_radix(hex, 16).ok()?
            } else {
                digits.parse::<u32>().ok()?
            };
            char::from_u32(n)?
        }
    };
    Some((ch, end + 1))
}

#[cfg(test)]
mod tests;
