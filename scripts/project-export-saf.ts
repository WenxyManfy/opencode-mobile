// Reserved local-only preview marker. This does not modify Rune's generic SAF
// picker or any ordinary openUrl behavior. Only a one-shot random token crosses
// the private Activity Intent; the archive and manifest stay in process/JNI.
export const projectZipMarker = "https://preview.opencodemobile.invalid/project-zip/"

export function wireProjectZipOpen(source: string) {
  const anchor = "fun openUrl(url: String): String? {"
  if (
    source.split(anchor).length !== 2 ||
    source.includes(projectZipMarker) ||
    source.includes("dev.ocmobile.app.preview.ProjectZipExportActivity::class.java")
  ) throw Error("Review RuneView.openUrl before adding the private ZIP preview")
  const injected = `${anchor}
        if (url == "${projectZipMarker.slice(0, -1)}" || url.startsWith("${projectZipMarker}")) {
            val token = url.removePrefix("${projectZipMarker}")
            if (!Regex("[0-9a-f]{32}").matches(token)) return "invalid project ZIP preview"
            val activity = findActivity(context) ?: return "project ZIP preview has no Activity"
            return try {
                activity.startActivity(Intent(activity, dev.ocmobile.app.preview.ProjectZipExportActivity::class.java)
                    .putExtra("dev.ocmobile.project_zip_token", token))
                null
            } catch (_: RuntimeException) {
                "project ZIP preview unavailable"
            }
        }`
  return source.replace(anchor, () => injected)
}
