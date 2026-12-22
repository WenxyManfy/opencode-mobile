use rune::Waker;
use serde::Deserialize;
use serde_json::Value;
use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

#[derive(Default, Deserialize)]
pub struct Listing {
    pub path: String,
    pub items: Vec<Entry>,
    pub offset: usize,
    #[serde(rename = "pageSize")]
    pub page_size: usize,
    pub total: usize,
    pub skipped: usize,
}

#[derive(Deserialize)]
pub struct Entry {
    pub name: String,
    pub folder: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PtyEvent {
    Open,
    Data,
    Exit,
}

#[derive(Deserialize)]
pub struct Session {
    pub id: String,
    pub title: String,
}

#[derive(Deserialize)]
pub struct Message {
    pub role: String,
    pub text: String,
}

#[derive(Default, Deserialize)]
pub struct Snapshot {
    pub id: String,
    pub title: String,
    pub model: String,
    pub agent: String,
    pub version: String,
    pub bun: String,
    pub messages: Vec<Message>,
    pub sessions: Vec<Session>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Event {
    State(Snapshot),
    Files(Listing),
    File {
        path: String,
        text: String,
        revision: String,
        saved: bool,
    },
    Pty {
        event: PtyEvent,
        text: String,
    },
    Delta {
        text: String,
    },
    Permission {
        id: String,
        text: String,
    },
    Notice {
        text: String,
    },
    Tool {
        text: String,
    },
    Error {
        text: String,
    },
    #[serde(skip)]
    Offline(String),
}

pub struct Bridge {
    pub input: Sender<Value>,
    pub output: Receiver<Event>,
}

impl Bridge {
    pub fn start(wake: Waker) -> Self {
        let (input, commands) = mpsc::channel();
        let (events, output) = mpsc::channel();
        thread::spawn(move || {
            let result = launch().and_then(|child| serve(child, commands, &events, &wake));
            let reason = match result {
                Ok(()) => "Локальный процесс завершён".to_string(),
                Err(e) => format!("Ошибка запуска OpenCode: {}", e.kind()),
            };
            if events.send(Event::Offline(reason)).is_ok() {
                wake();
            }
        });
        Self { input, output }
    }
}

fn path(name: &str) -> io::Result<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, name.to_string()))
}

#[cfg(target_os = "android")]
fn command() -> io::Result<Command> {
    use std::os::unix::{fs::OpenOptionsExt, process::CommandExt};
    // PackageManager provides the executable. Only JS data is materialized in the private cache.
    let cache = path("OCM_CACHE")?;
    let script = cache.join("runtime.mjs");
    let tmp = cache.join(format!("runtime-{}.tmp", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o400)
        .open(&tmp)?;
    file.write_all(include_bytes!("../../.build/assets/runtime.mjs"))?;
    drop(file);
    std::fs::rename(tmp, &script)?;
    let mut cmd = Command::new(path("OCM_NATIVE")?.join("libbun.so"));
    cmd.arg0("bun")
        .args(["--no-env-file", "--no-install"])
        .arg(script)
        .env("SHELL", "/system/bin/sh")
        .env("TMPDIR", cache);
    Ok(cmd)
}

#[cfg(not(target_os = "android"))]
fn command() -> io::Result<Command> {
    let mut cmd = Command::new("bun");
    cmd.env_clear();
    for name in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "TEMP",
        "TMP",
        "OCM_HOME",
    ] {
        if let Some(value) = std::env::var_os(name) {
            cmd.env(name, value);
        }
    }
    cmd.env("LOCALAPPDATA", path("OCM_HOME")?)
        .env("APPDATA", path("OCM_HOME")?);
    cmd.args(["--no-env-file", "--no-install"])
        .arg(path("OCM_RUNTIME")?);
    Ok(cmd)
}

fn launch() -> io::Result<Child> {
    let home = path("OCM_HOME")?;
    command()?
        .current_dir(&home)
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("XDG_STATE_HOME", home.join("state"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
}

fn serve(
    mut child: Child,
    commands: Receiver<Value>,
    events: &Sender<Event>,
    wake: &Waker,
) -> io::Result<()> {
    let mut input = child.stdin.take().unwrap();
    let out = child.stdout.take().unwrap();
    thread::spawn(move || {
        for request in commands {
            let Ok(mut frame) = serde_json::to_vec(&request) else {
                break;
            };
            frame.push(b'\n');
            if input.write_all(&frame).is_err() || request["op"] == "quit" {
                break;
            }
        }
        // Closing stdin tells the SDK to interrupt the current turn and close SQLite.
    });
    let result = (|| {
        for line in BufReader::new(out).lines() {
            let line = line?;
            if !line.starts_with('{') {
                continue;
            }
            let event = serde_json::from_str(&line).map_err(io::Error::other)?;
            if events.send(event).is_err() {
                break;
            }
            wake();
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    child.wait()?;
    result
}
