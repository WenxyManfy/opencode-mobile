//! Small, read-only process protocol. The only request is a single explicit
//! HTTPS address on stdin, closed by the caller. Bounded same-origin candidate
//! URLs are data only, never logs or automatic navigation.
use super::{MAX_TEXT, MAX_URL, Navigation, ReaderError, ReaderPage, fetch_explicit, links};
use std::io::{self, Read, Write};

const MAGIC: &str = "OCM-READER/2";

fn error_code(error: ReaderError) -> &'static str {
    match error {
        ReaderError::InvalidUrl => "INVALID_URL",
        ReaderError::NonPublicDestination => "DENIED",
        ReaderError::Busy => "BUSY",
        ReaderError::Network => "NETWORK",
        ReaderError::Timeout => "TIMEOUT",
        ReaderError::RedirectBlocked => "REDIRECT",
        ReaderError::HttpStatus(_) => "HTTP_STATUS",
        ReaderError::UnsupportedContent => "CONTENT",
        ReaderError::UnsupportedEncoding => "ENCODING",
        ReaderError::TooLarge => "TOO_LARGE",
        ReaderError::InvalidUtf8 => "UTF8",
        ReaderError::Empty => "EMPTY",
    }
}

fn rejected(out: &mut impl Write, error: ReaderError) -> io::Result<()> {
    writeln!(out, "{MAGIC} ERR {}", error_code(error))?;
    out.flush()
}

fn serve_with(
    input: impl Read,
    mut output: impl Write,
    fetch: impl FnOnce(&str) -> Result<ReaderPage, ReaderError>,
) -> io::Result<()> {
    // Require a complete length-prefixed request. If the launcher dies during
    // a write, EOF on a valid-looking URL prefix is NOT a valid request.
    const MAX_FRAME: usize = MAX_URL + 64;
    let mut bytes = Vec::new();
    if input.take((MAX_FRAME + 1) as u64).read_to_end(&mut bytes).is_err() || bytes.len() > MAX_FRAME {
        return rejected(&mut output, ReaderError::InvalidUrl);
    }
    let Some(newline) = bytes.iter().position(|&b| b == b'\n').filter(|&n| n <= 63) else {
        return rejected(&mut output, ReaderError::InvalidUrl);
    };
    let Ok(header) = std::str::from_utf8(&bytes[..newline]) else {
        return rejected(&mut output, ReaderError::InvalidUrl);
    };
    let Some(count) = header.strip_prefix("OCM-READER/2 GET ") else {
        return rejected(&mut output, ReaderError::InvalidUrl);
    };
    if count.is_empty() || count.starts_with('0') || count.len() > 4 || !count.bytes().all(|b| b.is_ascii_digit()) {
        return rejected(&mut output, ReaderError::InvalidUrl);
    }
    let Some(length) = count.parse::<usize>().ok().filter(|&n| n <= MAX_URL) else {
        return rejected(&mut output, ReaderError::InvalidUrl);
    };
    let body = &bytes[newline + 1..];
    if length != body.len() { return rejected(&mut output, ReaderError::InvalidUrl); }
    let Ok(url) = std::str::from_utf8(body) else {
        return rejected(&mut output, ReaderError::InvalidUrl);
    };
    // The standalone broker has HTTP fixtures, but the Android product action
    // must respect its no-cleartext policy. No trimming or silent truncation.
    if !url.starts_with("https://") {
        return rejected(&mut output, ReaderError::InvalidUrl);
    }
    let nav = match Navigation::parse(url) {
        Ok(nav) => nav,
        Err(error) => return rejected(&mut output, error),
    };
    match fetch(url) {
        Ok(page) => {
            let text = page.text();
            if text.len() > MAX_TEXT {
                return rejected(&mut output, ReaderError::TooLarge);
            }
            if text.trim().is_empty() {
                return rejected(&mut output, ReaderError::Empty);
            }
            // Exact UTF-8 body followed by count-bounded length-prefixed ASCII
            // suggestions. Independently validate the candidates again at the
            // protocol boundary; never echo a rejected URL or partial frame.
            let suggestions = page.links();
            if suggestions.len() > links::MAX_LINKS {
                return rejected(&mut output, ReaderError::TooLarge);
            }
            if suggestions.iter().enumerate().any(|(i, link)| {
                links::candidate(&nav.uri, link).as_deref() != Some(link.as_str())
                    || suggestions[..i].contains(link)
            }) {
                return rejected(&mut output, ReaderError::UnsupportedContent);
            }
            writeln!(output, "{MAGIC} OK {} {} {}", u8::from(page.truncated()), text.len(), suggestions.len())?;
            output.write_all(text.as_bytes())?;
            for link in suggestions {
                writeln!(output, "{}", link.len())?;
                output.write_all(link.as_bytes())?;
            }
            output.flush()
        }
        Err(error) => rejected(&mut output, error),
    }
}

/// Standalone executable entry: one explicit request, one result frame. The
/// caller must close stdin, bound child lifetime/output and show only plain text.
pub fn serve_explicit(input: impl Read, output: impl Write) -> io::Result<()> {
    serve_with(input, output, fetch_explicit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn frame(url: &[u8]) -> Vec<u8> {
        let mut frame = format!("OCM-READER/2 GET {}\n", url.len()).into_bytes();
        frame.extend_from_slice(url);
        frame
    }

    fn mock(input: &[u8], response: Result<ReaderPage, ReaderError>) -> Vec<u8> {
        let mut out = Vec::new();
        serve_with(frame(input).as_slice(), &mut out, |_| response).unwrap();
        out
    }

    #[test]
    fn rejects_invalid_and_cleartext_before_any_fetch() {
        let calls = Cell::new(0);
        let mut oversized = b"https://example.com/".to_vec();
        oversized.extend(std::iter::repeat_n(b'a', MAX_URL));
        let bad: Vec<&[u8]> = vec![
            b"", b"http://example.com/", b"file:///tmp/x", b" https://example.com/",
            b"https://example.com/\n", b"https://example.com/?token=secret",
            b"https://example.com/#fragment", b"https://user:pass@example.com/",
            b"https://127.0.0.1/", b"https://169.254.169.254/", b"https://[::1]/",
            b"https://example.com:444/", b"https://exam\\ple.com/", &[0xff], &oversized,
        ];
        for input in bad {
            let mut out = Vec::new();
            serve_with(frame(input).as_slice(), &mut out, |_| {
                calls.set(calls.get() + 1);
                Err(ReaderError::Network)
            }).unwrap();
            assert!(out == b"OCM-READER/2 ERR INVALID_URL\n" || out == b"OCM-READER/2 ERR DENIED\n");
        }
        assert_eq!(calls.get(), 0);
    }

    #[test]
    fn incomplete_overlong_or_malformed_frame_never_fetches() {
        for raw in [b"https://example.com/".as_slice(), b"OCM-READER/2 GET 50\nhttps://example.com/",
            b"OCM-READER/2 GET 1\nhttps://example.com/", b"OCM-READER/2 GET 019\nhttps://example.com/",
            b"OCM-READER/2 GET +19\nhttps://example.com/", b"OCM-READER/2 POST 19\nhttps://example.com/",
            b"OCM-READER/2 GET 19\nhttps://example.com/\n", b"OCM-READER/2 GET 0\n"] {
            let mut out = Vec::new();
            serve_with(raw, &mut out, |_| panic!("fetch on malformed frame")).unwrap();
            assert_eq!(out, b"OCM-READER/2 ERR INVALID_URL\n");
        }
    }

    #[test]
    fn one_explicit_fetch_exact_inert_utf8_frame() {
        let url = "https://example.com/only-fixture";
        let text = "Пример 🌲\n<script>not active</script>\nOCM-READER/2 ERR NETWORK";
        let calls = Cell::new(0);
        let mut out = Vec::new();
        serve_with(frame(url.as_bytes()).as_slice(), &mut out, |received| {
            assert_eq!(received, url);
            calls.set(calls.get() + 1);
            Ok(ReaderPage { text: text.into(), truncated: true, links: vec!["https://example.com/next".into()] })
        }).unwrap();
        assert_eq!(calls.get(), 1);
        let mut expected = format!("OCM-READER/2 OK 1 {} 1\n", text.len()).into_bytes();
        expected.extend_from_slice(text.as_bytes());
        let next = "https://example.com/next";
        expected.extend_from_slice(format!("{}\n{next}", next.len()).as_bytes());
        assert_eq!(out, expected);
        let debug = format!("{:?}", ReaderPage { text: text.into(), truncated: true, links: vec!["https://example.com/next".into()] });
        assert!(!debug.contains("example.com") && !debug.contains("script") && !debug.contains("Пример"));
    }

    #[test]
    fn exact_byte_limit_and_generic_errors() {
        let url = b"https://example.com/";
        let max = "x".repeat(MAX_TEXT);
        let result = mock(url, Ok(ReaderPage { text: max.clone(), truncated: false, links: Vec::new() }));
        let body = result.splitn(2, |&b| b == b'\n').nth(1).unwrap();
        assert_eq!(body, max.as_bytes());
        assert!(result.starts_with(format!("OCM-READER/2 OK 0 {MAX_TEXT} 0\n").as_bytes()));
        assert_eq!(mock(url, Ok(ReaderPage { text: "x".repeat(MAX_TEXT + 1), truncated: false, links: Vec::new() })),
            b"OCM-READER/2 ERR TOO_LARGE\n");
        assert_eq!(mock(url, Ok(ReaderPage { text: " \n".into(), truncated: false, links: Vec::new() })),
            b"OCM-READER/2 ERR EMPTY\n");
        for (error, code) in [
            (ReaderError::InvalidUrl, "INVALID_URL"), (ReaderError::NonPublicDestination, "DENIED"),
            (ReaderError::Busy, "BUSY"), (ReaderError::Network, "NETWORK"),
            (ReaderError::Timeout, "TIMEOUT"), (ReaderError::RedirectBlocked, "REDIRECT"),
            (ReaderError::HttpStatus(404), "HTTP_STATUS"), (ReaderError::UnsupportedContent, "CONTENT"),
            (ReaderError::UnsupportedEncoding, "ENCODING"), (ReaderError::TooLarge, "TOO_LARGE"),
            (ReaderError::InvalidUtf8, "UTF8"), (ReaderError::Empty, "EMPTY"),
        ] {
            assert_eq!(mock(url, Err(error)), format!("OCM-READER/2 ERR {code}\n").into_bytes());
        }
    }

    #[test]
    fn old_version_and_bad_candidate_frames_fail_closed_without_echo() {
        let mut out = Vec::new();
        serve_with(b"OCM-READER/1 GET 20\nhttps://example.com/".as_slice(), &mut out, |_| {
            panic!("legacy protocol must not fetch")
        }).unwrap();
        assert_eq!(out, b"OCM-READER/2 ERR INVALID_URL\n");
        for bad in [
            vec!["https://evil.com/path".to_owned()],
            vec!["https://example.com/?sensitive".to_owned()],
            vec!["/not-absolute".to_owned()],
            vec!["https://example.com/dup".to_owned(); 2],
            vec![format!("https://example.com/{}", "a".repeat(512))],
        ] {
            let bytes = mock(b"https://example.com/", Ok(ReaderPage {
                text: "untrusted body".into(), truncated: false, links: bad,
            }));
            assert_eq!(bytes, b"OCM-READER/2 ERR CONTENT\n");
        }
        let bytes = mock(b"https://example.com/", Ok(ReaderPage {
            text: "untrusted body".into(), truncated: false,
            links: (0..links::MAX_LINKS + 1).map(|i| format!("https://example.com/{i}")).collect(),
        }));
        assert_eq!(bytes, b"OCM-READER/2 ERR TOO_LARGE\n");
    }

    #[test]
    fn broken_input_and_output_do_not_retry_or_fetch() {
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("sensitive source failure"))
            }
        }
        impl Write for Broken {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::Error::other("sensitive sink failure"))
            }
            fn flush(&mut self) -> io::Result<()> { Ok(()) }
        }
        let mut output = Vec::new();
        serve_with(Broken, &mut output, |_| panic!("fetch on bad input")).unwrap();
        assert_eq!(output, b"OCM-READER/2 ERR INVALID_URL\n");
        let calls = Cell::new(0);
        assert!(serve_with(frame(b"https://example.com/").as_slice(), Broken, |_| {
            calls.set(calls.get() + 1);
            Err(ReaderError::Network)
        }).is_err());
        assert_eq!(calls.get(), 1);
    }
}
