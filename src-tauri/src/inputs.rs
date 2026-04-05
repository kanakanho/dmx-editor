use std::net::UdpSocket;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::thread;
use std::time::Duration;

use midir::{Ignore, MidiInput, MidiInputConnection};
use rosc::{OscBundle, OscMessage, OscPacket, OscType, decoder};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::dmx::DmxEngine;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MappingTarget {
    pub universe: Option<u16>,
    pub channel: Option<u16>,
    pub scene_id: Option<String>,
    pub scene_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MidiMapping {
    pub r#type: String,
    pub channel: u8,
    pub cc: Option<u8>,
    pub note: Option<u8>,
    pub action: String,
    pub target: MappingTarget,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OscMapping {
    pub address: String,
    pub action: String,
    pub target: MappingTarget,
}

#[derive(Debug, Clone, Serialize)]
pub struct MidiInputPayload {
    pub r#type: String,
    pub channel: u8,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OscInputPayload {
    pub address: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SceneChangedPayload {
    pub scene_id: Option<String>,
    pub name: String,
}

pub struct InputsState {
    pub midi_mappings: Vec<MidiMapping>,
    pub osc_mappings: Vec<OscMapping>,
    pub midi_connection: Option<MidiInputConnection<()>>,
    pub osc_thread: Option<thread::JoinHandle<()>>,
    pub osc_running: Option<Arc<AtomicBool>>,
    pub osc_port: u16,
}

impl Default for InputsState {
    fn default() -> Self {
        Self {
            midi_mappings: Vec::new(),
            osc_mappings: Vec::new(),
            midi_connection: None,
            osc_thread: None,
            osc_running: None,
            osc_port: 9000,
        }
    }
}

pub fn get_midi_devices() -> Result<Vec<String>, String> {
    let midi_in = MidiInput::new("dmx-editor-midi").map_err(|error| error.to_string())?;
    let ports = midi_in.ports();
    ports
        .iter()
        .map(|port| midi_in.port_name(port).map_err(|error| error.to_string()))
        .collect()
}

pub fn set_midi_mappings(state: &Arc<Mutex<InputsState>>, mappings: Vec<MidiMapping>) -> Result<(), String> {
    let mut guard = state.lock().map_err(|_| "failed to lock input state".to_string())?;
    guard.midi_mappings = mappings;
    Ok(())
}

pub fn set_osc_mappings(state: &Arc<Mutex<InputsState>>, mappings: Vec<OscMapping>) -> Result<(), String> {
    let mut guard = state.lock().map_err(|_| "failed to lock input state".to_string())?;
    guard.osc_mappings = mappings;
    Ok(())
}

pub fn start_midi_input(
    app: AppHandle,
    engine: Arc<Mutex<DmxEngine>>,
    state: Arc<Mutex<InputsState>>,
    device_name: Option<String>,
) -> Result<String, String> {
    let mut midi_in = MidiInput::new("dmx-editor-midi").map_err(|error| error.to_string())?;
    midi_in.ignore(Ignore::None);

    let ports = midi_in.ports();
    if ports.is_empty() {
        return Err("no midi input devices found".to_string());
    }

    let target_index = if let Some(name) = device_name.as_ref() {
        ports
            .iter()
            .position(|port| midi_in.port_name(port).map(|value| value == *name).unwrap_or(false))
            .ok_or_else(|| format!("midi device not found: {name}"))?
    } else {
        0
    };

    let selected_port = ports
        .get(target_index)
        .ok_or_else(|| "invalid midi port index".to_string())?
        .clone();
    let selected_name = midi_in
        .port_name(&selected_port)
        .map_err(|error| error.to_string())?;

    {
        let mut guard = state.lock().map_err(|_| "failed to lock input state".to_string())?;
        guard.midi_connection = None;
    }

    let app_for_cb = app.clone();
    let engine_for_cb = Arc::clone(&engine);
    let state_for_cb = Arc::clone(&state);

    let connection = midi_in
        .connect(
            &selected_port,
            "dmx-editor-midi-in",
            move |_, message, _| {
                if message.is_empty() {
                    return;
                }

                let status = message[0];
                let status_type = status & 0xF0;
                let channel = (status & 0x0F) + 1;
                let data1 = *message.get(1).unwrap_or(&0);
                let data2 = *message.get(2).unwrap_or(&0);
                let message_type = midi_message_type(status_type).to_string();

                let _ = app_for_cb.emit(
                    "midi-input",
                    MidiInputPayload {
                        r#type: message_type.clone(),
                        channel,
                        data: vec![data1, data2],
                    },
                );

                let mappings = match state_for_cb.lock() {
                    Ok(guard) => guard.midi_mappings.clone(),
                    Err(_) => return,
                };

                for mapping in mappings {
                    if mapping.channel != channel {
                        continue;
                    }

                    let matches = match mapping.r#type.as_str() {
                        "control_change" => status_type == 0xB0 && mapping.cc == Some(data1),
                        "note_on" => status_type == 0x90 && mapping.note == Some(data1) && data2 > 0,
                        "note_off" => status_type == 0x80 && mapping.note == Some(data1),
                        "program_change" => status_type == 0xC0,
                        _ => false,
                    };

                    if !matches {
                        continue;
                    }

                    match mapping.action.as_str() {
                        "set_dmx_channel" => {
                            if let (Some(universe), Some(channel_value)) = (mapping.target.universe, mapping.target.channel) {
                                if let Ok(mut guard) = engine_for_cb.lock() {
                                    let _ = guard.set_channel(universe, channel_value, data2);
                                }
                            }
                        }
                        "trigger_scene" => {
                            let name = mapping
                                .target
                                .scene_name
                                .clone()
                                .or(mapping.target.scene_id.clone())
                                .unwrap_or_else(|| "scene".to_string());
                            let _ = app_for_cb.emit(
                                "scene-changed",
                                SceneChangedPayload {
                                    scene_id: mapping.target.scene_id.clone(),
                                    name,
                                },
                            );
                        }
                        _ => {}
                    }
                }
            },
            (),
        )
        .map_err(|error| error.to_string())?;

    let mut guard = state.lock().map_err(|_| "failed to lock input state".to_string())?;
    guard.midi_connection = Some(connection);

    Ok(selected_name)
}

pub fn start_osc_listener(
    app: AppHandle,
    engine: Arc<Mutex<DmxEngine>>,
    state: Arc<Mutex<InputsState>>,
    port: u16,
) -> Result<(), String> {
    stop_osc_listener(Arc::clone(&state))?;

    let running = Arc::new(AtomicBool::new(true));
    let running_for_thread = Arc::clone(&running);
    let state_for_thread = Arc::clone(&state);
    let app_for_thread = app.clone();
    let engine_for_thread = Arc::clone(&engine);

    let handle = thread::spawn(move || {
        let socket = match UdpSocket::bind(("0.0.0.0", port)) {
            Ok(socket) => socket,
            Err(error) => {
                let _ = app_for_thread.emit("dmx_output_error", format!("failed to bind osc listener: {error}"));
                return;
            }
        };

        let _ = socket.set_read_timeout(Some(Duration::from_millis(200)));

        let mut buffer = [0u8; 2048];
        while running_for_thread.load(Ordering::SeqCst) {
            let read = socket.recv_from(&mut buffer);
            let (size, _) = match read {
                Ok(data) => data,
                Err(_) => continue,
            };

            if let Ok((_remain, packet)) = decoder::decode_udp(&buffer[..size]) {
                handle_osc_packet(&app_for_thread, &engine_for_thread, &state_for_thread, packet);
            }
        }
    });

    let mut guard = state.lock().map_err(|_| "failed to lock input state".to_string())?;
    guard.osc_running = Some(running);
    guard.osc_thread = Some(handle);
    guard.osc_port = port;
    Ok(())
}

pub fn stop_osc_listener(state: Arc<Mutex<InputsState>>) -> Result<(), String> {
    let (running, handle) = {
        let mut guard = state.lock().map_err(|_| "failed to lock input state".to_string())?;
        (guard.osc_running.take(), guard.osc_thread.take())
    };

    if let Some(flag) = running {
        flag.store(false, Ordering::SeqCst);
    }

    if let Some(join_handle) = handle {
        let _ = join_handle.join();
    }

    Ok(())
}

fn handle_osc_packet(
    app: &AppHandle,
    engine: &Arc<Mutex<DmxEngine>>,
    state: &Arc<Mutex<InputsState>>,
    packet: OscPacket,
) {
    match packet {
        OscPacket::Message(message) => handle_osc_message(app, engine, state, message),
        OscPacket::Bundle(OscBundle { content, .. }) => {
            for nested in content {
                handle_osc_packet(app, engine, state, nested);
            }
        }
    }
}

fn handle_osc_message(
    app: &AppHandle,
    engine: &Arc<Mutex<DmxEngine>>,
    state: &Arc<Mutex<InputsState>>,
    message: OscMessage,
) {
    let args = message.args.clone();
    let _ = app.emit(
        "osc-input",
        OscInputPayload {
            address: message.addr.clone(),
            args: args.iter().map(osc_arg_to_string).collect(),
        },
    );

    if let Some((universe, channel)) = parse_dmx_channel_address(&message.addr) {
        if let Some(value) = args.first().and_then(osc_arg_to_u8) {
            if let Ok(mut guard) = engine.lock() {
                let _ = guard.set_channel(universe, channel, value);
            }
        }
    }

    if let Some(scene_name) = parse_scene_address(&message.addr) {
        let _ = app.emit(
            "scene-changed",
            SceneChangedPayload {
                scene_id: None,
                name: scene_name.to_string(),
            },
        );
    }

    let mappings = match state.lock() {
        Ok(guard) => guard.osc_mappings.clone(),
        Err(_) => return,
    };

    for mapping in mappings {
        if mapping.address != message.addr {
            continue;
        }

        match mapping.action.as_str() {
            "set_dmx_channel" => {
                if let (Some(universe), Some(channel)) = (mapping.target.universe, mapping.target.channel) {
                    if let Some(value) = args.first().and_then(osc_arg_to_u8) {
                        if let Ok(mut guard) = engine.lock() {
                            let _ = guard.set_channel(universe, channel, value);
                        }
                    }
                }
            }
            "trigger_scene_by_name" => {
                let name = mapping
                    .target
                    .scene_name
                    .clone()
                    .or(mapping.target.scene_id.clone())
                    .unwrap_or_else(|| "scene".to_string());
                let _ = app.emit(
                    "scene-changed",
                    SceneChangedPayload {
                        scene_id: mapping.target.scene_id,
                        name,
                    },
                );
            }
            _ => {}
        }
    }
}

fn midi_message_type(status_type: u8) -> &'static str {
    match status_type {
        0x80 => "note_off",
        0x90 => "note_on",
        0xB0 => "control_change",
        0xC0 => "program_change",
        _ => "unknown",
    }
}

fn parse_dmx_channel_address(address: &str) -> Option<(u16, u16)> {
    let parts: Vec<&str> = address.trim_matches('/').split('/').collect();
    if parts.len() == 4 && parts[0] == "dmx" && parts[1] == "ch" {
        let universe = parts[2].parse::<u16>().ok()?;
        let channel = parts[3].parse::<u16>().ok()?;
        return Some((universe, channel));
    }
    None
}

fn parse_scene_address(address: &str) -> Option<&str> {
    let parts: Vec<&str> = address.trim_matches('/').split('/').collect();
    if parts.len() == 3 && parts[0] == "dmx" && parts[1] == "scene" {
        return Some(parts[2]);
    }
    None
}

fn osc_arg_to_u8(arg: &OscType) -> Option<u8> {
    match arg {
        OscType::Int(value) => u8::try_from((*value).clamp(0, 255)).ok(),
        OscType::Long(value) => u8::try_from((*value).clamp(0, 255)).ok(),
        OscType::Float(value) => Some((*value).clamp(0.0, 255.0) as u8),
        OscType::Double(value) => Some((*value).clamp(0.0, 255.0) as u8),
        OscType::Bool(value) => Some(if *value { 255 } else { 0 }),
        _ => None,
    }
}

fn osc_arg_to_string(arg: &OscType) -> String {
    match arg {
        OscType::Int(value) => value.to_string(),
        OscType::Long(value) => value.to_string(),
        OscType::Float(value) => value.to_string(),
        OscType::Double(value) => value.to_string(),
        OscType::String(value) => value.clone(),
        OscType::Bool(value) => value.to_string(),
        OscType::Nil => "nil".to_string(),
        OscType::Inf => "inf".to_string(),
        OscType::Blob(value) => format!("blob:{}bytes", value.len()),
        OscType::Time(value) => format!("time:{value:?}"),
        OscType::Char(value) => value.to_string(),
        OscType::Color(value) => format!("rgba({},{},{},{})", value.red, value.green, value.blue, value.alpha),
        OscType::Midi(value) => format!("midi:{value:?}"),
        OscType::Array(value) => format!("array:{}", value.content.len()),
    }
}