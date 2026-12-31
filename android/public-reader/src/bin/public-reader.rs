//! Standalone Android PIE helper: accepts only one bounded stdin address, not
//! command-line URLs or file paths. No logger/env configuration or diagnostics.
fn main() {
    if std::env::args_os().len() != 1 {
        std::process::exit(2);
    }
    if ocmobile_public_reader::serve_explicit(std::io::stdin().lock(), std::io::stdout().lock()).is_err() {
        // Never print transport or IPC errors (can contain sensitive values).
        std::process::exit(1);
    }
}
