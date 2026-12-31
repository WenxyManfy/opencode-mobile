// Android does not ship Desktop's CEF sidecar. A single fixed action opens
// our non-exported, offline HTML viewer. Ordinary Rune openUrl behavior is
// unchanged, and the marker never carries a URL, HTML, session or file path.
export const openPreview = "https://preview.opencodemobile.invalid/open"

export function wirePreviewOpen(source: string) {
  const anchor = "fun openUrl(url: String): String? {"
  if (
    source.split(anchor).length !== 2 ||
    source.includes(openPreview) ||
    source.includes("dev.ocmobile.app.preview.WebPreviewActivity::class.java")
  ) throw Error("Review RuneView.openUrl before adding offline preview (missing, ambiguous or already wired)")
  return source.replace(anchor, anchor + `
        if (url == "${openPreview}") {
            val activity = findActivity(context) ?: return "offline preview has no Activity"
            return try {
                activity.startActivity(Intent(activity, dev.ocmobile.app.preview.WebPreviewActivity::class.java))
                null
            } catch (_: RuntimeException) {
                runCatching {
                    val message = if (activity.resources.configuration.locales[0].language == "ru")
                        "Офлайн-предпросмотр недоступен." else "Offline HTML preview unavailable."
                    android.widget.Toast.makeText(activity, message, android.widget.Toast.LENGTH_LONG).show()
                }
                "offline preview is unavailable"
            }
        }`)
}

// Compose these edits with the existing narrow-session adapter, rather than
// regenerate that upstream file independently and lose its phone layout fixes.
export const previewMenuEdits: [string | RegExp, string][] = [
  [
    "fn wire_back(&self, el: El) -> El;",
    "$&\n    fn wire_preview(&self, el: El) -> El;",
  ],
  [
    "impl<H: NarrowHost + 'static> MoreOps for H {",
    `$&
    fn wire_preview(&self, el: El) -> El {
        el.on_press(|s: &mut H, tx: &mut Tx| {
            crate::more_drawer(s, MoreEvent::Close, tx);
            let _ = tx.open_url_redacted("${openPreview}");
        })
    }`,
  ],
  [
    "let mut list = col().w_full().gap(2.0).padding(2.0);",
    `$&
    // Always available on Android; it does not depend on a CEF or MCP plugin.
    let preview_label = if opencode_i18n::locale().id() == "ru" { "HTML-предпросмотр (офлайн)" } else { "HTML preview (offline)" };
    list = list.child(ops.wire_preview(row().key("narrow-more-html-preview")
        .role("button").label(preview_label).w_full().min_h(44.0)
        .py(4.0).pl(12.0).pr(8.0).gap(8.0).center_y().radius(4.0).hover(p.hover)
        .child(icon(&ic::GLOBE, 16.0).color(p.icon_muted))
        .child(text(preview_label).font(MENU).color(p.text).wrap().grow(1.0).shrink().min_w(0.0))));`,
  ],
  [
    /all\.iter\(\)\.any\(\|v\| v\.kind != Kind::Tab\) \|\| s\.has_more_views\(\)/g,
    '$& || cfg!(target_os = "android") /* Android offline HTML preview is always offered by More */',
  ],
]
