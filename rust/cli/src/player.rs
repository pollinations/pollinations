use std::{
    path::Path,
    process::{Command, Stdio},
};

pub trait AudioPlayer {
    fn play(&self, path: &Path) -> Result<(), String>;
}

#[derive(Debug, Default)]
pub struct SystemAudioPlayer;

impl AudioPlayer for SystemAudioPlayer {
    fn play(&self, path: &Path) -> Result<(), String> {
        system_play(path)
    }
}

fn null_io(command: &mut Command) -> &mut Command {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
}

fn command_exists(command: &str) -> bool {
    let probe = if cfg!(target_os = "windows") {
        "where"
    } else {
        "which"
    };
    null_io(Command::new(probe).arg(command))
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(unix)]
fn play_candidates(path: &Path, candidates: &[(&str, &[&str])]) -> Result<(), String> {
    for &(command, args) in candidates {
        if !command_exists(command) {
            continue;
        }
        let status = null_io(Command::new(command).args(args).arg(path))
            .status()
            .map_err(|error| format!("Could not start {command}: {error}"))?;
        if status.success() {
            return Ok(());
        }
        return Err(format!("Audio player {command} exited with {status}"));
    }
    Err("No audio player found".to_string())
}

#[cfg(target_os = "windows")]
fn system_play(path: &Path) -> Result<(), String> {
    if !command_exists("powershell") {
        return Err("No audio player found".to_string());
    }
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|error| format!("Could not resolve audio path: {error}"))?
            .join(path)
    };
    let script = concat!(
        "Add-Type -AssemblyName PresentationCore;",
        "$p=New-Object System.Windows.Media.MediaPlayer;",
        "$p.Open([uri]$env:POLLI_AUDIO_PATH);",
        "$p.Play();",
        "$deadline=(Get-Date).AddSeconds(10);",
        "while(-not $p.NaturalDuration.HasTimeSpan){",
        "if((Get-Date) -ge $deadline){throw 'Audio playback could not start'};",
        "Start-Sleep -Milliseconds 50};",
        "Start-Sleep -Seconds $p.NaturalDuration.TimeSpan.TotalSeconds"
    );
    let status = null_io(
        Command::new("powershell")
            .args(["-NoProfile", "-Command", script])
            .env("POLLI_AUDIO_PATH", absolute),
    )
    .status()
    .map_err(|error| format!("Could not start audio player: {error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Audio player exited with {status}"))
    }
}

#[cfg(target_os = "macos")]
fn system_play(path: &Path) -> Result<(), String> {
    play_candidates(path, &[("afplay", &[])])
}

#[cfg(all(unix, not(target_os = "macos")))]
fn system_play(path: &Path) -> Result<(), String> {
    play_candidates(
        path,
        &[
            ("ffplay", &["-nodisp", "-autoexit", "-loglevel", "quiet"]),
            ("mpv", &["--no-video", "--really-quiet"]),
            ("mpg123", &["-q"]),
        ],
    )
}

#[cfg(not(any(unix, windows)))]
fn system_play(_path: &Path) -> Result<(), String> {
    Err("Audio playback is not supported on this platform".to_string())
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct RecordingPlayer {
    paths: std::sync::Mutex<Vec<std::path::PathBuf>>,
    fail: bool,
}

#[cfg(test)]
impl RecordingPlayer {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn failing() -> Self {
        Self {
            paths: std::sync::Mutex::new(Vec::new()),
            fail: true,
        }
    }

    pub(crate) fn paths(&self) -> Vec<std::path::PathBuf> {
        self.paths.lock().unwrap().clone()
    }
}

#[cfg(test)]
impl AudioPlayer for RecordingPlayer {
    fn play(&self, path: &Path) -> Result<(), String> {
        self.paths.lock().unwrap().push(path.to_path_buf());
        if self.fail {
            Err("mock player failure".to_string())
        } else {
            Ok(())
        }
    }
}
