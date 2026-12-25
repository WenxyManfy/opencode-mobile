#[cfg(target_os = "android")]
impl Server {
    // Initialization runs Git and reloads the Location. Give it a separate
    // deadline, without lengthening ordinary writes or replaying the POST.
    pub async fn android_init_git(&self, encoded_directory: &str) -> Result<(), WireError> {
        let query = format!("location%5Bdirectory%5D={encoded_directory}");
        let path = format!("/api/vcs/init?{query}");
        let result = self
            .write_within("POST", &path, None, Duration::from_secs(90))
            .await;
        match result {
            Ok(_) => Ok(()),
            Err(error) if error.transient() || error.status() == Some(409) => {
                // A late reply or a repository created elsewhere can leave the
                // picker stale. Only a fresh answer for this directory counts.
                let head = self
                    .get_json_within_with(
                        &format!("/api/vcs?{query}"),
                        Duration::from_secs(30),
                        crate::project::VcsHeadInfo::parse_json_bytes,
                    )
                    .await;
                if head.is_ok_and(|info| info.provider.as_deref() == Some("git")) {
                    return Ok(());
                }
                Err(error)
            }
            Err(error) => Err(error),
        }
    }
}
