use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OutputTarget {
    ArtNet,
    UsbDmx,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub output_target: OutputTarget,
    pub artnet_host: String,
    pub artnet_port: u16,
    pub usb_port: String,
    pub usb_baud_rate: u32,
    pub usb_universe: u16,
    pub osc_port: u16,
    pub default_bpm: u16,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            output_target: OutputTarget::ArtNet,
            artnet_host: "127.0.0.1".to_string(),
            artnet_port: 6454,
            usb_port: String::new(),
            usb_baud_rate: 250_000,
            usb_universe: 0,
            osc_port: 9000,
            default_bpm: 120,
        }
    }
}

pub fn load_config(app: &AppHandle) -> Result<AppConfig, String> {
    let path = config_file_path(app)?;
    if !path.exists() {
        let config = AppConfig::default();
        save_config(app, &config)?;
        return Ok(config);
    }

    let content = fs::read_to_string(&path).map_err(|error| format!("failed to read config.toml: {error}"))?;
    toml::from_str::<AppConfig>(&content).map_err(|error| format!("failed to parse config.toml: {error}"))
}

pub fn save_config(app: &AppHandle, config: &AppConfig) -> Result<(), String> {
    let path = config_file_path(app)?;
    ensure_parent_dir(&path)?;
    let content = toml::to_string_pretty(config).map_err(|error| format!("failed to serialize config: {error}"))?;
    fs::write(path, content).map_err(|error| format!("failed to write config.toml: {error}"))
}

pub fn ensure_data_directories(app: &AppHandle) -> Result<(), String> {
    let base = app_base_dir(app)?;
    ensure_dir(&base)?;
    ensure_dir(&base.join("fixtures"))?;
    ensure_dir(&base.join("mappings"))?;
    ensure_dir(&base.join("patterns"))?;
    Ok(())
}

pub fn app_base_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(document_dir) = app.path().document_dir().ok() {
        let preferred = document_dir.join("DMXController");
        if ensure_dir(&preferred).is_ok() {
            return Ok(preferred);
        }
    }

    let fallback = std::env::current_dir()
        .map_err(|error| format!("failed to resolve current dir: {error}"))?
        .join("DMXController");
    ensure_dir(&fallback)?;
    Ok(fallback)
}

fn config_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_base_dir(app)?.join("config.toml"))
}

fn ensure_parent_dir(path: &Path) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("path has no parent: {}", path.display()))?;
    ensure_dir(parent)
}

fn ensure_dir(path: &Path) -> Result<(), String> {
    if path.exists() {
        if path.is_dir() {
            return Ok(());
        }
        return Err(format!("path exists but is not directory: {}", path.display()));
    }
    fs::create_dir_all(path).map_err(|error| format!("failed to create directory: {error}"))
}
