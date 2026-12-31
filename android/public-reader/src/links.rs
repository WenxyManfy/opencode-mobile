//! Conservative source-address suggestions, NOT an HTML parser, sanitizer or
//! DOM link list. Never render anchors or interpret page labels. Only the exact
//! candidate may fill the user's address field; a separate explicit Read runs
//! the original navigation and fresh public DNS/TLS checks.
use super::{MAX_BODY, Navigation, raw_end, tag_end};
use ureq::http::Uri;

pub(super) const MAX_LINKS: usize = 8;
pub(super) const MAX_LINK: usize = 512;

pub(super) fn candidate(base: &Uri, href: &str) -> Option<String> {
    if base.scheme_str() != Some("https") || href.is_empty() || href.len() > MAX_LINK {
        return None;
    }
    let authority = base.authority()?.as_str();
    let prefix = format!("https://{authority}");
    let path = if href.starts_with('/') {
        href
    } else {
        href.strip_prefix(&prefix)?
    };
    // Only literal, simple paths. No scheme-relative/relative/base resolving,
    // escapes, entities, credentials, query, fragments or dot segments.
    if !path.starts_with('/') || path.contains("//")
        || path.split('/').any(|p| matches!(p, "." | ".."))
        || !path.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~'))
    {
        return None;
    }
    let url = format!("{prefix}{path}");
    if url.len() > MAX_LINK { return None; }
    let nav = Navigation::parse(&url).ok()?;
    if nav.uri.scheme_str() != Some("https") || nav.uri.authority()?.as_str() != authority {
        return None;
    }
    Some(url)
}

// Deliberately strict, bounded attribute reading. Unsupported or duplicate
// attributes, unquoted values, malformed markup and obvious hidden/download
// anchors are skipped. Never decode entities or trust labels/title/handlers.
fn quoted_href(tag: &str) -> Option<&str> {
    if tag.len() > 4096 { return None; }
    let b = tag.as_bytes();
    if !b.first()?.eq_ignore_ascii_case(&b'a') || !b.get(1)?.is_ascii_whitespace() {
        return None;
    }
    let mut at = 1;
    let mut names = Vec::<String>::new();
    let mut href = None;
    while at < b.len() {
        if !b[at].is_ascii_whitespace() { return None; }
        while at < b.len() && b[at].is_ascii_whitespace() { at += 1; }
        if at == b.len() { break; }
        let start = at;
        while at < b.len() && (b[at].is_ascii_alphanumeric() || matches!(b[at], b'-' | b'_' | b':')) { at += 1; }
        if start == at || names.len() == 16 { return None; }
        let name = tag[start..at].to_ascii_lowercase();
        if names.contains(&name) || matches!(name.as_str(), "hidden" | "aria-hidden" | "style" | "download")
            || name.starts_with("on")
        { return None; }
        while at < b.len() && b[at].is_ascii_whitespace() { at += 1; }
        if b.get(at) != Some(&b'=') { return None; }
        at += 1;
        while at < b.len() && b[at].is_ascii_whitespace() { at += 1; }
        let quote = *b.get(at)?;
        if !matches!(quote, b'\'' | b'"') { return None; }
        at += 1;
        let start = at;
        while at < b.len() && b[at] != quote {
            if b[at] == b'<' || b[at].is_ascii_control() { return None; }
            at += 1;
        }
        if at == b.len() { return None; }
        if name == "href" { href = Some(&tag[start..at]); }
        names.push(name);
        at += 1;
    }
    href
}

pub(super) fn source_links(input: &str, base: &Uri) -> Vec<String> {
    if input.len() > MAX_BODY || base.scheme_str() != Some("https") { return Vec::new(); }
    let lower = input.to_ascii_lowercase();
    // Reject even potential base declarations anywhere, including ambiguous
    // malformed markup. False negatives are preferred to another destination.
    if lower.contains("<base") { return Vec::new(); }
    let mut links = Vec::new();
    let mut pos = 0;
    let mut suppressed = Vec::<&str>::new();
    while let Some(offset) = input[pos..].find('<') {
        pos += offset;
        let rest = &input[pos..];
        if rest.starts_with("<!--") {
            let Some(end) = rest[4..].find("-->") else { return Vec::new(); };
            pos += 4 + end + 3;
            continue;
        }
        let Some(end) = tag_end(rest) else { return Vec::new(); };
        let raw = &lower[pos + 1..pos + end];
        // Nonstandard declarations or nested malformed tags are not a reason
        // to guess about source context. Ordinary DOCTYPE is harmless.
        if raw.contains('<') || raw.starts_with('?') || (raw.starts_with('!') && !raw.starts_with("!doctype ")) {
            return Vec::new();
        }
        let closing = raw.starts_with('/');
        let name = raw.strip_prefix('/').unwrap_or(raw).split(|c: char| c.is_ascii_whitespace() || c == '/').next().unwrap_or("");
        let original = &input[pos + 1..pos + end];
        pos += end + 1;
        if name == "plaintext" { return Vec::new(); }
        if !closing && matches!(name, "script" | "style" | "title" | "textarea" | "xmp" | "iframe" | "noembed" | "noframes") {
            let Some(next) = raw_end(&lower, pos, name) else { return Vec::new(); };
            // HTML script escaped states can differ from simple raw scanning.
            // Suppress suggestions instead of guessing in those cases.
            if name == "script" && (lower[pos..next].contains("<!--") || lower[pos..next].contains("<![cdata")) {
                return Vec::new();
            }
            pos = next;
            continue;
        }
        if matches!(name, "head" | "template" | "noscript" | "svg" | "math" | "object" | "canvas" | "select") {
            if closing {
                if suppressed.pop() != Some(name) { return Vec::new(); }
            } else {
                if suppressed.len() >= 16 { return Vec::new(); }
                // Foreign self-closing containers are intentionally ambiguous.
                if raw.ends_with('/') { return Vec::new(); }
                suppressed.push(name);
            }
            continue;
        }
        if !closing && suppressed.is_empty() && name == "a" && links.len() < MAX_LINKS {
            if let Some(url) = quoted_href(original).and_then(|href| candidate(base, href)) {
                if !links.contains(&url) { links.push(url); }
            }
        }
        // Keep scanning even at MAX_LINKS so later malformed/base contexts
        // cannot silently change what the earlier suggestions mean.
    }
    if !suppressed.is_empty() { return Vec::new(); }
    links
}

#[cfg(test)]
mod tests {
    use super::*;
    fn base() -> Uri { "https://example.com/current/path".parse().unwrap() }

    #[test]
    fn exact_simple_same_origin_only() {
        for (in_url, out_url) in [
            ("/read/next", "https://example.com/read/next"),
            ("https://example.com/next", "https://example.com/next"),
            ("/", "https://example.com/"),
        ] { assert_eq!(candidate(&base(), in_url).as_deref(), Some(out_url)); }
        for bad in [
            "", "relative", "../up", "//example.com/other", "https://example.com.evil/x",
            "https://evil.example.com/x", "http://example.com/x", "https://example.com:443/x",
            "https://example.com@evil.com/x", "https://127.0.0.1/x", "file:///x", "javascript:x",
            "/a?token=secret", "/a#x", "/%2fother", "/%2e%2e", "/&amp;", "/a/../b", "/a/./b", "/a//b",
            "/a\\b", "/a b", "/a\nb", "/\u{202e}", "https://example.com",
        ] { assert!(candidate(&base(), bad).is_none()); }
        assert!(candidate(&base(), &format!("/{}", "a".repeat(MAX_LINK))).is_none());
        let internal: Uri = "https://127.0.0.1/home".parse().unwrap();
        assert!(candidate(&internal, "/next").is_none());
    }

    #[test]
    fn simple_quoted_source_candidates_no_labels_or_hidden_raw_context() {
        let doc = r#"<!doctype html><html><head><title><a href="/title"></a></title>
          <script>const text = '<a href="/script">';</script></head><body>
          <!-- <a href="/comment">hidden</a> -->
          <template><template><a href="/template">hidden</a></template></template>
          <textarea><a href="/textarea">hidden</a></textarea>
          <svg><a href="/foreign">hidden</a></svg>
          <div data-note="href='/attribute'">Text</div>
          <A CLASS='normal' HrEf = '/one'> misleading label </A>
          <a href="https://example.com/two">Two</a>
          <a href="/one">duplicate</a>
          <a href="/unsafe" href="/duplicate">duplicate attrs</a>
          <a href=/unquoted>not simple</a>
          <a hidden="hidden" href="/hidden">not offered</a>
          <a onclick="doSomething()" href="/handler">handler</a>
          <a href="https://evil.com/other">different origin</a>
          <a href="/foo?bar=secret">query</a>
          <a href="/a&amp;b">entity</a></body></html>"#;
        assert_eq!(source_links(doc, &base()), ["https://example.com/one", "https://example.com/two"]);
    }

    #[test]
    fn uncertain_markup_or_base_suppresses_suggestions() {
        for doc in [
            r#"<a href="/one">x</a><base href="https://evil.com/">"#,
            r#"<a href="/one">x</a><!-- unterminated"#,
            r#"<a href="/one">x</a><template><a href="/two">x</a>"#,
            r#"<a href="/one">x</a><script><!-- <script></script><a href="/fake">"#,
            r#"<a href="/one">x</a><textarea><a href="/two">x</a>"#,
            r#"<a href="/one">x</a><a href="/two"#,
            r#"<a href="/one">x</a><plaintext><a href="/two">x</a>"#,
        ] { assert!(source_links(doc, &base()).is_empty()); }
    }

    #[test]
    fn counts_are_bounded_and_late_ambiguity_fails_closed() {
        let doc = (0..100).map(|i| format!(r#"<a href="/link-{i}">x</a>"#)).collect::<String>();
        let found = source_links(&doc, &base());
        assert_eq!(found.len(), MAX_LINKS);
        assert_eq!(found[7], "https://example.com/link-7");
        assert!(source_links(&(doc + "<base href='/'>"), &base()).is_empty());
    }
}
