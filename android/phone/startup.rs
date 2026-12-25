// The launcher publishes a listening socket before the first Location has loaded.
// Keep one clock for the entire process, including all cloned Server handles.
impl Server {
    pub fn android_embedded(&self) -> bool {
        self.is_local()
            && std::env::var("OPENCODE_SERVER_URL").as_deref() == Ok(self.base.as_str())
    }

    pub fn android_startup_timeout(&self, normal: Duration) -> Duration {
        static FIRST: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
        let elapsed = FIRST.get_or_init(Instant::now).elapsed();
        let remaining = Duration::from_secs(120).saturating_sub(elapsed);
        if remaining <= normal || !self.android_embedded() {
            return normal;
        }
        normal.max(remaining.min(Duration::from_secs(90)))
    }

    fn android_read_timeout(&self, path: &str, normal: Duration) -> Duration {
        // Preserve short probes and custom deadlines. Only the startup reads and
        // terminal list compete with the first plugin inventory and Git discovery.
        if normal < Duration::from_secs(15) {
            return normal;
        }
        let route = path.split_once('?').map_or(path, |(name, _)| name);
        if matches!(
            route,
            "/api/project" | "/api/session/active" | "/api/plugin" | "/api/provider"
                | "/api/model" | "/api/agent" | "/api/config" | "/api/config/shell" | "/api/vcs/diff"
        ) || path == crate::client::SESSION_INDEX_PATH
            || is_message_route(path)
            || (route.starts_with("/api/experimental/session/") && route.ends_with("/terminal"))
        {
            return self.android_startup_timeout(normal);
        }
        normal
    }
}
