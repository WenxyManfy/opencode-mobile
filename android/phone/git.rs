// The Review plugin uses the same explicit action in its two empty states.
// A view or a read of an ordinary folder must never initialize a repository.
use super::{ChangeMode, ReviewHost, ReviewJob};
use opencode_i18n::t;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::{Elevate as _, Pal};
use opencode_ui::style::{UI, UI_MED};
use rune::{El, Tx, col, el, row, text};

#[derive(Default, Hash)]
pub enum State {
    #[default]
    Ready,
    Creating { base: String, dir: String },
    Error { base: String, dir: String, message: String },
}

fn applicable(host: &dyn ReviewHost, sid: &str, base: &str, dir: &str) -> bool {
    !dir.is_empty()
        && host.route_matches_server()
        && host.live_server().is_some_and(|server| server.base == base)
        && host.session_directory(sid) == Some(dir)
        && host.review().session_for(sid, Some(base))
            .is_some_and(|sr| sr.load.no_git() && sr.mode == ChangeMode::Git)
}

pub fn action<H: ReviewHost + 'static>(host: &H, p: &Pal, sid: &str) -> El {
    let Some(server) = host.live_server() else { return el() };
    let Some(directory) = host.session_directory(sid) else { return el() };
    if !applicable(host, sid, &server.base, directory) { return el() }
    let mut view = col().key("android-git").gap(8.0).max_w(360.0).min_w(0.0);
    match &host.review().git_init {
        State::Creating { base, dir } if base == &server.base => {
            if dir != directory { return el() }
            return view.child(text(t!("ui.sessionReviewV2.empty.noGit.actionLoading")).font(UI).color(p.muted).wrap());
        }
        State::Error { base, dir, message } if base == &server.base && dir == directory => {
            view = view.child(text(message.clone()).font(UI).color(p.danger).wrap());
        }
        _ => {}
    }
    let label = t!("ui.sessionReviewV2.empty.noGit.action");
    let base = server.base.clone();
    let dir = directory.to_owned();
    let session_id = sid.to_owned();
    view.child(row().key("android-git-init").role("button").label(label)
        .min_h(44.0).px(14.0).center().radius(6.0)
        .fill(p.q.neutral).elevate(opencode_ui::toast::neutral_lift(p))
        .focus_default(p).hover(p.hover).press(p.pressed)
        .child(text(label).font(UI_MED).color(p.text).wrap())
        .on_press(move |s: &mut H, tx: &mut Tx| {
            if !applicable(s, &session_id, &base, &dir) { return }
            if matches!(&s.review().git_init, State::Creating { base: b, .. } if b == &base) { return }
            s.review_mut().git_init = State::Creating { base: base.clone(), dir: dir.clone() };
            s.spawn_job(ReviewJob::CreateGit { session_id: session_id.clone(), base: base.clone(), dir: dir.clone() });
            tx.instant();
        }))
}

pub(super) fn completed(host: &mut dyn ReviewHost, sid: &str, base: String, dir: String,
    result: Option<Result<(), super::WireError>>, tx: &mut Tx) {
    if !matches!(&host.review().git_init, State::Creating { base: b, dir: d } if b == &base && d == &dir) { return }
    host.review_mut().git_init = State::Ready;
    let Some(result) = result else { return };
    let Some(server) = host.live_server().filter(|s| s.base == base) else { return };
    match result {
        Ok(()) => {
            opencode_kit::project::with_project_scope(server.project_scope(), || {
                opencode_kit::project::record_directory_vcs(&dir, true);
            });
            super::note_branch_updated(host, &dir, None);
            if host.route_matches_server() && host.session_directory(sid) == Some(dir.as_str()) {
                super::refresh(host, sid);
            }
        }
        Err(error) => {
            let message = host.format_wire_error(t!("ui.sessionReviewV2.empty.noGit.action"), &error);
            host.review_mut().git_init = State::Error { base, dir, message };
        }
    }
    tx.instant();
}
