type Adapt = (path: string, change: (src: string) => string) => void

// Keep the picked display name in the draft, but use a portable final path component
// on disk. Each upload already has its own message directory, so fallback names are unique.
const names = String.raw`
fn document_name(name: &str) -> String {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || matches!(stem.as_bytes(), [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']);
    if !reserved && !name.is_empty() && name.len() <= 240 && !name.ends_with(['.', ' '])
        && !name.chars().any(|ch| ch.is_control() || "<>:\"/\\|?*".contains(ch)) { return name.to_owned(); }
    match name.rsplit_once('.') {
        Some((_, ext)) if !ext.is_empty() && ext.len() <= 16
            && ext.bytes().all(|b| b.is_ascii_alphanumeric()) => format!("file.{ext}"),
        _ => "file".to_owned(),
    }
}`

export function mobileAttachments(adapt: Adapt) {
  // Drafts keep PathAttachment paths, not copies of the uploaded bytes. Only the embedded
  // service shares our private HOME; other servers must use their own reported temporary root.
  adapt(
    "crates/opencode-kit/src/client/upload.rs",
    (src) =>
      src.replace(
        `let target = format!("{}/uploads/{}/{name}", tmp.trim_end_matches('/'), message_id());`,
        `#[cfg(target_os = "android")]
            let tmp = if self.is_local() && std::env::var("OPENCODE_SERVER_URL").as_deref() == Ok(self.base.as_str()) {
                std::env::var("HOME").ok().filter(|p| std::path::Path::new(p).is_absolute())
                    .ok_or_else(|| UploadError::failed("Missing private upload directory"))?
            } else { tmp.to_owned() };
            #[cfg(target_os = "android")]
            let name = document_name(name);
            $&`,
      ) +
      '\n#[cfg(target_os = "android")]\n' +
      names,
  )

  adapt("features/composer-input/src/attachments/handles.rs", (src) => {
    const start = "let inline_ok = bytes.len() <= MAX_BYTES"
    if (src.split(start).length !== 2) throw Error("Review inline document reader")
    return src.replace(
      start,
      `#[cfg(target_os = "android")]
                            if bytes.is_empty() || bytes.len() > MAX_BYTES ||
                                handle.size().is_some_and(|n| n != 0 && n != bytes.len() as u64) {
                                let error = if bytes.len() > MAX_BYTES {
                                    opencode_i18n::t!("desktop.picker.error.sizeLimit", limit = MAX_BYTES >> 20).to_string()
                                } else { opencode_i18n::t!("rune.attach.failed").to_string() };
                                guard.settle_one(read_id, Copied::ReadFailed { read_id, name, error });
                                continue;
                            }
                            $&`,
    )
  })

  adapt("features/composer-input/src/attachments/transfer.rs", (src) => {
    function patch(before: string, after: string) {
      if (src.split(before).length !== 2) throw Error(`Review mobile attachment reader: ${before}`)
      src = src.replace(before, after)
    }

    // SAF can report zero for an unknown size. Keep streaming positive sizes, but verify
    // EOF before releasing the last chunk so a low estimate cannot silently truncate a file.
    patch(
      "has_known_mime: bool,\n    stop: &AtomicBool,",
      `has_known_mime: bool,
    #[cfg(target_os = "android")] stop: &Arc<AtomicBool>,
    #[cfg(not(target_os = "android"))] stop: &AtomicBool,`,
    )
    patch(
      "let known_size = handle.size();",
      `$&
    #[cfg(target_os = "android")]
    let known_size = known_size.filter(|&size| size != 0);
    #[cfg(target_os = "android")]
    let too_large = || UploadError::failed(opencode_i18n::t!("desktop.picker.error.sizeLimit", limit = MAX_BYTES >> 20));
    #[cfg(target_os = "android")]
    if known_size.is_some_and(|size| size > MAX_BYTES as u64) {
        return Err(too_large());
    }`,
    )
    patch(
      "let reader = handle.reader().map_err(|e| upload_io_error(name, e))?;",
      `$&
            #[cfg(target_os = "android")]
            let reader = Box::new(SizedDocument { reader, left: total as usize, stop: Arc::clone(stop) });`,
    )
    patch(
      "let bytes = handle.read().await.map_err(|e| upload_io_error(name, e))?;",
      `#[cfg(not(target_os = "android"))]
    $&
    #[cfg(target_os = "android")]
    let bytes = {
        use std::io::Read;
        let mut reader = handle.reader().map_err(|e| upload_io_error(name, e))?.take(MAX_BYTES as u64 + 1);
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 16 << 10];
        loop {
            if stop.load(Ordering::Relaxed) { return Err(UploadError::Aborted); }
            let read = reader.read(&mut chunk);
            if stop.load(Ordering::Relaxed) { return Err(UploadError::Aborted); }
            let n = match read {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(upload_io_error(name, e)),
            };
            if bytes.len() + n > MAX_BYTES { return Err(too_large()); }
            bytes.extend_from_slice(&chunk[..n]);
        }
        bytes
    };`,
    )
    return (
      src +
      `
#[cfg(target_os = "android")]
struct SizedDocument {
    reader: Box<dyn std::io::Read + Send>,
    left: usize,
    stop: Arc<AtomicBool>,
}

#[cfg(target_os = "android")]
impl std::io::Read for SizedDocument {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let len = self.left.min(buf.len());
        if len == 0 { return Ok(0); }
        let mut read = |out: &mut [u8]| loop {
            // Progress checks the stop flag even on EOF and reports UploadError::Aborted.
            if self.stop.load(Ordering::Relaxed) { return Ok(0); }
            match self.reader.read(out) {
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                result => return result,
            }
        };
        let n = read(&mut buf[..len])?;
        if self.stop.load(Ordering::Relaxed) { return Ok(0); }
        if n == 0 || (n == self.left && read(&mut [0])? != 0) {
            return Err(std::io::Error::other("Document size changed during upload"));
        }
        self.left -= n;
        Ok(n)
    }
}
`
    )
  })
}
