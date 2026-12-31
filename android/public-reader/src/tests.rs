//! All transport and DNS fixtures are in memory. These tests never open a
//! socket, perform system DNS, contact a site, or use account credentials.
use super::*;
use std::sync::{Arc, Mutex};
use ureq::unversioned::transport::{Buffers, ConnectionDetails, LazyBuffers, Transport};

const URL: &str = "http://reader.example.com/read";
const PUBLIC: &str = "93.184.216.34:80"; // Synthetic address; never dialed.
const PUBLIC_V6: &str = "[2606:4700::1111]:80";

#[derive(Debug, Default)]
struct Trace {
    resolved: Vec<String>,
    connected: Vec<Vec<SocketAddr>>,
    sent: Vec<u8>,
}
type Shared = Arc<Mutex<Trace>>;

#[derive(Debug)]
struct MockResolver {
    addresses: Vec<SocketAddr>,
    trace: Shared,
}
impl Resolver for MockResolver {
    fn resolve(
        &self,
        uri: &Uri,
        _: &Config,
        _: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, Error> {
        self.trace.lock().unwrap().resolved.push(uri.to_string());
        let mut out = self.empty();
        for addr in &self.addresses {
            out.push(*addr);
        }
        Ok(out)
    }
}

#[derive(Debug)]
struct MockConnector {
    trace: Shared,
    response: Vec<u8>,
    timeout: bool,
}
impl Connector for MockConnector {
    type Out = MockTransport;
    fn connect(
        &self,
        details: &ConnectionDetails,
        chained: Option<()>,
    ) -> Result<Option<Self::Out>, Error> {
        assert!(chained.is_none());
        assert!(details.config.proxy().is_none());
        self.trace.lock().unwrap().connected.push(details.addrs.iter().copied().collect());
        Ok(Some(MockTransport {
            trace: self.trace.clone(),
            response: self.response.clone(),
            offset: 0,
            buffers: LazyBuffers::new(16 * 1024, 16 * 1024),
            timeout: self.timeout,
        }))
    }
}

#[derive(Debug)]
struct MockTransport {
    trace: Shared,
    response: Vec<u8>,
    offset: usize,
    buffers: LazyBuffers,
    timeout: bool,
}
impl Transport for MockTransport {
    fn buffers(&mut self) -> &mut dyn Buffers {
        &mut self.buffers
    }
    fn transmit_output(&mut self, amount: usize, _: NextTimeout) -> Result<(), Error> {
        self.trace.lock().unwrap().sent.extend_from_slice(&self.buffers.output()[..amount]);
        Ok(())
    }
    fn await_input(&mut self, _: NextTimeout) -> Result<bool, Error> {
        if self.timeout {
            return Err(Error::Timeout(ureq::Timeout::Global));
        }
        let buf = self.buffers.input_append_buf();
        let data = &self.response[self.offset..];
        let count = buf.len().min(data.len());
        buf[..count].copy_from_slice(&data[..count]);
        self.buffers.input_appended(count);
        self.offset += count;
        Ok(count != 0)
    }
    fn is_open(&mut self) -> bool {
        self.offset < self.response.len()
    }
}

fn agent(addresses: &[&str], response: Vec<u8>, timeout: bool) -> (Agent, Shared) {
    let trace = Shared::default();
    let resolver = PublicResolver(MockResolver {
        addresses: addresses.iter().map(|addr| addr.parse().unwrap()).collect(),
        trace: trace.clone(),
    });
    let connector = MockConnector { trace: trace.clone(), response, timeout };
    (Agent::with_parts(config(), connector, resolver), trace)
}
fn response(status: u16, headers: &str, body: &[u8]) -> Vec<u8> {
    let mut result = format!(
        "HTTP/1.1 {status} Fixture\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n",
        body.len(),
    ).into_bytes();
    result.extend_from_slice(body);
    result
}
fn mock(addresses: &[&str], resp: Vec<u8>) -> (Result<ReaderPage, ReaderError>, Shared) {
    let (agent, trace) = agent(addresses, resp, false);
    (fetch_with_agent(&agent, Navigation::parse(URL).unwrap()), trace)
}
fn plain(body: &[u8]) -> Vec<u8> {
    response(200, "Content-Type: text/plain; charset=UTF-8\r\n", body)
}

#[test]
fn allowed_explicit_addresses() {
    for s in [
        URL,
        "https://reader.example.com/",
        "https://reader.example.com:443/a%20b",
        "http://93.184.216.34/",
        "https://[2606:4700::1111]/",
        "http://reader.example.com:80/",
    ] {
        assert!(Navigation::parse(s).is_ok(), "{s}");
    }
}

#[test]
fn rejected_credentialed_ambiguous_nonpublic_and_nonweb_urls() {
    for value in [
        "", " https://reader.example.com/", "HTTPS://reader.example.com/",
        "http://reader.example.com:0/", "http://reader.example.com:8080/", "https://reader.example.com:80/",
        "https://reader.example.com/?q=test", "https://reader.example.com/#fragment",
        "https://user:pass@reader.example.com/", "https://reader.example.com@127.0.0.1/",
        "https://reader.example.com\\@127.0.0.1/", "https://reader%2eexample.com/",
        "file:///etc/passwd", "content://settings", "data:text/html,hi", "javascript:void(0)",
        "http://localhost/", "http://foo.localhost/", "http://thing.local/", "http://metadata.goog/",
        "http://localserver/", "http://reader.example.com./", "http://reader.example.test/",
        "http://foo.onion/", "http://127.1/", "http://2130706433/", "http://0177.0.0.1/",
        "http://0x7f000001/", "http://134744072/", "http://10.1.2.3/",
        "http://172.16.0.1/", "http://192.168.1.1/", "http://100.64.1.1/",
        "http://169.254.169.254/", "http://198.18.1.1/", "http://192.0.2.1/",
        "http://224.0.0.1/", "http://[::1]/", "http://[::ffff:93.184.216.34]/",
        "http://[fe80::1%25wlan0]/", "http://[fd00:ec2::254]/",
        "http://[64:ff9b::5db8:d822]/", "http://[2002:5db8:d822::1]/",
        "http://[2001:db8::1]/", "http://[3fff::1]/",
        "http://reader.example.com/a\nb",
    ] {
        // Navigation rejects before constructing a transport or invoking DNS.
        assert!(Navigation::parse(value).is_err(), "{value}");
        assert!(fetch_explicit(value).is_err(), "{value}");
    }
    assert!(Navigation::parse(&format!("https://reader.example.com/{}", "a".repeat(MAX_URL))).is_err());
}

#[test]
fn strict_address_policy_including_special_and_transition_ranges() {
    for ip in [
        "0.0.0.0", "10.0.0.1", "127.0.0.1", "100.64.0.1", "169.254.169.254",
        "172.31.0.1", "192.168.0.1", "192.0.0.1", "192.0.2.1", "198.18.0.1",
        "198.51.100.1", "203.0.113.1", "224.1.1.1", "255.255.255.255",
        "::", "::1", "::ffff:93.184.216.34", "::93.184.216.34",
        "64:ff9b::5db8:d822", "2002:5db8:d822::1", "2001::1", "2001:1::1",
        "2001:db8::1", "3fff::1", "fc00::1", "fd00:ec2::254", "fe80::1", "ff00::1",
    ] {
        assert!(!public_ip(ip.parse().unwrap()), "{ip}");
    }
    for ip in ["93.184.216.34", "8.8.8.8", "2606:4700::1111", "2003::a", "3000::1"] {
        assert!(public_ip(ip.parse().unwrap()), "{ip}");
    }
}

#[test]
fn actual_ureq_mock_dial_uses_only_vetted_resolved_addresses_and_anonymous_get() {
    let (result, trace) = mock(&[PUBLIC, PUBLIC_V6], plain(b"public fixture"));
    assert_eq!(result.unwrap().text(), "public fixture");
    let trace = trace.lock().unwrap();
    assert_eq!(trace.resolved, [URL]);
    assert_eq!(trace.connected, [vec![PUBLIC.parse::<SocketAddr>().unwrap(), PUBLIC_V6.parse().unwrap()]]);
    let request = String::from_utf8_lossy(&trace.sent).to_ascii_lowercase();
    assert!(request.starts_with("get /read http/1.1\r\n"), "{request}");
    assert!(request.contains("\r\nhost: reader.example.com\r\n"));
    assert!(request.contains("\r\naccept-encoding: identity\r\n"));
    assert!(request.contains("\r\nconnection: close\r\n"));
    assert!(request.contains("\r\nuser-agent: opencodemobile-staticreader/1\r\n"));
    for header in ["authorization:", "proxy-authorization:", "cookie:", "referer:"] {
        assert!(!request.contains(header));
    }
    assert!(request.ends_with("\r\n\r\n"));
}

#[test]
fn dns_mixed_empty_wrong_port_and_scoped_answers_never_connect() {
    for addresses in [
        vec!["127.0.0.1:80"],
        vec![PUBLIC, "192.168.1.1:80"],
        vec![PUBLIC, "169.254.169.254:80"],
        vec![PUBLIC, "[::ffff:5db8:d822]:80"],
        vec!["93.184.216.34:443"],
        vec!["[2002:5db8:d822::1]:80"],
        vec!["[2606:4700::1111%2]:80"],
        vec![],
    ] {
        let (res, trace) = mock(&addresses, plain(b"must not connect"));
        assert_eq!(res.unwrap_err(), ReaderError::NonPublicDestination, "{addresses:?}");
        let trace = trace.lock().unwrap();
        assert_eq!(trace.resolved.len(), 1);
        assert!(trace.connected.is_empty());
        assert!(trace.sent.is_empty());
    }
}

#[test]
fn literal_cannot_be_substituted_at_resolver() {
    let (agent, trace) = agent(&["8.8.8.8:80"], plain(b"not the requested literal"), false);
    let nav = Navigation::parse("http://93.184.216.34/").unwrap();
    assert_eq!(fetch_with_agent(&agent, nav).unwrap_err(), ReaderError::NonPublicDestination);
    assert!(trace.lock().unwrap().connected.is_empty());
}

#[test]
fn redirects_including_public_and_private_location_never_issue_second_request() {
    for status in [301, 302, 303, 307, 308] {
        for location in ["http://127.0.0.1/private", "https://second.example.com/next", "file:///private", "/relative"] {
            let hdr = format!("Location: {location}\r\nContent-Type: text/plain\r\n");
            let (res, trace) = mock(&[PUBLIC], response(status, &hdr, b"redirect"));
            let e = res.unwrap_err();
            assert_eq!(e, ReaderError::RedirectBlocked);
            assert!(!e.to_string().contains(location));
            let trace = trace.lock().unwrap();
            assert_eq!(trace.resolved.len(), 1);
            assert_eq!(trace.connected.len(), 1);
            assert_eq!(String::from_utf8_lossy(&trace.sent).matches("GET ").count(), 1);
        }
    }
}

#[test]
fn response_boundaries_and_content_types() {
    let cases: Vec<(Vec<u8>, ReaderError)> = vec![
        (response(401, "Content-Type: text/plain\r\n", b"login"), ReaderError::HttpStatus(401)),
        (response(204, "Content-Type: text/plain\r\n", b""), ReaderError::HttpStatus(204)),
        (response(200, "", b"missing type"), ReaderError::UnsupportedContent),
        (response(200, "Content-Type: application/json\r\n", b"{}"), ReaderError::UnsupportedContent),
        (response(200, "Content-Type: image/png\r\n", b"png"), ReaderError::UnsupportedContent),
        (response(200, "Content-Type: text/plain; charset=latin1\r\n", b"bad"), ReaderError::UnsupportedEncoding),
        (response(200, "Content-Type: text/plain; charset=UTF-8; charset=UTF-8\r\n", b"bad"), ReaderError::UnsupportedContent),
        (response(200, "Content-Type: text/plain\r\nContent-Type: text/html\r\n", b"ambiguous"), ReaderError::UnsupportedContent),
        (response(200, "Content-Type: text/plain\r\nContent-Encoding: gzip\r\n", b"gzip"), ReaderError::UnsupportedEncoding),
        (response(200, "Content-Type: text/plain\r\nContent-Disposition: attachment; filename=x\r\n", b"download"), ReaderError::UnsupportedContent),
        (plain(&[0xff, 0xfe]), ReaderError::InvalidUtf8),
        (response(200, "Content-Type: text/plain; charset=US-ASCII\r\n", "é".as_bytes()), ReaderError::InvalidUtf8),
        (plain(b" \r\n\t "), ReaderError::Empty),
        (plain(&vec![b'x'; MAX_BODY + 1]), ReaderError::TooLarge),
    ];
    for (wire, expected) in cases {
        assert_eq!(mock(&[PUBLIC], wire).0.unwrap_err(), expected);
    }
    let valid = response(200, "Content-Type: text/plain; charset=\"utf-8\"\r\nContent-Encoding: identity\r\n", "Русский текст".as_bytes());
    assert_eq!(mock(&[PUBLIC], valid).0.unwrap().text(), "Русский текст");
}

#[test]
fn chunked_body_limit_and_exact_maximum() {
    let body = vec![b'x'; MAX_BODY + 5];
    let mut wire = format!(
        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n",
        body.len()
    ).into_bytes();
    wire.extend_from_slice(&body);
    wire.extend_from_slice(b"\r\n0\r\n\r\n");
    assert_eq!(mock(&[PUBLIC], wire).0.unwrap_err(), ReaderError::TooLarge);
    let page = mock(&[PUBLIC], plain(&vec![b'x'; MAX_BODY])).0.unwrap();
    assert_eq!(page.text().len(), MAX_TEXT);
    assert!(page.truncated());
}

#[test]
fn timeout_is_bounded_and_reported_without_raw_error() {
    let (agent, trace) = agent(&[PUBLIC], vec![], true);
    assert_eq!(
        fetch_with_agent(&agent, Navigation::parse(URL).unwrap()).unwrap_err(),
        ReaderError::Timeout,
    );
    assert_eq!(trace.lock().unwrap().connected.len(), 1);
}

#[test]
fn text_extraction_is_best_effort_but_output_is_inert_even_for_hostile_markup() {
    let source = r#"<!doctype html><html><head><title>hidden title</title>
<meta http-equiv="refresh" content="0;url=http://127.0.0.1">
<style>hidden-css{background:url(http://bad)}</style></head>
<body><h1>Public &amp; readable</h1><p>Hello &#x1F642; <b>world</b></p>
<script>hidden-script()</script><style>hidden-style</style>
<iframe src="http://127.0.0.1">hidden-frame</iframe>
<svg onload="bad()">hidden-svg</svg><a href="http://127.0.0.1">link label</a>
<img src="http://bad" onerror="bad()"><!-- hidden-comment -->
<p>&lt;img src=http://bad onerror=bad()&gt; &quot;quote&quot;</p>
</body></html>"#;
    let page = mock(&[PUBLIC], response(200, "Content-Type: text/html; charset=UTF-8\r\n", source.as_bytes())).0.unwrap();
    let text = page.text();
    for phrase in ["Public & readable", "Hello 🙂 world", "link label", "<img src=http://bad onerror=bad()>", "\"quote\""] {
        assert!(text.contains(phrase), "{text}");
    }
    for hidden in ["hidden title", "hidden-css", "hidden-script", "hidden-style", "hidden-frame", "hidden-svg", "hidden-comment"] {
        assert!(!text.contains(hidden), "{text}");
    }
    let html = page.offline_html();
    assert!(html.contains("default-src 'none'") && html.contains("connect-src 'none'"));
    assert!(html.contains("&lt;img src=http://bad onerror=bad()&gt;"));
    for active in ["<img", "<script", "<iframe", "<svg", "<a ", "http-equiv=\"refresh\""] {
        assert!(!html.contains(active), "{active}");
    }
}

#[test]
fn plain_text_can_never_become_markup_and_bidi_controls_are_removed() {
    let page = mock(&[PUBLIC], plain("<script>bad()</script>\n&\"'\u{202e}".as_bytes())).0.unwrap();
    assert!(!page.text().contains('\u{202e}'));
    let html = page.offline_html();
    assert!(html.contains("&lt;script&gt;bad()&lt;/script&gt;\n&amp;&quot;&#39;"));
    assert!(!html.contains("<script>"));
    let large = plain_text(&"&".repeat(MAX_TEXT + 100));
    assert!(large.truncated());
    assert!(large.offline_html().len() < 128 * 1024);
}

#[test]
fn fixed_config_disables_proxy_redirects_tls_bypass_and_connection_reuse() {
    let conf = config();
    assert!(conf.proxy().is_none());
    assert_eq!(conf.max_redirects(), 0);
    assert_eq!(conf.max_idle_connections(), 0);
    assert_eq!(conf.max_idle_connections_per_host(), 0);
    assert_eq!(conf.max_response_header_size(), 16 * 1024);
    let tls = conf.tls_config();
    assert_eq!(tls.provider(), TlsProvider::Rustls);
    assert!(matches!(tls.root_certs(), RootCerts::WebPki));
    assert!(tls.client_cert().is_none());
    assert!(tls.use_sni());
    assert!(!tls.disable_verification());
}

#[test]
fn dns_and_request_leases_are_nonreentrant_and_release_on_drop() {
    static SLOT: AtomicBool = AtomicBool::new(false);
    let lease = Lease::take(&SLOT).unwrap();
    assert!(Lease::take(&SLOT).is_none());
    drop(lease);
    assert!(Lease::take(&SLOT).is_some());
}

#[test]
fn https_source_suggestions_never_start_another_mock_request() {
    // All socket/TLS stand-ins are in-memory. Mark the fake transport as TLS
    // only so ureq's HTTPS request path can be exercised without a real socket;
    // this fixture is NOT evidence of a live TLS handshake.
    #[derive(Debug)]
    struct MockTls(MockTransport);
    impl Transport for MockTls {
        fn buffers(&mut self) -> &mut dyn Buffers { self.0.buffers() }
        fn transmit_output(&mut self, n: usize, timeout: NextTimeout) -> Result<(), Error> {
            self.0.transmit_output(n, timeout)
        }
        fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, Error> { self.0.await_input(timeout) }
        fn is_open(&mut self) -> bool { self.0.is_open() }
        fn is_tls(&self) -> bool { true }
    }
    #[derive(Debug)]
    struct TlsConnector(MockConnector);
    impl Connector for TlsConnector {
        type Out = MockTls;
        fn connect(&self, details: &ConnectionDetails, chain: Option<()>) -> Result<Option<Self::Out>, Error> {
            self.0.connect(details, chain).map(|result| result.map(MockTls))
        }
    }
    let html = br#"<html><body><p>Reader fixture</p>
        <a href="/next">same authority</a>
        <a href="https://reader.example.com/another">same authority</a>
        <a href="https://other.example.com/cross">cross origin</a>
        <a href="https://127.0.0.1/local">private destination</a>
        <img src="/image"><script>const text = '<a href="/script">';</script>
        </body></html>"#;
    let address = "https://reader.example.com/read";
    for (mime, expected) in [
        ("text/html", vec!["https://reader.example.com/next", "https://reader.example.com/another"]),
        ("text/plain", Vec::new()),
    ] {
        let trace = Shared::default();
        let resolver = PublicResolver(MockResolver {
            addresses: vec!["93.184.216.34:443".parse().unwrap()], trace: trace.clone(),
        });
        let connector = TlsConnector(MockConnector {
            trace: trace.clone(),
            response: response(200, &format!("Content-Type: {mime}; charset=UTF-8\r\n"), html),
            timeout: false,
        });
        let agent = Agent::with_parts(config(), connector, resolver);
        let page = fetch_with_agent(&agent, Navigation::parse(address).unwrap()).unwrap();
        assert_eq!(page.links(), expected);
        let seen = trace.lock().unwrap();
        assert_eq!(seen.resolved, [address]);
        assert_eq!(seen.connected, [vec!["93.184.216.34:443".parse::<SocketAddr>().unwrap()]]);
        let request = String::from_utf8_lossy(&seen.sent);
        assert!(request.starts_with("GET /read HTTP/1.1\r\n"));
        assert_eq!(request.matches("GET ").count(), 1);
        assert!(!request.contains("/next") && !request.contains("/another") && !request.contains("/image"));
    }
}
