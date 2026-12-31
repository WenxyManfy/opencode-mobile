package dev.ocmobile.app.preview

// Standalone JVM fixture for the actual pure policy and history used by WebPreviewActivity.
// Compile WebPreviewActivity.kt and this file together against the pinned android.jar,
// then run this main on the host. It exercises only synthetic text, never WebView/network.
fun main() {
    val first = OfflineHtml.example()
    val second = checkNotNull(OfflineHtml.next(first, OfflineHtml.SECOND_URL, true, true, "GET", false))
    check(second.example == 2)
    check(OfflineHtml.next(first, OfflineHtml.SECOND_URL, true, true, "GET", true) == null)
    check(OfflineHtml.next(second, OfflineHtml.FIRST_URL, true, true, "GET", false) == first)
    for (url in listOf(
        "https://example.com/", "http://127.0.0.1:8080/", "https://192.168.0.1/",
        "file:///android_asset/server.mjs", "content://test.invalid/file",
        "intent://preview/#Intent;end", "javascript:alert(1)", "data:text/html,test",
        OfflineHtml.SECOND_URL + "?extra", OfflineHtml.SECOND_URL + "#extra",
        OfflineHtml.SECOND_URL + "/", "https://preview.opencodemobile.invalid@127.0.0.1/example/2",
        OfflineHtml.FIRST_URL
    )) check(OfflineHtml.next(first, url, true, true, "GET", false) == null)
    for ((frame, gesture, method) in listOf(
        Triple(false, true, "GET"), Triple(true, false, "GET"), Triple(true, true, "POST")
    )) check(OfflineHtml.next(first, OfflineHtml.SECOND_URL, frame, gesture, method, false) == null)

    val paste = checkNotNull(OfflineHtml.pasted(
        "<style>body{color:rebeccapurple}</style><script>alert('fixture')</script>" +
        "<a href=\"" + OfflineHtml.SECOND_URL + "\">not a built-in link</a>"
    ))
    check(paste.example == 0)
    check(OfflineHtml.next(paste, OfflineHtml.SECOND_URL, true, true, "GET", false) == null)
    val wrapped = OfflineHtml.document(paste)
    check(wrapped.startsWith("<!doctype html><html><head>"))
    check(wrapped.indexOf("Content-Security-Policy") in 1 until wrapped.indexOf(paste.html))
    for (directive in listOf("default-src 'none'", "script-src 'none'", "style-src 'unsafe-inline'",
        "img-src data:", "connect-src 'none'", "frame-src 'none'", "object-src 'none'",
        "form-action 'none'", "base-uri 'none'")) check(wrapped.contains(directive))
    check(wrapped.endsWith(paste.html + "</body></html>"))
    check(OfflineHtml.pasted("x".repeat(OfflineHtml.MAX_CHARS)) != null)
    check(OfflineHtml.pasted("x".repeat(OfflineHtml.MAX_CHARS + 1)) == null)

    val history = PreviewHistory(first)
    check(!history.canBack && !history.canForward)
    history.push(second)
    history.back()
    check(history.current == first && history.canForward)
    history.forward()
    check(history.current == second && !history.canForward)
    history.back()
    history.push(paste)
    check(!history.canForward && history.current == paste)
    history.push(paste)
    history.back()
    check(history.current == first) // Repeated render is not a duplicate history entry.
    repeat(20) { history.push(PreviewPage("fixture-$it")) }
    var steps = 0
    while (history.canBack) { history.back(); steps++ }
    check(steps == OfflineHtml.MAX_HISTORY - 1)
    check(history.current.html == "fixture-" + (20 - OfflineHtml.MAX_HISTORY))
    check(history.canForward)
    println("Offline preview JVM fixture PASS: exact gesture routes, blocked URL matrix, bounded paste/CSP and history")
}
