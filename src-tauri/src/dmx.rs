use serde::{Deserialize, Serialize};

pub const UNIVERSE_COUNT: usize = 256;
pub const CHANNELS_PER_UNIVERSE: usize = 512;
pub const ARTNET_PORT: u16 = 6454;
pub const USB_DMX_BAUD_RATE: u32 = 250_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OutputTarget {
    ArtNet,
    UsbDmx,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtNetConfig {
    pub host: String,
    pub port: u16,
}

impl Default for ArtNetConfig {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".to_string(),
            port: ARTNET_PORT,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsbDmxConfig {
    pub port_name: String,
    pub baud_rate: u32,
    pub universe: u16,
}

impl Default for UsbDmxConfig {
    fn default() -> Self {
        Self {
            port_name: String::new(),
            baud_rate: USB_DMX_BAUD_RATE,
            universe: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct UniverseFramePayload {
    pub universe: u16,
    pub values: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChannelPatch {
    pub universe: u16,
    pub channel: u16,
    pub value: u8,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatePatchPayload {
    pub patches: Vec<ChannelPatch>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutputStatusPayload {
    pub output_enabled: bool,
    pub target_kind: String,
    pub target_host: String,
    pub target_port: u16,
    pub tick: u64,
    pub sent_packets: usize,
}

pub enum OutputPacketKind {
    ArtNet {
        packet: Vec<u8>,
        target_host: String,
        target_port: u16,
    },
    UsbDmx {
        frame: Vec<u8>,
        port_name: String,
        baud_rate: u32,
    },
}

pub struct OutputPacket {
    pub universe: u16,
    pub kind: OutputPacketKind,
}

pub struct EngineTick {
    pub patches: Vec<ChannelPatch>,
    pub packets: Vec<OutputPacket>,
    pub status: Option<OutputStatusPayload>,
}

pub struct DmxEngine {
    frames: Vec<[u8; CHANNELS_PER_UNIVERSE]>,
    dirty_universes: Vec<bool>,
    pending_patches: Vec<ChannelPatch>,
    output_enabled: bool,
    output_target: OutputTarget,
    artnet: ArtNetConfig,
    usb_dmx: UsbDmxConfig,
    sequence: u8,
    tick: u64,
}

impl DmxEngine {
    pub fn new() -> Self {
        Self {
            frames: vec![[0u8; CHANNELS_PER_UNIVERSE]; UNIVERSE_COUNT],
            dirty_universes: vec![false; UNIVERSE_COUNT],
            pending_patches: Vec::new(),
            output_enabled: false,
            output_target: OutputTarget::ArtNet,
            artnet: ArtNetConfig::default(),
            usb_dmx: UsbDmxConfig::default(),
            sequence: 1,
            tick: 0,
        }
    }

    pub fn set_channel(&mut self, universe: u16, channel: u16, value: u8) -> Result<(), String> {
        let universe_index = validate_universe(universe)?;
        let channel_index = validate_channel(channel)?;

        let previous = self.frames[universe_index][channel_index];
        if previous == value {
            return Ok(());
        }

        self.frames[universe_index][channel_index] = value;
        self.dirty_universes[universe_index] = true;
        self.pending_patches.push(ChannelPatch {
            universe,
            channel,
            value,
        });

        Ok(())
    }

    pub fn set_universe_frame(&mut self, universe: u16, values: Vec<u8>) -> Result<(), String> {
        let universe_index = validate_universe(universe)?;
        if values.len() != CHANNELS_PER_UNIVERSE {
            return Err(format!(
                "values length must be {CHANNELS_PER_UNIVERSE}, got {}",
                values.len()
            ));
        }

        let mut changed = false;
        for (index, next_value) in values.into_iter().enumerate() {
            let previous = self.frames[universe_index][index];
            if previous == next_value {
                continue;
            }

            self.frames[universe_index][index] = next_value;
            self.pending_patches.push(ChannelPatch {
                universe,
                channel: index as u16 + 1,
                value: next_value,
            });
            changed = true;
        }

        if changed {
            self.dirty_universes[universe_index] = true;
        }

        Ok(())
    }

    pub fn get_universe_frame(&self, universe: u16) -> Result<UniverseFramePayload, String> {
        let universe_index = validate_universe(universe)?;
        let values = self.frames[universe_index].to_vec();
        Ok(UniverseFramePayload { universe, values })
    }

    pub fn configure_artnet(&mut self, host: String, port: Option<u16>) -> Result<ArtNetConfig, String> {
        let trimmed = host.trim();
        if trimmed.is_empty() {
            return Err("host must not be empty".to_string());
        }

        self.artnet = ArtNetConfig {
            host: trimmed.to_string(),
            port: port.unwrap_or(ARTNET_PORT),
        };

        Ok(self.artnet.clone())
    }

    pub fn configure_usb_dmx(
        &mut self,
        port_name: String,
        baud_rate: Option<u32>,
        universe: Option<u16>,
    ) -> Result<UsbDmxConfig, String> {
        let trimmed = port_name.trim();
        if trimmed.is_empty() {
            return Err("usb port name must not be empty".to_string());
        }

        let usb_universe = universe.unwrap_or(0);
        validate_universe(usb_universe)?;

        self.usb_dmx = UsbDmxConfig {
            port_name: trimmed.to_string(),
            baud_rate: baud_rate.unwrap_or(USB_DMX_BAUD_RATE),
            universe: usb_universe,
        };

        Ok(self.usb_dmx.clone())
    }

    pub fn set_output_target(&mut self, target: OutputTarget) {
        self.output_target = target;
    }




    pub fn set_output_enabled(&mut self, enabled: bool) {
        self.output_enabled = enabled;
    }

    pub fn prepare_tick(&mut self) -> EngineTick {
        self.tick += 1;

        let patches = std::mem::take(&mut self.pending_patches);

        let mut packets = Vec::new();
        if self.output_enabled {
            match self.output_target {
                OutputTarget::ArtNet => {
                    for (index, is_dirty) in self.dirty_universes.iter_mut().enumerate() {
                        if !*is_dirty {
                            continue;
                        }

                        *is_dirty = false;
                        let universe = index as u16;
                        let packet = build_artnet_dmx_packet(universe, self.sequence, &self.frames[index]);
                        self.sequence = self.sequence.wrapping_add(1);
                        packets.push(OutputPacket {
                            universe,
                            kind: OutputPacketKind::ArtNet {
                                packet,
                                target_host: self.artnet.host.clone(),
                                target_port: self.artnet.port,
                            },
                        });
                    }
                }
                OutputTarget::UsbDmx => {
                    let usb_config = self.usb_dmx.clone();
                    if !usb_config.port_name.trim().is_empty() {
                        let universe_index = usb_config.universe as usize;
                        let is_dirty = self.dirty_universes[universe_index];
                        if is_dirty {
                            self.dirty_universes[universe_index] = false;
                            packets.push(OutputPacket {
                                universe: usb_config.universe,
                                kind: OutputPacketKind::UsbDmx {
                                    frame: self.frames[universe_index].to_vec(),
                                    port_name: usb_config.port_name,
                                    baud_rate: usb_config.baud_rate,
                                },
                            });
                        }
                    }
                }
            }
        }

        let status = if self.tick % 44 == 0 {
            let (target_kind, target_host, target_port) = match self.output_target {
                OutputTarget::ArtNet => (
                    "art_net".to_string(),
                    self.artnet.host.clone(),
                    self.artnet.port,
                ),
                OutputTarget::UsbDmx => (
                    "usb_dmx".to_string(),
                    format!("usb:{}", self.usb_dmx.port_name),
                    self.usb_dmx.baud_rate.min(u16::MAX as u32) as u16,
                ),
            };

            Some(OutputStatusPayload {
                output_enabled: self.output_enabled,
                target_kind,
                target_host,
                target_port,
                tick: self.tick,
                sent_packets: 0,
            })
        } else {
            None
        };

        EngineTick {
            patches,
            packets,
            status,
        }
    }
}

fn validate_universe(universe: u16) -> Result<usize, String> {
    if universe as usize >= UNIVERSE_COUNT {
        return Err(format!(
            "universe out of range: {universe} (expected 0..={})",
            UNIVERSE_COUNT - 1
        ));
    }
    Ok(universe as usize)
}

fn validate_channel(channel: u16) -> Result<usize, String> {
    if !(1..=CHANNELS_PER_UNIVERSE as u16).contains(&channel) {
        return Err(format!(
            "channel out of range: {channel} (expected 1..={CHANNELS_PER_UNIVERSE})"
        ));
    }
    Ok(channel as usize - 1)
}

fn build_artnet_dmx_packet(universe: u16, sequence: u8, values: &[u8; CHANNELS_PER_UNIVERSE]) -> Vec<u8> {
    let mut packet = vec![0u8; 18 + CHANNELS_PER_UNIVERSE];
    packet[0..8].copy_from_slice(b"Art-Net\0");

    packet[8] = 0x00;
    packet[9] = 0x50;

    packet[10] = 0x00;
    packet[11] = 14;

    packet[12] = sequence;
    packet[13] = 0;

    let universe_bytes = universe.to_le_bytes();
    packet[14] = universe_bytes[0];
    packet[15] = universe_bytes[1];

    let length = CHANNELS_PER_UNIVERSE as u16;
    packet[16] = (length >> 8) as u8;
    packet[17] = (length & 0xFF) as u8;

    packet[18..].copy_from_slice(values);
    packet
}