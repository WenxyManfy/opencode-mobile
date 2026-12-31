use super::project_zip::{self, Error};
use crate::App;
use opencode_feature_projects::{ProjectsHost, remote_picker};
use rune::{FileDialogOptions, Tx};
use std::path::PathBuf;
use std::sync::Arc;

fn message(error: &Error) -> &'static str {
    let ru = opencode_i18n::locale().id() == "ru";
    match error {
        Error::Read if ru => {
            "Не удалось открыть ZIP. Выберите доступный файл в системном приложении «Файлы»."
        }
        Error::Read => {
            "Could not open the ZIP. Choose an accessible file in the system file picker."
        }
        Error::Size if ru => "Выберите ZIP размером до 32 МиБ.",
        Error::Size => "Choose a ZIP up to 32 MiB.",
        Error::Metadata if ru => "Выберите архив исходного кода без папок и файлов .git.",
        Error::Metadata => "Choose a source archive without .git files or directories.",
        Error::Format if ru => {
            "Не удалось распаковать проект. Проверьте архив, свободное место и размер файлов."
        }
        Error::Format => {
            "Could not extract the project. Check the ZIP, available storage and file sizes."
        }
        Error::Storage if ru => "Не удалось создать папку проекта.",
        Error::Storage => "Could not create a project folder.",
    }
}

pub(super) fn pick(s: &mut App, tx: &mut Tx) {
    let Some(o) = ProjectsHost::remote_picker_mut(s).open_mut() else {
        return;
    };
    let Some(token) = o.begin_zip() else { return };
    let options = FileDialogOptions {
        title: "ZIP".into(),
        ..Default::default()
    }
    .filter("ZIP", &["zip"]);
    tx.instant();
    tx.pick_file(options, move |s: &mut App, result, tx| {
        let file = match result {
            Ok(Some(file)) => file,
            Ok(None) => return finish(s, &token, Ok(None), tx),
            Err(_) => return finish(s, &token, Err(Error::Read), tx),
        };
        let deliver = s.deliverer();
        crate::plugin_host::tasks::run_foreground(move || {
            let imported = (|| {
                let projects =
                    PathBuf::from(std::env::var_os("HOME").ok_or(Error::Storage)?).join("projects");
                let mut reader = file.reader().map_err(|_| Error::Read)?;
                project_zip::import(&projects, file.name(), &mut reader).map(Some)
            })();
            deliver(Box::new(move |s: &mut App, tx: &mut Tx| {
                finish(s, &token, imported, tx)
            }));
        });
    });
}

fn finish(s: &mut App, token: &Arc<()>, result: Result<Option<PathBuf>, Error>, tx: &mut Tx) {
    let error = result.as_ref().err().map(message);
    let current = ProjectsHost::remote_picker_mut(s)
        .open_mut()
        .is_some_and(|o| o.end_zip(token, error));
    match result {
        Ok(Some(path)) if current => {
            remote_picker::navigate(s, path.to_string_lossy().into_owned(), tx)
        }
        Ok(Some(path)) => crate::status_toast::say(s, "ZIP", path.to_string_lossy().into_owned()),
        Ok(None) => {}
        Err(_) if current => {} // The picker owns this error until retry, navigation or dismissal.
        Err(error) => crate::status_toast::say(s, "ZIP", message(&error)),
    }
    tx.instant();
}
