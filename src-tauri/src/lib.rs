mod config;
mod dmx;
mod fixtures;
mod inputs;
mod mappings;
mod patterns;

use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use std::io::Write;

use dmx::{
    ArtNetConfig, ChannelPatch, DmxEngine, OutputPacketKind, OutputStatusPayload, StatePatchPayload, UniverseFramePayload, UsbDmxConfig,
};
use config::AppConfig;
use fixtures::FixtureLibraryItem;
use inputs::{InputsState, MidiMapping, OscMapping};
use mappings::InputMappingsFile;
use patterns::{Pattern, PatternSummary};
use tauri::{AppHandle, Emitter, State};

#[derive(Clone)]
struct AppState {
    engine: Arc<Mutex<DmxEngine>>,
    inputs: Arc<Mutex<InputsState>>,
    config: Arc<Mutex<AppConfig>>,
}

#[tauri::command]
fn dmx_set_channel(state: State<'_, AppState>, universe: u16, channel: u16, value: u8) -> Result<(), String> {
    let mut engine = state.engine.lock().map_err(|_| "failed to lock dmx engine")?;
    engine.set_channel(universe, channel, value)
}

#[tauri::command]
fn dmx_set_universe_frame(state: State<'_, AppState>, universe: u16, values: Vec<u8>) -> Result<(), String> {
    let mut engine = state.engine.lock().map_err(|_| "failed to lock dmx engine")?;
    engine.set_universe_frame(universe, values)
}

#[tauri::command]
fn dmx_get_universe_frame(state: State<'_, AppState>, universe: u16) -> Result<UniverseFramePayload, String> {
    let engine = state.engine.lock().map_err(|_| "failed to lock dmx engine")?;
    engine.get_universe_frame(universe)
}

#[tauri::command]
fn dmx_configure_artnet(
    state: State<'_, AppState>,
    host: String,
    port: Option<u16>,
) -> Result<ArtNetConfig, String> {
    let mut engine = state.engine.lock().map_err(|_| "failed to lock dmx engine")?;
    engine.configure_artnet(host, port)
}

#[tauri::command]
fn dmx_set_output_enabled(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    let mut engine = state.engine.lock().map_err(|_| "failed to lock dmx engine")?;
    engine.set_output_enabled(enabled);
    Ok(())
}

#[tauri::command]
fn dmx_set_output_target(state: State<'_, AppState>, target: config::OutputTarget) -> Result<(), String> {
    let mut engine = state.engine.lock().map_err(|_| "failed to lock dmx engine")?;
    let dmx_target = match target {
        config::OutputTarget::ArtNet => dmx::OutputTarget::ArtNet,
        config::OutputTarget::UsbDmx => dmx::OutputTarget::UsbDmx,
    };
    engine.set_output_target(dmx_target);
    Ok(())
}

#[tauri::command]
fn dmx_configure_usb(
    state: State<'_, AppState>,
    port_name: String,
    baud_rate: Option<u32>,
    universe: Option<u16>,
) -> Result<UsbDmxConfig, String> {
    let mut engine = state.engine.lock().map_err(|_| "failed to lock dmx engine")?;
    engine.configure_usb_dmx(port_name, baud_rate, universe)
}

#[tauri::command]
fn list_serial_ports() -> Result<Vec<String>, String> {
    let ports = serialport::available_ports().map_err(|error| error.to_string())?;
    Ok(ports.into_iter().map(|item| item.port_name).collect())
}

#[tauri::command]
fn save_pattern(app: AppHandle, pattern: Pattern) -> Result<(), String> {
    patterns::save_pattern(&app, pattern)
}

#[tauri::command]
fn load_pattern(app: AppHandle, pattern_id: String) -> Result<Pattern, String> {
    patterns::load_pattern(&app, pattern_id)
}

#[tauri::command]
fn list_patterns(app: AppHandle) -> Result<Vec<PatternSummary>, String> {
    patterns::list_patterns(&app)
}

#[tauri::command]
fn get_midi_devices() -> Result<Vec<String>, String> {
    inputs::get_midi_devices()
}

#[tauri::command]
fn set_midi_mappings(state: State<'_, AppState>, mappings: Vec<MidiMapping>) -> Result<(), String> {
    inputs::set_midi_mappings(&state.inputs, mappings)
}

#[tauri::command]
fn set_osc_mappings(state: State<'_, AppState>, mappings: Vec<OscMapping>) -> Result<(), String> {
    inputs::set_osc_mappings(&state.inputs, mappings)
}

#[tauri::command]
fn start_midi_input(state: State<'_, AppState>, app: AppHandle, device_name: Option<String>) -> Result<String, String> {
    inputs::start_midi_input(app, Arc::clone(&state.engine), Arc::clone(&state.inputs), device_name)
}

#[tauri::command]
fn start_osc_listener(state: State<'_, AppState>, app: AppHandle, port: Option<u16>) -> Result<(), String> {
    inputs::start_osc_listener(
        app,
        Arc::clone(&state.engine),
        Arc::clone(&state.inputs),
        port.unwrap_or(9000),
    )
}

#[tauri::command]
fn stop_osc_listener(state: State<'_, AppState>) -> Result<(), String> {
    inputs::stop_osc_listener(Arc::clone(&state.inputs))
}

#[tauri::command]
fn load_input_mappings(state: State<'_, AppState>, app: AppHandle) -> Result<InputMappingsFile, String> {
    let loaded = mappings::load_mappings(&app)?;

    {
        let mut inputs = state.inputs.lock().map_err(|_| "failed to lock input state")?;
        inputs.midi_mappings = loaded.midi_mappings.clone();
        inputs.osc_mappings = loaded.osc_mappings.clone();
    }

    Ok(loaded)
}

#[tauri::command]
fn save_input_mappings(
    state: State<'_, AppState>,
    app: AppHandle,
    payload: InputMappingsFile,
) -> Result<(), String> {
    mappings::save_mappings(&app, &payload)?;

    {
        let mut inputs = state.inputs.lock().map_err(|_| "failed to lock input state")?;
        inputs.midi_mappings = payload.midi_mappings;
        inputs.osc_mappings = payload.osc_mappings;
    }

    Ok(())
}

#[tauri::command]
fn load_app_config(state: State<'_, AppState>) -> Result<AppConfig, String> {
    let guard = state.config.lock().map_err(|_| "failed to lock app config")?;
    Ok(guard.clone())
}

#[tauri::command]
fn save_app_config(state: State<'_, AppState>, app: AppHandle, config: AppConfig) -> Result<(), String> {
    config::save_config(&app, &config)?;

    {
        let mut engine = state.engine.lock().map_err(|_| "failed to lock dmx engine")?;
        engine.configure_artnet(config.artnet_host.clone(), Some(config.artnet_port))?;
        if !config.usb_port.trim().is_empty() {
            engine.configure_usb_dmx(
                config.usb_port.clone(),
                Some(config.usb_baud_rate),
                Some(config.usb_universe),
            )?;
        }
        let target = match config.output_target {
            config::OutputTarget::ArtNet => dmx::OutputTarget::ArtNet,
            config::OutputTarget::UsbDmx => dmx::OutputTarget::UsbDmx,
        };
        engine.set_output_target(target);
    }

    {
        let mut input_state = state.inputs.lock().map_err(|_| "failed to lock input state")?;
        input_state.osc_port = config.osc_port;
    }

    {
        let mut current = state.config.lock().map_err(|_| "failed to lock app config")?;
        *current = config;
    }

    Ok(())
}

#[tauri::command]
fn list_fixtures(app: AppHandle) -> Result<Vec<FixtureLibraryItem>, String> {
    fixtures::list_fixtures(&app)
}

#[tauri::command]
fn import_fixture_json(app: AppHandle, json_content: String) -> Result<FixtureLibraryItem, String> {
    fixtures::import_fixture_json(&app, json_content)
}

#[tauri::command]
fn get_fixture(app: AppHandle, fixture_id: String) -> Result<String, String> {
    fixtures::get_fixture(&app, fixture_id)
}

fn emit_state_patch(app: &AppHandle, patches: Vec<ChannelPatch>) {
    if patches.is_empty() {
        return;
    }

    let payload = StatePatchPayload { patches };
    if let Err(error) = app.emit("dmx_state_patch", payload) {
        eprintln!("failed to emit dmx_state_patch: {error}");
    }
}

fn emit_output_status(app: &AppHandle, status: OutputStatusPayload) {
    if let Err(error) = app.emit("dmx_output_status", status) {
        eprintln!("failed to emit dmx_output_status: {error}");
    }
}

fn emit_output_error(app: &AppHandle, message: impl Into<String>) {
    if let Err(error) = app.emit("dmx_output_error", message.into()) {
        eprintln!("failed to emit dmx_output_error: {error}");
    }
}

fn start_output_loop(app: AppHandle, engine_state: Arc<Mutex<DmxEngine>>) {
    tauri::async_runtime::spawn_blocking(move || {
        let socket = match std::net::UdpSocket::bind("0.0.0.0:0") {
            Ok(socket) => socket,
            Err(error) => {
                emit_output_error(&app, format!("failed to bind udp socket: {error}"));
                return;
            }
        };

        let mut usb_connection: Option<(String, u32, Box<dyn serialport::SerialPort>)> = None;

        loop {
            let tick = {
                let mut engine = match engine_state.lock() {
                    Ok(engine) => engine,
                    Err(_) => {
                        emit_output_error(&app, "failed to lock dmx engine");
                        return;
                    }
                };
                engine.prepare_tick()
            };

            emit_state_patch(&app, tick.patches);

            let mut sent_packets = 0usize;
            for output_packet in tick.packets {
                match output_packet.kind {
                    OutputPacketKind::ArtNet {
                        packet,
                        target_host,
                        target_port,
                    } => {
                        match socket.send_to(&packet, (target_host.as_str(), target_port)) {
                            Ok(_) => {
                                sent_packets += 1;
                            }
                            Err(error) => {
                                emit_output_error(
                                    &app,
                                    format!(
                                        "failed to send artnet packet universe={} target={}:{}: {error}",
                                        output_packet.universe, target_host, target_port
                                    ),
                                );
                            }
                        }
                    }
                    OutputPacketKind::UsbDmx {
                        frame,
                        port_name,
                        baud_rate,
                    } => {
                        let need_reconnect = match &usb_connection {
                            Some((connected_port, connected_baud, _)) => {
                                connected_port != &port_name || *connected_baud != baud_rate
                            }
                            None => true,
                        };

                        if need_reconnect {
                            usb_connection = None;
                            let builder = serialport::new(port_name.clone(), baud_rate)
                                .timeout(Duration::from_millis(5));
                            match builder.open() {
                                Ok(port) => {
                                    usb_connection = Some((port_name.clone(), baud_rate, port));
                                }
                                Err(error) => {
                                    emit_output_error(
                                        &app,
                                        format!(
                                            "failed to open usb dmx port universe={} port={} baud={}: {error}",
                                            output_packet.universe,
                                            port_name,
                                            baud_rate
                                        ),
                                    );
                                    continue;
                                }
                            }
                        }

                        if let Some((_, _, port)) = usb_connection.as_mut() {
                            match port.write_all(&frame) {
                                Ok(_) => {
                                    sent_packets += 1;
                                }
                                Err(error) => {
                                    emit_output_error(
                                        &app,
                                        format!(
                                            "failed to write usb dmx frame universe={} port={} baud={}: {error}",
                                            output_packet.universe,
                                            port_name,
                                            baud_rate
                                        ),
                                    );
                                    usb_connection = None;
                                }
                            }
                        }
                    }
                }
            }

            if let Some(mut status) = tick.status {
                status.sent_packets = sent_packets;
                emit_output_status(&app, status);
            }

            thread::sleep(Duration::from_millis(23));
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut engine = DmxEngine::new();
    let inputs_state = Arc::new(Mutex::new(InputsState::default()));
    let app_config = Arc::new(Mutex::new(AppConfig::default()));

    let engine_state = Arc::new(Mutex::new({
        engine.set_output_enabled(false);
        engine
    }));

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup({
            let engine_for_setup = Arc::clone(&engine_state);
            let inputs_for_setup = Arc::clone(&inputs_state);
            let config_for_setup = Arc::clone(&app_config);
            move |app| {
                config::ensure_data_directories(&app.handle())?;

                let loaded_config = config::load_config(&app.handle())?;

                {
                    let mut engine = engine_for_setup.lock().map_err(|_| "failed to lock dmx engine")?;
                    engine.configure_artnet(loaded_config.artnet_host.clone(), Some(loaded_config.artnet_port))?;
                    if !loaded_config.usb_port.trim().is_empty() {
                        engine.configure_usb_dmx(
                            loaded_config.usb_port.clone(),
                            Some(loaded_config.usb_baud_rate),
                            Some(loaded_config.usb_universe),
                        )?;
                    }

                    let target = match loaded_config.output_target {
                        config::OutputTarget::ArtNet => dmx::OutputTarget::ArtNet,
                        config::OutputTarget::UsbDmx => dmx::OutputTarget::UsbDmx,
                    };
                    engine.set_output_target(target);
                }

                {
                    let mut inputs = inputs_for_setup.lock().map_err(|_| "failed to lock input state")?;
                    inputs.osc_port = loaded_config.osc_port;
                }

                {
                    let mut config_guard = config_for_setup.lock().map_err(|_| "failed to lock app config")?;
                    *config_guard = loaded_config;
                }

                if let Ok(loaded_mappings) = mappings::load_mappings(&app.handle()) {
                    let mut inputs = inputs_for_setup.lock().map_err(|_| "failed to lock input state")?;
                    inputs.midi_mappings = loaded_mappings.midi_mappings;
                    inputs.osc_mappings = loaded_mappings.osc_mappings;
                }

                start_output_loop(app.handle().clone(), Arc::clone(&engine_for_setup));
                Ok(())
            }
        })
        .manage(AppState {
            engine: engine_state,
            inputs: inputs_state,
            config: app_config,
        })
        .invoke_handler(tauri::generate_handler![
            dmx_set_channel,
            dmx_set_universe_frame,
            dmx_get_universe_frame,
            dmx_configure_artnet,
            dmx_configure_usb,
            dmx_set_output_target,
            dmx_set_output_enabled,
            list_serial_ports,
            save_pattern,
            load_pattern,
            list_patterns,
            get_midi_devices,
            set_midi_mappings,
            set_osc_mappings,
            start_midi_input,
            start_osc_listener,
            stop_osc_listener,
            load_app_config,
            save_app_config,
            list_fixtures,
            import_fixture_json,
            get_fixture,
            load_input_mappings,
            save_input_mappings
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
