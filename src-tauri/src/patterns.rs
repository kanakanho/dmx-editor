use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pattern {
    pub id: String,
    pub name: String,
    pub bpm: u16,
    pub duration_bars: u16,
    pub fixtures: Vec<String>,
    pub channels: Vec<PatternChannel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatternChannel {
    pub fixture_id: String,
    pub channel: u16,
    pub label: String,
    pub keyframes: Vec<PatternKeyframe>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatternKeyframe {
    pub time: f32,
    pub value: u8,
    pub easing: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatternSummary {
    pub id: String,
    pub name: String,
}

pub fn save_pattern(app: &AppHandle, pattern: Pattern) -> Result<(), String> {
    validate_pattern(&pattern)?;
    let patterns_dir = resolve_patterns_dir(app)?;
    let path = pattern_file_path(&patterns_dir, &pattern.id)?;
    let content = serde_json::to_string_pretty(&pattern)
        .map_err(|error| format!("failed to serialize pattern: {error}"))?;
    fs::write(path, content).map_err(|error| format!("failed to write pattern file: {error}"))?;
    Ok(())
}

pub fn load_pattern(app: &AppHandle, pattern_id: String) -> Result<Pattern, String> {
    validate_pattern_id(&pattern_id)?;
    let patterns_dir = resolve_patterns_dir(app)?;
    let path = pattern_file_path(&patterns_dir, &pattern_id)?;
    let content = fs::read_to_string(path).map_err(|error| format!("failed to read pattern file: {error}"))?;
    let pattern = serde_json::from_str::<Pattern>(&content)
        .map_err(|error| format!("failed to parse pattern file: {error}"))?;
    validate_pattern(&pattern)?;
    Ok(pattern)
}

pub fn list_patterns(app: &AppHandle) -> Result<Vec<PatternSummary>, String> {
    let patterns_dir = resolve_patterns_dir(app)?;
    let mut summaries: Vec<PatternSummary> = Vec::new();
    let entries = fs::read_dir(&patterns_dir).map_err(|error| format!("failed to read patterns dir: {error}"))?;

    for entry_result in entries {
        let entry = entry_result.map_err(|error| format!("failed to iterate patterns dir: {error}"))?;
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }

        let content = match fs::read_to_string(&path) {
            Ok(content) => content,
            Err(_) => continue,
        };
        let pattern = match serde_json::from_str::<Pattern>(&content) {
            Ok(pattern) => pattern,
            Err(_) => continue,
        };

        if validate_pattern(&pattern).is_err() {
            continue;
        }

        summaries.push(PatternSummary {
            id: pattern.id,
            name: pattern.name,
        });
    }

    summaries.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
    Ok(summaries)
}

fn resolve_patterns_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(document_dir) = app.path().document_dir().ok() {
        let preferred = document_dir.join("DMXController").join("patterns");
        if ensure_directory(&preferred).is_ok() {
            return Ok(preferred);
        }
    }

    let fallback = std::env::current_dir()
        .map_err(|error| format!("failed to resolve current dir: {error}"))?
        .join("patterns");
    ensure_directory(&fallback)?;
    Ok(fallback)
}

fn ensure_directory(path: &Path) -> Result<(), String> {
    if path.exists() {
        if path.is_dir() {
            return Ok(());
        }
        return Err(format!("path exists but is not directory: {}", path.display()));
    }
    fs::create_dir_all(path).map_err(|error| format!("failed to create directory: {error}"))
}

fn pattern_file_path(patterns_dir: &Path, pattern_id: &str) -> Result<PathBuf, String> {
    validate_pattern_id(pattern_id)?;
    Ok(patterns_dir.join(format!("{pattern_id}.json")))
}

fn validate_pattern(pattern: &Pattern) -> Result<(), String> {
    validate_pattern_id(&pattern.id)?;
    if pattern.name.trim().is_empty() {
        return Err("pattern name must not be empty".to_string());
    }

    for channel in &pattern.channels {
        if channel.label.trim().is_empty() {
            return Err("channel label must not be empty".to_string());
        }

        if !(1..=512).contains(&channel.channel) {
            return Err(format!("channel out of range: {}", channel.channel));
        }

        for keyframe in &channel.keyframes {
            if !(0.0..=1.0).contains(&keyframe.time) {
                return Err(format!("keyframe time out of range: {}", keyframe.time));
            }
        }
    }

    Ok(())
}

fn validate_pattern_id(pattern_id: &str) -> Result<(), String> {
    let trimmed = pattern_id.trim();
    if trimmed.is_empty() {
        return Err("pattern id must not be empty".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err("pattern id must not contain path separators".to_string());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("invalid pattern id".to_string());
    }
    Ok(())
}