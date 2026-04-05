use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use crate::config;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FixtureLibraryItem {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
    pub channel_count: usize,
    pub channel_map: std::collections::BTreeMap<String, u16>,
}

pub fn import_fixture_json(app: &AppHandle, json_content: String) -> Result<FixtureLibraryItem, String> {
    let value = serde_json::from_str::<Value>(&json_content)
        .map_err(|error| format!("failed to parse fixture json: {error}"))?;

    let item = fixture_from_value(&value)?;
    validate_fixture_id(&item.id)?;

    let path = fixture_file_path(app, &item.id)?;
    let content = serde_json::to_string_pretty(&value)
        .map_err(|error| format!("failed to serialize fixture json: {error}"))?;
    fs::write(path, content).map_err(|error| format!("failed to write fixture file: {error}"))?;

    Ok(item)
}

pub fn list_fixtures(app: &AppHandle) -> Result<Vec<FixtureLibraryItem>, String> {
    let dir = fixtures_dir(app)?;
    let entries = fs::read_dir(dir).map_err(|error| format!("failed to read fixtures dir: {error}"))?;
    let mut fixtures = Vec::new();

    for entry_result in entries {
        let entry = match entry_result {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }

        let content = match fs::read_to_string(&path) {
            Ok(content) => content,
            Err(_) => continue,
        };
        let value = match serde_json::from_str::<Value>(&content) {
            Ok(value) => value,
            Err(_) => continue,
        };

        let item = match fixture_from_value(&value) {
            Ok(item) => item,
            Err(_) => continue,
        };
        fixtures.push(item);
    }

    fixtures.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
    Ok(fixtures)
}

pub fn get_fixture(app: &AppHandle, fixture_id: String) -> Result<String, String> {
    validate_fixture_id(&fixture_id)?;
    let path = fixture_file_path(app, &fixture_id)?;
    fs::read_to_string(path).map_err(|error| format!("failed to read fixture file: {error}"))
}

fn fixtures_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = config::app_base_dir(app)?.join("fixtures");
    ensure_dir(&dir)?;
    Ok(dir)
}

fn fixture_file_path(app: &AppHandle, fixture_id: &str) -> Result<PathBuf, String> {
    validate_fixture_id(fixture_id)?;
    Ok(fixtures_dir(app)?.join(format!("{fixture_id}.json")))
}

fn validate_fixture_id(fixture_id: &str) -> Result<(), String> {
    let trimmed = fixture_id.trim();
    if trimmed.is_empty() {
        return Err("fixture id must not be empty".to_string());
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err("fixture id must not contain path separators".to_string());
    }
    if trimmed == "." || trimmed == ".." {
        return Err("invalid fixture id".to_string());
    }
    Ok(())
}

fn fixture_from_value(value: &Value) -> Result<FixtureLibraryItem, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "fixture json must be an object".to_string())?;

    let id = object
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "fixture must include string field 'id'".to_string())?
        .to_string();
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "fixture must include string field 'name'".to_string())?
        .to_string();
    let type_name = object
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("generic")
        .to_string();

    let channel_map = extract_channel_map(object.get("channel_map"));
    let channel_count = channel_map.len();

    Ok(FixtureLibraryItem {
        id,
        name,
        type_name,
        channel_count,
        channel_map,
    })
}

fn extract_channel_map(value: Option<&Value>) -> std::collections::BTreeMap<String, u16> {
    let mut result = std::collections::BTreeMap::new();

    let Some(map_value) = value else {
        return result;
    };
    let Some(map_object) = map_value.as_object() else {
        return result;
    };

    for (key, value) in map_object {
        if let Some(channel) = value.as_u64() {
            if (1..=512).contains(&channel) {
                result.insert(key.clone(), channel as u16);
            }
        }
    }

    result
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
