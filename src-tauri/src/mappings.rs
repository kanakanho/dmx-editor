use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::config;
use crate::inputs::{MidiMapping, OscMapping};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InputMappingsFile {
    pub midi_mappings: Vec<MidiMapping>,
    pub osc_mappings: Vec<OscMapping>,
}

impl Default for InputMappingsFile {
    fn default() -> Self {
        Self {
            midi_mappings: Vec::new(),
            osc_mappings: Vec::new(),
        }
    }
}

pub fn load_mappings(app: &AppHandle) -> Result<InputMappingsFile, String> {
    let path = mappings_file_path(app)?;
    if !path.exists() {
        let payload = InputMappingsFile::default();
        save_mappings(app, &payload)?;
        return Ok(payload);
    }

    let content = fs::read_to_string(path).map_err(|error| format!("failed to read mappings file: {error}"))?;
    serde_json::from_str::<InputMappingsFile>(&content)
        .map_err(|error| format!("failed to parse mappings file: {error}"))
}

pub fn save_mappings(app: &AppHandle, payload: &InputMappingsFile) -> Result<(), String> {
    let path = mappings_file_path(app)?;
    ensure_parent_dir(&path)?;
    let content = serde_json::to_string_pretty(payload)
        .map_err(|error| format!("failed to serialize mappings file: {error}"))?;
    fs::write(path, content).map_err(|error| format!("failed to write mappings file: {error}"))
}

fn mappings_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config::app_base_dir(app)?.join("mappings").join("midi_osc_map.json"))
}

fn ensure_parent_dir(path: &Path) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("path has no parent: {}", path.display()))?;

    if parent.exists() {
        if parent.is_dir() {
            return Ok(());
        }
        return Err(format!("path exists but is not directory: {}", parent.display()));
    }

    fs::create_dir_all(parent).map_err(|error| format!("failed to create directory: {error}"))
}
