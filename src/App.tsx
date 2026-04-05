import type { UnlistenFn } from '@tauri-apps/api/event'
import {
  Badge,
  Button,
  Card,
  Container,
  Flex,
  Grid,
  Heading,
  ScrollArea,
  Select,
  Slider,
  Strong,
  Tabs,
  Text,
  TextArea,
  TextField,
} from '@radix-ui/themes'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { atom, useAtom } from 'jotai'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

interface UniverseFramePayload {
  universe: number
  values: number[]
}

interface ChannelPatch {
  universe: number
  channel: number
  value: number
}

interface StatePatchPayload {
  patches: ChannelPatch[]
}

interface OutputStatusPayload {
  output_enabled: boolean
  target_kind: string
  target_host: string
  target_port: number
  tick: number
  sent_packets: number
}

type Easing = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | 'step'

interface PatternKeyframe {
  time: number
  value: number
  easing: Easing
}

interface PatternChannel {
  fixture_id: string
  channel: number
  label: string
  keyframes: PatternKeyframe[]
}

interface Pattern {
  id: string
  name: string
  bpm: number
  duration_bars: number
  fixtures: string[]
  channels: PatternChannel[]
}

interface PatternSummary {
  id: string
  name: string
}

interface AppConfig {
  output_target: 'art_net' | 'usb_dmx'
  artnet_host: string
  artnet_port: number
  usb_port: string
  usb_baud_rate: number
  usb_universe: number
  osc_port: number
  default_bpm: number
}

interface FixtureLibraryItem {
  id: string
  name: string
  type: string
  channel_count: number
  channel_map: Record<string, number>
}

interface MappingTarget {
  universe?: number
  channel?: number
  scene_id?: string
  scene_name?: string
}

interface MidiMapping {
  type: string
  channel: number
  cc?: number
  note?: number
  action: string
  target: MappingTarget
}

interface OscMapping {
  address: string
  action: string
  target: MappingTarget
}

interface MidiInputPayload {
  type: string
  channel: number
  data: number[]
}

interface OscInputPayload {
  address: string
  args: string[]
}

interface SceneChangedPayload {
  scene_id?: string
  name: string
}

interface InputMappingsFile {
  midi_mappings: MidiMapping[]
  osc_mappings: OscMapping[]
}

interface FixturePreview {
  position: {
    x: number
    y: number
    z: number
  }
  channelMap: {
    dimmer: number
    pan: number
    tilt: number
    red: number
    green: number
    blue: number
  }
}

const selectedUniverseAtom = atom(0)
const universeValuesAtom = atom<number[]>(
  Array.from<number>({ length: 512 } as ArrayLike<number>).fill(0),
)
const outputEnabledAtom = atom(false)
const artNetHostAtom = atom('127.0.0.1')
const artNetPortAtom = atom(6454)
const latestPatchesAtom = atom<ChannelPatch[]>([])
const statusTextAtom = atom('Idle')

const easingOptions: Easing[] = ['linear', 'ease-in', 'ease-out', 'ease-in-out', 'step']

function createDefaultPattern(): Pattern {
  return {
    id: crypto.randomUUID(),
    name: 'Scene A',
    bpm: 120,
    duration_bars: 4,
    fixtures: [],
    channels: [
      {
        fixture_id: 'fixture-id-1',
        channel: 1,
        label: 'dimmer',
        keyframes: [
          { time: 0, value: 0, easing: 'linear' },
          { time: 0.5, value: 255, easing: 'ease-in-out' },
          { time: 1, value: 0, easing: 'linear' },
        ],
      },
    ],
  }
}

function createDefaultMidiMapping(): MidiMapping {
  return {
    type: 'control_change',
    channel: 1,
    cc: 7,
    action: 'set_dmx_channel',
    target: {
      universe: 0,
      channel: 1,
    },
  }
}

function createDefaultOscMapping(): OscMapping {
  return {
    address: '/dmx/ch/0/1',
    action: 'set_dmx_channel',
    target: {
      universe: 0,
      channel: 1,
    },
  }
}

function clampNumber(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) {
    return min
  }
  return Math.max(min, Math.min(max, value))
}

function dmxChannelValue(values: number[], channel: number): number {
  if (channel < 1 || channel > values.length) {
    return 0
  }
  return values[channel - 1] / 255
}

function applyEasing(progress: number, easing: Easing): number {
  const clamped = clampNumber(progress, 0, 1)
  switch (easing) {
    case 'ease-in': {
      return clamped * clamped
    }
    case 'ease-out': {
      return 1 - (1 - clamped) * (1 - clamped)
    }
    case 'ease-in-out': {
      if (clamped < 0.5) {
        return 2 * clamped * clamped
      }
      return 1 - ((-2 * clamped + 2) ** 2) / 2
    }
    case 'step': {
      return clamped >= 1 ? 1 : 0
    }
    case 'linear':
    default: {
      return clamped
    }
  }
}

function samplePatternChannelValue(channel: PatternChannel, progress: number): number | null {
  if (channel.keyframes.length === 0) {
    return null
  }

  const sorted = [...channel.keyframes].sort((first, second) => first.time - second.time)
  const clampedProgress = clampNumber(progress, 0, 1)

  if (sorted.length === 1) {
    return clampNumber(Math.round(sorted[0].value), 0, 255)
  }

  if (clampedProgress <= sorted[0].time) {
    return clampNumber(Math.round(sorted[0].value), 0, 255)
  }

  const [lastKeyframe] = sorted.slice(-1)
  if (!lastKeyframe) {
    return null
  }
  if (clampedProgress >= lastKeyframe.time) {
    return clampNumber(Math.round(lastKeyframe.value), 0, 255)
  }

  for (let index = 0; index < sorted.length - 1; index += 1) {
    const current = sorted[index]
    const next = sorted[index + 1]
    if (clampedProgress >= current.time && clampedProgress <= next.time) {
      const span = Math.max(0.0001, next.time - current.time)
      const localProgress = (clampedProgress - current.time) / span
      const eased = applyEasing(localProgress, next.easing)
      const mixed = current.value + (next.value - current.value) * eased
      return clampNumber(Math.round(mixed), 0, 255)
    }
  }

  return clampNumber(Math.round(lastKeyframe.value), 0, 255)
}

export default function App() {
  const [activeTab, setActiveTab] = useState<'communications' | 'universe' | 'pattern' | 'fixture'>('communications')
  const [selectedUniverse, setSelectedUniverse] = useAtom(selectedUniverseAtom)
  const [universeValues, setUniverseValues] = useAtom(universeValuesAtom)
  const [outputEnabled, setOutputEnabled] = useAtom(outputEnabledAtom)
  const [artNetHost, setArtNetHost] = useAtom(artNetHostAtom)
  const [artNetPort, setArtNetPort] = useAtom(artNetPortAtom)
  const [latestPatches, setLatestPatches] = useAtom(latestPatchesAtom)
  const [statusText, setStatusText] = useAtom(statusTextAtom)

  const [pattern, setPattern] = useState<Pattern>(createDefaultPattern())
  const [patternSummaries, setPatternSummaries] = useState<PatternSummary[]>([])
  const [selectedPatternId, setSelectedPatternId] = useState('')

  const [channelInput, setChannelInput] = useState(1)
  const [valueInput, setValueInput] = useState(0)

  const [fixture, setFixture] = useState<FixturePreview>({
    position: { x: 0, y: 5, z: 0 },
    channelMap: {
      dimmer: 1,
      pan: 2,
      tilt: 3,
      red: 4,
      green: 5,
      blue: 6,
    },
  })

  const [midiDevices, setMidiDevices] = useState<string[]>([])
  const [selectedMidiDevice, setSelectedMidiDevice] = useState('')
  const [midiMappings, setMidiMappings] = useState<MidiMapping[]>([createDefaultMidiMapping()])
  const [oscMappings, setOscMappings] = useState<OscMapping[]>([createDefaultOscMapping()])
  const [midiMappingsText, setMidiMappingsText] = useState('')
  const [oscMappingsText, setOscMappingsText] = useState('')
  const [serialPorts, setSerialPorts] = useState<string[]>([])
  const [oscPort, setOscPort] = useState(9000)
  const [latestMidiInput, setLatestMidiInput] = useState<MidiInputPayload | null>(null)
  const [latestOscInput, setLatestOscInput] = useState<OscInputPayload | null>(null)
  const [activeScene, setActiveScene] = useState<SceneChangedPayload | null>(null)
  const [appConfig, setAppConfig] = useState<AppConfig>({
    output_target: 'art_net',
    artnet_host: '127.0.0.1',
    artnet_port: 6454,
    usb_port: '',
    usb_baud_rate: 250000,
    usb_universe: 0,
    osc_port: 9000,
    default_bpm: 120,
  })
  const [fixtures, setFixtures] = useState<FixtureLibraryItem[]>([])
  const [fixtureImportText, setFixtureImportText] = useState('')
  const [isPatternPlaying, setIsPatternPlaying] = useState(false)
  const [patternPlaybackProgress, setPatternPlaybackProgress] = useState(0)
  const effectivePatternBpm = useMemo(
    () => (pattern.bpm > 0 ? pattern.bpm : appConfig.default_bpm),
    [pattern.bpm, appConfig.default_bpm],
  )

  const [previewHostElement, setPreviewHostElement] = useState<HTMLDivElement | null>(null)
  const universeValuesRef = useRef<number[]>(universeValues)
  const fixtureRef = useRef<FixturePreview>(fixture)
  const patternRef = useRef<Pattern>(pattern)
  const patternBpmRef = useRef(120)
  const patternPlaybackFrameRef = useRef<number | null>(null)
  const patternPlaybackStartRef = useRef<number | null>(null)
  const patternPlaybackLastUpdateRef = useRef(0)

  const previewHostRefCallback = useCallback((node: HTMLDivElement | null) => {
    setPreviewHostElement(node)
  }, [])

  useEffect(() => {
    universeValuesRef.current = universeValues
  }, [universeValues])

  useEffect(() => {
    fixtureRef.current = fixture
  }, [fixture])

  useEffect(() => {
    patternRef.current = pattern
  }, [pattern])

  useEffect(() => {
    patternBpmRef.current = effectivePatternBpm
  }, [effectivePatternBpm])

  const midiMappingJson = useMemo(
    () => JSON.stringify(midiMappings, null, 2),
    [midiMappings],
  )
  const oscMappingJson = useMemo(
    () => JSON.stringify(oscMappings, null, 2),
    [oscMappings],
  )

  useEffect(() => {
    setMidiMappingsText(midiMappingJson)
  }, [midiMappingJson])

  useEffect(() => {
    setOscMappingsText(oscMappingJson)
  }, [oscMappingJson])
  async function loadUniverseFrame(universe: number) {
    try {
      const frame = await invoke<UniverseFramePayload>('dmx_get_universe_frame', { universe })
      setUniverseValues(frame.values)
    }
    catch (error) {
      setStatusText(`Frame load failed: ${String(error)}`)
    }
  }

  async function applyArtNetConfig() {
    try {
      await invoke('dmx_configure_artnet', {
        host: artNetHost,
        port: artNetPort,
      })
      setStatusText(`Configured target ${artNetHost}:${artNetPort}`)
    }
    catch (error) {
      setStatusText(`Config failed: ${String(error)}`)
    }
  }

  async function toggleOutput() {
    const nextEnabled = !outputEnabled
    try {
      await invoke('dmx_set_output_enabled', { enabled: nextEnabled })
      setOutputEnabled(nextEnabled)
      setStatusText(nextEnabled ? 'Output enabled' : 'Output disabled')
    }
    catch (error) {
      setStatusText(`Output toggle failed: ${String(error)}`)
    }
  }

  async function updateChannel() {
    try {
      await invoke('dmx_set_channel', {
        universe: selectedUniverse,
        channel: channelInput,
        value: valueInput,
      })
      setStatusText(`Updated U${selectedUniverse} CH${channelInput}=${valueInput}`)
    }
    catch (error) {
      setStatusText(`Channel update failed: ${String(error)}`)
    }
  }

  async function updateChannelFromGrid(channel: number, value: number) {
    const clamped = clampNumber(value, 0, 255)
    try {
      await invoke('dmx_set_channel', {
        universe: selectedUniverse,
        channel,
        value: clamped,
      })
      setUniverseValues((previous) => {
        const next = [...previous]
        next[channel - 1] = clamped
        return next
      })
    }
    catch (error) {
      setStatusText(`Grid update failed: ${String(error)}`)
    }
  }

  async function fetchPatternList() {
    try {
      const summaries = await invoke<PatternSummary[]>('list_patterns')
      setPatternSummaries(summaries)
      if (summaries.length > 0 && !selectedPatternId) {
        setSelectedPatternId(summaries[0].id)
      }
    }
    catch (error) {
      setStatusText(`Pattern list failed: ${String(error)}`)
    }
  }

  async function handleSavePattern() {
    try {
      await invoke('save_pattern', {
        pattern,
      })
      setStatusText(`Saved pattern: ${pattern.name}`)
      await fetchPatternList()
      setSelectedPatternId(pattern.id)
    }
    catch (error) {
      setStatusText(`Pattern save failed: ${String(error)}`)
    }
  }

  async function handleLoadPattern() {
    if (!selectedPatternId) {
      setStatusText('Select a pattern to load')
      return
    }

    try {
      const loaded = await invoke<Pattern>('load_pattern', {
        patternId: selectedPatternId,
      })
      setPattern(loaded)
      setStatusText(`Loaded pattern: ${loaded.name}`)
    }
    catch (error) {
      setStatusText(`Pattern load failed: ${String(error)}`)
    }
  }

  function addPatternChannel() {
    setPattern((previous) => {
      const nextChannelNumber = previous.channels.length + 1
      return {
        ...previous,
        channels: [
          ...previous.channels,
          {
            fixture_id: `fixture-id-${nextChannelNumber}`,
            channel: clampNumber(nextChannelNumber, 1, 512),
            label: `channel-${nextChannelNumber}`,
            keyframes: [],
          },
        ],
      }
    })
  }

  function removePatternChannel(channelIndex: number) {
    setPattern(previous => ({
      ...previous,
      channels: previous.channels.filter((_, index) => index !== channelIndex),
    }))
  }

  function updatePatternChannel(channelIndex: number, nextChannel: PatternChannel) {
    setPattern(previous => ({
      ...previous,
      channels: previous.channels.map((item, index) => (index === channelIndex ? nextChannel : item)),
    }))
  }

  function addKeyframe(channelIndex: number) {
    const channel = pattern.channels[channelIndex]
    const next: PatternKeyframe = {
      time: 0,
      value: 0,
      easing: 'linear',
    }
    updatePatternChannel(channelIndex, {
      ...channel,
      keyframes: [...channel.keyframes, next],
    })
  }

  function removeKeyframe(channelIndex: number, keyframeIndex: number) {
    const channel = pattern.channels[channelIndex]
    updatePatternChannel(channelIndex, {
      ...channel,
      keyframes: channel.keyframes.filter((_, index) => index !== keyframeIndex),
    })
  }

  function updateKeyframe(
    channelIndex: number,
    keyframeIndex: number,
    updater: (current: PatternKeyframe) => PatternKeyframe,
  ) {
    const channel = pattern.channels[channelIndex]
    updatePatternChannel(channelIndex, {
      ...channel,
      keyframes: channel.keyframes.map((item, index) => {
        if (index !== keyframeIndex) {
          return item
        }
        return updater(item)
      }),
    })
  }

  async function loadMidiDevices() {
    try {
      const devices = await invoke<string[]>('get_midi_devices')
      setMidiDevices(devices)
      if (devices.length > 0 && !selectedMidiDevice) {
        setSelectedMidiDevice(devices[0])
      }
    }
    catch (error) {
      setStatusText(`MIDI device list failed: ${String(error)}`)
    }
  }

  async function loadSerialPorts() {
    try {
      const ports = await invoke<string[]>('list_serial_ports')
      setSerialPorts(ports)
      if (!appConfig.usb_port && ports.length > 0) {
        setAppConfig(prev => ({
          ...prev,
          usb_port: ports[0],
        }))
      }
    }
    catch (error) {
      setStatusText(`Serial port list failed: ${String(error)}`)
    }
  }

  async function applyMidiMappings() {
    try {
      const parsed = JSON.parse(midiMappingsText) as MidiMapping[]
      setMidiMappings(parsed)
      await invoke('set_midi_mappings', {
        mappings: parsed,
      })
      setStatusText('Applied MIDI mappings')
    }
    catch (error) {
      setStatusText(`Apply MIDI mappings failed: ${String(error)}`)
    }
  }

  async function applyOscMappings() {
    try {
      const parsed = JSON.parse(oscMappingsText) as OscMapping[]
      setOscMappings(parsed)
      await invoke('set_osc_mappings', {
        mappings: parsed,
      })
      setStatusText('Applied OSC mappings')
    }
    catch (error) {
      setStatusText(`Apply OSC mappings failed: ${String(error)}`)
    }
  }

  async function startMidiInput() {
    try {
      const selected = selectedMidiDevice || null
      const connectedName = await invoke<string>('start_midi_input', {
        deviceName: selected,
      })
      setStatusText(`MIDI connected: ${connectedName}`)
    }
    catch (error) {
      setStatusText(`Start MIDI input failed: ${String(error)}`)
    }
  }

  async function startOscListener() {
    try {
      await invoke('start_osc_listener', {
        port: clampNumber(oscPort, 1, 65535),
      })
      setStatusText(`OSC listener started: ${oscPort}`)
    }
    catch (error) {
      setStatusText(`Start OSC listener failed: ${String(error)}`)
    }
  }

  async function stopOscListener() {
    try {
      await invoke('stop_osc_listener')
      setStatusText('OSC listener stopped')
    }
    catch (error) {
      setStatusText(`Stop OSC listener failed: ${String(error)}`)
    }
  }

  async function loadAppConfig() {
    try {
      const loaded = await invoke<AppConfig>('load_app_config')
      setAppConfig(loaded)
      setArtNetHost(loaded.artnet_host)
      setArtNetPort(loaded.artnet_port)
      setOscPort(loaded.osc_port)
      setStatusText('Loaded app config')
    }
    catch (error) {
      setStatusText(`Load config failed: ${String(error)}`)
    }
  }

  async function saveAppConfig() {
    const payload: AppConfig = {
      output_target: appConfig.output_target,
      artnet_host: artNetHost,
      artnet_port: clampNumber(artNetPort, 1, 65535),
      usb_port: appConfig.usb_port,
      usb_baud_rate: Math.max(9_600, Number(appConfig.usb_baud_rate) || 250_000),
      usb_universe: clampNumber(Number(appConfig.usb_universe) || 0, 0, 255),
      osc_port: clampNumber(oscPort, 1, 65535),
      default_bpm: clampNumber(appConfig.default_bpm, 1, 999),
    }

    try {
      await invoke('save_app_config', {
        config: payload,
      })
      setAppConfig(payload)
      setStatusText('Saved app config')
    }
    catch (error) {
      setStatusText(`Save config failed: ${String(error)}`)
    }
  }

  async function loadFixtures() {
    try {
      const loaded = await invoke<FixtureLibraryItem[]>('list_fixtures')
      setFixtures(loaded)
    }
    catch (error) {
      setStatusText(`Fixture list failed: ${String(error)}`)
    }
  }

  async function importFixtureJson() {
    if (!fixtureImportText.trim()) {
      setStatusText('Fixture JSON is empty')
      return
    }

    try {
      const item = await invoke<FixtureLibraryItem>('import_fixture_json', {
        jsonContent: fixtureImportText,
      })
      setStatusText(`Imported fixture: ${item.name}`)
      setFixtureImportText('')
      await loadFixtures()
    }
    catch (error) {
      setStatusText(`Import fixture failed: ${String(error)}`)
    }
  }

  async function loadInputMappings() {
    try {
      const loaded = await invoke<InputMappingsFile>('load_input_mappings')
      setMidiMappings(loaded.midi_mappings)
      setOscMappings(loaded.osc_mappings)
      setStatusText('Loaded input mappings')
    }
    catch (error) {
      setStatusText(`Load mappings failed: ${String(error)}`)
    }
  }

  async function saveInputMappings() {
    try {
      const payload: InputMappingsFile = {
        midi_mappings: JSON.parse(midiMappingsText) as MidiMapping[],
        osc_mappings: JSON.parse(oscMappingsText) as OscMapping[],
      }
      await invoke('save_input_mappings', {
        payload,
      })
      setMidiMappings(payload.midi_mappings)
      setOscMappings(payload.osc_mappings)
      setStatusText('Saved input mappings')
    }
    catch (error) {
      setStatusText(`Save mappings failed: ${String(error)}`)
    }
  }

  function togglePatternPlayback() {
    setIsPatternPlaying((previous) => {
      const next = !previous
      if (!next) {
        setPatternPlaybackProgress(0)
      }
      setStatusText(next ? 'Pattern playback started' : 'Pattern playback stopped')
      return next
    })
  }

  useEffect(() => {
    void loadUniverseFrame(selectedUniverse)
  }, [selectedUniverse])

  useEffect(() => {
    if (!isPatternPlaying) {
      if (patternPlaybackFrameRef.current !== null) {
        cancelAnimationFrame(patternPlaybackFrameRef.current)
        patternPlaybackFrameRef.current = null
      }
      patternPlaybackStartRef.current = null
      patternPlaybackLastUpdateRef.current = 0
      return
    }

    const updatePlayback = (timestamp: number) => {
      if (patternPlaybackStartRef.current === null) {
        patternPlaybackStartRef.current = timestamp
      }

      const playingPattern = patternRef.current
      const bpm = Math.max(1, patternBpmRef.current)
      const durationBars = Math.max(1, playingPattern.duration_bars)
      const patternDurationSeconds = Math.max(0.25, (durationBars * 4 * 60) / bpm)

      const elapsedSeconds = (timestamp - patternPlaybackStartRef.current) / 1000
      const loopedSeconds = elapsedSeconds % patternDurationSeconds
      const progress = loopedSeconds / patternDurationSeconds
      setPatternPlaybackProgress(progress)

      if (timestamp - patternPlaybackLastUpdateRef.current >= 33) {
        const nextValues = [...universeValuesRef.current]
        const updates: Promise<unknown>[] = []

        for (const channelItem of playingPattern.channels) {
          const channel = clampNumber(channelItem.channel, 1, 512)
          const sampledValue = samplePatternChannelValue(channelItem, progress)
          if (sampledValue === null) {
            continue
          }

          nextValues[channel - 1] = sampledValue
          updates.push(invoke('dmx_set_channel', {
            universe: selectedUniverse,
            channel,
            value: sampledValue,
          }))
        }

        universeValuesRef.current = nextValues
        setUniverseValues(nextValues)
        patternPlaybackLastUpdateRef.current = timestamp
        void Promise.allSettled(updates)
      }

      patternPlaybackFrameRef.current = requestAnimationFrame(updatePlayback)
    }

    patternPlaybackFrameRef.current = requestAnimationFrame(updatePlayback)

    return () => {
      if (patternPlaybackFrameRef.current !== null) {
        cancelAnimationFrame(patternPlaybackFrameRef.current)
        patternPlaybackFrameRef.current = null
      }
    }
  }, [isPatternPlaying, selectedUniverse, setUniverseValues])

  useEffect(() => {
    void fetchPatternList()
    void loadMidiDevices()
    void loadSerialPorts()
    void loadAppConfig()
    void loadFixtures()
    void loadInputMappings()
  }, [])

  useEffect(() => {
    const unlistenFunctions: UnlistenFn[] = []
    let mounted = true

    const setupListeners = async () => {
      const unlistenPatch = await listen<StatePatchPayload>('dmx_state_patch', (event) => {
        if (!mounted) {
          return
        }

        const patchesForUniverse = event.payload.patches.filter(
          patch => patch.universe === selectedUniverse,
        )
        if (patchesForUniverse.length > 0) {
          setUniverseValues((previous: number[]) => {
            const next = [...previous]
            for (const patch of patchesForUniverse) {
              const channelIndex = patch.channel - 1
              if (channelIndex >= 0 && channelIndex < next.length) {
                next[channelIndex] = patch.value
              }
            }
            return next
          })
        }

        const lastTen = event.payload.patches.slice(-10)
        setLatestPatches(lastTen)
      })

      const unlistenStatus = await listen<OutputStatusPayload>('dmx_output_status', (event) => {
        if (!mounted) {
          return
        }

        setOutputEnabled(event.payload.output_enabled)
        const targetLabel = `${event.payload.target_kind} -> ${event.payload.target_host}:${event.payload.target_port}`
        setStatusText(
          `Tick ${event.payload.tick}: ${event.payload.sent_packets} packets -> ${targetLabel}`,
        )
      })

      const unlistenError = await listen<string>('dmx_output_error', (event) => {
        if (!mounted) {
          return
        }

        setStatusText(`Output error: ${event.payload}`)
      })

      const unlistenMidi = await listen<MidiInputPayload>('midi-input', (event) => {
        if (!mounted) {
          return
        }

        setLatestMidiInput(event.payload)
      })

      const unlistenOsc = await listen<OscInputPayload>('osc-input', (event) => {
        if (!mounted) {
          return
        }

        setLatestOscInput(event.payload)
      })

      const unlistenScene = await listen<SceneChangedPayload>('scene-changed', (event) => {
        if (!mounted) {
          return
        }

        setActiveScene(event.payload)
      })

      unlistenFunctions.push(
        unlistenPatch,
        unlistenStatus,
        unlistenError,
        unlistenMidi,
        unlistenOsc,
        unlistenScene,
      )
    }

    void setupListeners()

    return () => {
      mounted = false
      for (const unlisten of unlistenFunctions) {
        unlisten()
      }
    }
  }, [selectedUniverse, setLatestPatches, setOutputEnabled, setStatusText, setUniverseValues])

  useEffect(() => {
    if (activeTab !== 'pattern') {
      return
    }

    const host = previewHostElement
    if (!host) {
      return
    }

    const scene = new THREE.Scene()
    scene.background = new THREE.Color('#1b2230')

    const getViewportSize = () => {
      const width = Math.max(360, host.clientWidth)
      const height = Math.max(300, host.clientHeight || 300)
      return { width, height }
    }

    const initialViewport = getViewportSize()
    const camera = new THREE.PerspectiveCamera(60, initialViewport.width / initialViewport.height, 0.1, 100)
    camera.position.set(7, 7, 9)

    const renderer = new THREE.WebGLRenderer({ antialias: true })
    renderer.setPixelRatio(window.devicePixelRatio)
    renderer.setSize(initialViewport.width, initialViewport.height)
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 1.3
    // host.replaceChildren(renderer.domElement)
    host.innerHTML = ''
    host.appendChild(renderer.domElement)

    const applyViewportSize = () => {
      const { width, height } = getViewportSize()
      camera.aspect = width / height
      camera.updateProjectionMatrix()
      renderer.setSize(width, height)
    }

    const resizeObserver = new ResizeObserver(() => {
      applyViewportSize()
    })
    resizeObserver.observe(host)
    window.addEventListener('resize', applyViewportSize)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enablePan = true
    controls.enableZoom = true
    controls.enableDamping = true

    const grid = new THREE.GridHelper(12, 12, '#596377', '#3f4858')
    scene.add(grid)

    const floorGeometry = new THREE.PlaneGeometry(12, 12)
    const floorMaterial = new THREE.MeshStandardMaterial({ color: '#3e4a5e', side: THREE.DoubleSide })
    const floor = new THREE.Mesh(floorGeometry, floorMaterial)
    floor.rotation.x = Math.PI / 2
    scene.add(floor)

    const wallGeometry = new THREE.PlaneGeometry(12, 6)
    const wallMaterial = new THREE.MeshStandardMaterial({ color: '#4b576b', side: THREE.DoubleSide })

    const backWall = new THREE.Mesh(wallGeometry, wallMaterial)
    backWall.position.set(0, 3, -6)
    scene.add(backWall)

    const sideWall = new THREE.Mesh(wallGeometry, wallMaterial)
    sideWall.position.set(-6, 3, 0)
    sideWall.rotation.y = Math.PI / 2
    scene.add(sideWall)

    const ambient = new THREE.AmbientLight('#ffffff', 0.75)
    scene.add(ambient)

    const hemisphere = new THREE.HemisphereLight('#f3f7ff', '#3f4655', 0.65)
    hemisphere.position.set(0, 8, 0)
    scene.add(hemisphere)

    const directional = new THREE.DirectionalLight('#ffffff', 0.55)
    directional.position.set(5, 7, 4)
    scene.add(directional)

    const fixturePivot = new THREE.Object3D()
    fixturePivot.position.set(fixture.position.x, fixture.position.y, fixture.position.z)

    const panPivot = new THREE.Object3D()
    fixturePivot.add(panPivot)

    const tiltPivot = new THREE.Object3D()
    panPivot.add(tiltPivot)

    const fixtureBodyGeometry = new THREE.CylinderGeometry(0.24, 0.24, 0.5, 24)
    const fixtureBodyMaterial = new THREE.MeshStandardMaterial({ color: '#bbbbbb', metalness: 0.25, roughness: 0.62 })
    const fixtureBody = new THREE.Mesh(fixtureBodyGeometry, fixtureBodyMaterial)
    fixtureBody.rotation.x = Math.PI / 2
    fixtureBody.position.z = -0.12
    tiltPivot.add(fixtureBody)

    const panGuideGeometry = new THREE.RingGeometry(0.85, 0.92, 48)
    const panGuideMaterial = new THREE.MeshBasicMaterial({ color: '#ffd166', side: THREE.DoubleSide, transparent: true, opacity: 0.65 })
    const panGuide = new THREE.Mesh(panGuideGeometry, panGuideMaterial)
    panGuide.rotation.x = Math.PI / 2
    panGuide.position.y = 0.05
    panPivot.add(panGuide)

    const panMarkerGeometry = new THREE.ConeGeometry(0.08, 0.24, 20)
    const panMarkerMaterial = new THREE.MeshBasicMaterial({ color: '#ffd166' })
    const panMarker = new THREE.Mesh(panMarkerGeometry, panMarkerMaterial)
    panMarker.position.set(0, 0.2, -0.95)
    panMarker.rotation.x = -Math.PI / 2
    panPivot.add(panMarker)

    const tiltMarkerGeometry = new THREE.ConeGeometry(0.07, 0.22, 20)
    const tiltMarkerMaterial = new THREE.MeshBasicMaterial({ color: '#4cc9f0' })
    const tiltMarker = new THREE.Mesh(tiltMarkerGeometry, tiltMarkerMaterial)
    tiltMarker.position.set(0, 0, -0.62)
    tiltMarker.rotation.x = -Math.PI / 2
    tiltPivot.add(tiltMarker)

    const facingMarkerGeometry = new THREE.SphereGeometry(0.07, 14, 14)
    const facingMarkerMaterial = new THREE.MeshBasicMaterial({ color: '#ff8fab' })
    const facingMarker = new THREE.Mesh(facingMarkerGeometry, facingMarkerMaterial)
    facingMarker.position.set(0, 0, -0.55)
    tiltPivot.add(facingMarker)

    const spotLight = new THREE.SpotLight('#ffffff', 1, 20, 0.25, 0.45, 1)
    spotLight.position.set(0, 0, -0.2)
    tiltPivot.add(spotLight)

    spotLight.target.position.set(0, 0, -3.2)
    tiltPivot.add(spotLight.target)

    scene.add(fixturePivot)

    const fixturePoint = new THREE.Mesh(
      new THREE.SphereGeometry(0.15, 16, 16),
      new THREE.MeshBasicMaterial({ color: '#ffffff' }),
    )
    tiltPivot.add(fixturePoint)

    let frameId = 0
    const animate = () => {
      const currentFixture = fixtureRef.current
      fixturePivot.position.set(
        currentFixture.position.x,
        currentFixture.position.y,
        currentFixture.position.z,
      )

      const values = universeValuesRef.current
      const dimmer = dmxChannelValue(values, currentFixture.channelMap.dimmer)
      const pan = (dmxChannelValue(values, currentFixture.channelMap.pan) - 0.5) * Math.PI
      const tilt = (dmxChannelValue(values, currentFixture.channelMap.tilt) - 0.5) * (Math.PI / 2)
      const red = dmxChannelValue(values, currentFixture.channelMap.red)
      const green = dmxChannelValue(values, currentFixture.channelMap.green)
      const blue = dmxChannelValue(values, currentFixture.channelMap.blue)

      panPivot.rotation.y = pan
      tiltPivot.rotation.x = tilt
      spotLight.intensity = 0.3 + dimmer * 10
      spotLight.color.setRGB(red, green, blue)
      ;(fixturePoint.material as THREE.MeshBasicMaterial).color.setRGB(red, green, blue)

      controls.update()
      renderer.render(scene, camera)
      frameId = requestAnimationFrame(animate)
    }

    animate()

    return () => {
      cancelAnimationFrame(frameId)
      resizeObserver.disconnect()
      window.removeEventListener('resize', applyViewportSize)
      controls.dispose()
      renderer.dispose()
      floorGeometry.dispose()
      floorMaterial.dispose()
      wallGeometry.dispose()
      wallMaterial.dispose()
      fixtureBodyGeometry.dispose()
      fixtureBodyMaterial.dispose()
      panGuideGeometry.dispose()
      panGuideMaterial.dispose()
      panMarkerGeometry.dispose()
      panMarkerMaterial.dispose()
      tiltMarkerGeometry.dispose()
      tiltMarkerMaterial.dispose()
      facingMarkerGeometry.dispose()
      facingMarkerMaterial.dispose()
    }
  }, [activeTab, previewHostElement])

  return (
    <Container p="4">
      <Flex direction="column" gap="4">
        <Tabs.Root value={activeTab} onValueChange={value => setActiveTab(value as 'communications' | 'universe' | 'pattern' | 'fixture')}>
          <Tabs.List>
            <Tabs.Trigger value="communications">通信 / 設定</Tabs.Trigger>
            <Tabs.Trigger value="universe">Universe / Control</Tabs.Trigger>
            <Tabs.Trigger value="pattern">Pattern / Preview</Tabs.Trigger>
            <Tabs.Trigger value="fixture">Fixture Library</Tabs.Trigger>
          </Tabs.List>

          <Tabs.Content value="communications">
            <Flex direction="column" gap="4" mt="3">
              <Card>
                <Flex direction="column" gap="3">
                  <Heading size="4">Settings</Heading>
                  <Grid columns={{ initial: '1', md: '2' }} gap="3">
                    <Flex direction="column" gap="1">
                      <Text size="2">Output</Text>
                      <Select.Root
                        value={appConfig.output_target}
                        onValueChange={value => setAppConfig(prev => ({ ...prev, output_target: value as AppConfig['output_target'] }))}
                      >
                        <Select.Trigger />
                        <Select.Content>
                          <Select.Item value="art_net">ArtNet</Select.Item>
                          <Select.Item value="usb_dmx">USB-DMX</Select.Item>
                        </Select.Content>
                      </Select.Root>
                    </Flex>
                    <Flex direction="column" gap="1">
                      <Text size="2">Host</Text>
                      <TextField.Root value={artNetHost} onChange={event => setArtNetHost(event.target.value)} />
                    </Flex>
                    <Flex direction="column" gap="1">
                      <Text size="2">Port</Text>
                      <TextField.Root
                        type="number"
                        min={1}
                        max={65535}
                        value={artNetPort}
                        onChange={event => setArtNetPort(clampNumber(Number(event.target.value), 1, 65535))}
                      />
                    </Flex>
                    <Flex direction="column" gap="1">
                      <Text size="2">USB Port</Text>
                      <Select.Root
                        value={appConfig.usb_port || '__none__'}
                        onValueChange={value => setAppConfig(prev => ({ ...prev, usb_port: value === '__none__' ? '' : value }))}
                      >
                        <Select.Trigger />
                        <Select.Content>
                          <Select.Item value="__none__">(select)</Select.Item>
                          {serialPorts.map(port => (
                            <Select.Item key={port} value={port}>{port}</Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                    </Flex>
                    <Flex direction="column" gap="1">
                      <Text size="2">USB Baud</Text>
                      <TextField.Root
                        type="number"
                        min={9600}
                        max={921600}
                        value={appConfig.usb_baud_rate}
                        onChange={event => setAppConfig(prev => ({ ...prev, usb_baud_rate: Math.max(9600, Number(event.target.value) || 250000) }))}
                      />
                    </Flex>
                    <Flex direction="column" gap="1">
                      <Text size="2">USB Universe</Text>
                      <TextField.Root
                        type="number"
                        min={0}
                        max={255}
                        value={appConfig.usb_universe}
                        onChange={event => setAppConfig(prev => ({ ...prev, usb_universe: clampNumber(Number(event.target.value), 0, 255) }))}
                      />
                    </Flex>
                    <Flex direction="column" gap="1">
                      <Text size="2">OSC Port</Text>
                      <TextField.Root
                        type="number"
                        min={1}
                        max={65535}
                        value={oscPort}
                        onChange={event => setOscPort(clampNumber(Number(event.target.value), 1, 65535))}
                      />
                    </Flex>
                    <Flex direction="column" gap="1">
                      <Text size="2">Default BPM</Text>
                      <TextField.Root
                        type="number"
                        min={1}
                        max={999}
                        value={appConfig.default_bpm}
                        onChange={event => setAppConfig(prev => ({ ...prev, default_bpm: clampNumber(Number(event.target.value), 1, 999) }))}
                      />
                    </Flex>
                  </Grid>
                  <Flex gap="2" wrap="wrap">
                    <Button onClick={() => void loadSerialPorts()} variant="soft">USBポート更新</Button>
                    <Button onClick={() => void loadAppConfig()} variant="soft">設定読込</Button>
                    <Button onClick={() => void saveAppConfig()}>設定保存</Button>
                  </Flex>
                </Flex>
              </Card>

              <Card>
                <Flex direction="column" gap="3">
                  <Heading size="4">Output</Heading>
                  <Flex gap="2" wrap="wrap" align="end">
                    <Flex direction="column" gap="1">
                      <Text size="2">Host</Text>
                      <TextField.Root value={artNetHost} onChange={event => setArtNetHost(event.target.value)} />
                    </Flex>
                    <Flex direction="column" gap="1">
                      <Text size="2">Port</Text>
                      <TextField.Root type="number" value={artNetPort} onChange={event => setArtNetPort(Number(event.target.value))} />
                    </Flex>
                    <Button onClick={applyArtNetConfig} variant="soft">適用</Button>
                    <Button onClick={toggleOutput}>{outputEnabled ? '出力停止' : '出力開始'}</Button>
                  </Flex>
                </Flex>
              </Card>

              <Card>
                <Flex direction="column" gap="3">
                  <Heading size="4">MIDI / OSC Input</Heading>
                  <Flex gap="2" wrap="wrap">
                    <Button variant="soft" onClick={() => void loadMidiDevices()}>MIDIデバイス更新</Button>
                    <Button variant="soft" onClick={() => void loadInputMappings()}>マッピング読込</Button>
                    <Button onClick={() => void saveInputMappings()}>マッピング保存</Button>
                  </Flex>

                  <Flex gap="2" wrap="wrap">
                    <Select.Root value={selectedMidiDevice || '__auto__'} onValueChange={value => setSelectedMidiDevice(value === '__auto__' ? '' : value)}>
                      <Select.Trigger />
                      <Select.Content>
                        <Select.Item value="__auto__">(auto)</Select.Item>
                        {midiDevices.map(device => (
                          <Select.Item key={device} value={device}>{device}</Select.Item>
                        ))}
                      </Select.Content>
                    </Select.Root>
                    <Button onClick={() => void startMidiInput()}>MIDI入力開始</Button>
                    <Button variant="soft" onClick={() => void applyMidiMappings()}>MIDIマッピング適用</Button>
                  </Flex>
                  <Text size="2">MIDI mappings JSON</Text>
                  <TextArea rows={8} value={midiMappingsText} onChange={event => setMidiMappingsText(event.target.value)} />

                  <Flex gap="2" wrap="wrap" align="end">
                    <TextField.Root
                      type="number"
                      min={1}
                      max={65535}
                      value={oscPort}
                      onChange={event => setOscPort(clampNumber(Number(event.target.value), 1, 65535))}
                    />
                    <Button onClick={() => void startOscListener()}>OSC受信開始</Button>
                    <Button color="red" variant="soft" onClick={() => void stopOscListener()}>OSC受信停止</Button>
                    <Button variant="soft" onClick={() => void applyOscMappings()}>OSCマッピング適用</Button>
                  </Flex>
                  <Text size="2">OSC mappings JSON</Text>
                  <TextArea rows={8} value={oscMappingsText} onChange={event => setOscMappingsText(event.target.value)} />
                </Flex>
              </Card>

              <Grid columns={{ initial: '1', md: '2' }} gap="4">
                <Card>
                  <Flex direction="column" gap="2">
                    <Heading size="4">Input Sync</Heading>
                    <Text size="2">
                      <Strong>MIDI:</Strong>
                      {' '}
                      {latestMidiInput ? `${latestMidiInput.type} ch=${latestMidiInput.channel} data=${latestMidiInput.data.join(',')}` : 'no input'}
                    </Text>
                    <Text size="2">
                      <Strong>OSC:</Strong>
                      {' '}
                      {latestOscInput ? `${latestOscInput.address} args=${latestOscInput.args.join(',')}` : 'no input'}
                    </Text>
                    <Text size="2">
                      <Strong>Active Scene:</Strong>
                      {' '}
                      {activeScene ? `${activeScene.name}${activeScene.scene_id ? ` (${activeScene.scene_id})` : ''}` : 'none'}
                    </Text>
                  </Flex>
                </Card>

                <Card>
                  <Flex direction="column" gap="2">
                    <Heading size="4">Latest Patches</Heading>
                    <ScrollArea type="always" scrollbars="vertical" style={{ maxHeight: 180 }}>
                      <Flex direction="column" gap="1" pr="2">
                        {latestPatches.length === 0 && <Text size="2" color="gray">No updates yet</Text>}
                        {latestPatches.map((patch, index) => (
                          <Text key={`${patch.universe}-${patch.channel}-${patch.value}-${index}`} size="2">
                            U
                            {patch.universe}
                            {' '}
                            CH
                            {patch.channel}
                            :
                            {' '}
                            {patch.value}
                          </Text>
                        ))}
                      </Flex>
                    </ScrollArea>
                  </Flex>
                </Card>
              </Grid>

              <Card>
                <Text size="3">
                  <Strong>Status:</Strong>
                  {' '}
                  {statusText}
                </Text>
              </Card>
            </Flex>
          </Tabs.Content>

          <Tabs.Content value="universe">
            <Flex direction="column" gap="4" mt="3">
              <Card>
                <Flex direction="column" gap="3">
                  <Heading size="4">Universe / Channel</Heading>
                  <Flex gap="2" wrap="wrap" align="end">
                    <Flex direction="column" gap="1">
                      <Text size="2">Universe</Text>
                      <TextField.Root
                        type="number"
                        min={0}
                        max={255}
                        value={selectedUniverse}
                        onChange={event => setSelectedUniverse(clampNumber(Number(event.target.value), 0, 255))}
                      />
                    </Flex>
                    <Button onClick={() => void loadUniverseFrame(selectedUniverse)} variant="soft">再読込</Button>
                    <Flex direction="column" gap="1">
                      <Text size="2">Channel</Text>
                      <TextField.Root
                        type="number"
                        min={1}
                        max={512}
                        value={channelInput}
                        onChange={event => setChannelInput(clampNumber(Number(event.target.value), 1, 512))}
                      />
                    </Flex>
                    <Flex direction="column" gap="1">
                      <Text size="2">Value</Text>
                      <TextField.Root
                        type="number"
                        min={0}
                        max={255}
                        value={valueInput}
                        onChange={event => setValueInput(clampNumber(Number(event.target.value), 0, 255))}
                      />
                    </Flex>
                    <Button onClick={updateChannel}>設定</Button>
                  </Flex>
                </Flex>
              </Card>

              <Card>
                <Flex direction="column" gap="3">
                  <Heading size="4">Control Panel (512 Channels)</Heading>
                  <ScrollArea type="always" scrollbars="horizontal" style={{ width: '100%' }}>
                    <Flex gap="2" pr="2" pb="2">
                      {universeValues.map((currentValue, index) => (
                        <Card key={index + 1} size="1" style={{ minWidth: 64 }}>
                          <Flex direction="column" gap="2" align="center">
                            <Text size="1">
                              CH
                              {index + 1}
                            </Text>
                            <Slider
                              orientation="vertical"
                              min={0}
                              max={255}
                              step={1}
                              value={[currentValue]}
                              style={{ height: 320 }}
                              onValueChange={(value) => {
                                const nextValue = value[0] ?? 0
                                void updateChannelFromGrid(index + 1, nextValue)
                              }}
                            />
                            <Badge variant="soft">{currentValue}</Badge>
                          </Flex>
                        </Card>
                      ))}
                    </Flex>
                  </ScrollArea>
                </Flex>
              </Card>
            </Flex>
          </Tabs.Content>

          <Tabs.Content value="pattern">
            <Flex direction="column" gap="4" mt="3">
              <Card>
                <Flex direction="column" gap="3">
                  <Heading size="4">Pattern Editor</Heading>
                  <Text size="2">
                    Effective BPM:
                    {' '}
                    {effectivePatternBpm}
                    {' '}
                    (pattern:
                    {' '}
                    {pattern.bpm}
                    {' '}
                    / default:
                    {' '}
                    {appConfig.default_bpm}
                    )
                  </Text>
                  <Grid columns={{ initial: '1', md: '3' }} gap="2">
                    <TextField.Root value={pattern.id} onChange={event => setPattern({ ...pattern, id: event.target.value })} placeholder="Pattern ID" />
                    <TextField.Root value={pattern.name} onChange={event => setPattern({ ...pattern, name: event.target.value })} placeholder="Pattern Name" />
                    <TextField.Root type="number" min={0} max={999} value={pattern.bpm} onChange={event => setPattern({ ...pattern, bpm: clampNumber(Number(event.target.value), 0, 999) })} />
                  </Grid>
                  <Flex gap="2" wrap="wrap">
                    <Button variant="soft" onClick={() => setPattern({ ...pattern, bpm: 0 })}>デフォルトBPMを使用</Button>
                    <TextField.Root
                      type="number"
                      min={1}
                      max={64}
                      value={pattern.duration_bars}
                      onChange={event => setPattern({ ...pattern, duration_bars: clampNumber(Number(event.target.value), 1, 64) })}
                    />
                    <Button variant="soft" onClick={addPatternChannel}>チャンネルトラック追加</Button>
                    <Button onClick={() => void handleSavePattern()}>パターン保存</Button>
                    <Button variant="soft" onClick={() => void fetchPatternList()}>一覧更新</Button>
                    <Select.Root value={selectedPatternId || '__none__'} onValueChange={value => setSelectedPatternId(value === '__none__' ? '' : value)}>
                      <Select.Trigger />
                      <Select.Content>
                        <Select.Item value="__none__">Select pattern</Select.Item>
                        {patternSummaries.map(item => (
                          <Select.Item key={item.id} value={item.id}>{item.name}</Select.Item>
                        ))}
                      </Select.Content>
                    </Select.Root>
                    <Button onClick={() => void handleLoadPattern()}>パターン読込</Button>
                    <Button color={isPatternPlaying ? 'red' : 'green'} onClick={togglePatternPlayback}>
                      {isPatternPlaying ? '再生停止' : '再生開始'}
                    </Button>
                  </Flex>
                  <Text size="2">{`再生位置: ${Math.round(patternPlaybackProgress * 100)}%`}</Text>

                  <Flex direction="column" gap="2">
                    {pattern.channels.map((channelItem, channelIndex) => (
                      <Card key={`${channelItem.fixture_id}-${channelIndex}`}>
                        <Flex direction="column" gap="2">
                          <Flex gap="2" wrap="wrap" align="end">
                            <Strong>
                              Track
                              {channelIndex + 1}
                            </Strong>
                            <Select.Root
                              value={channelItem.fixture_id || '__none__'}
                              onValueChange={value => updatePatternChannel(channelIndex, { ...channelItem, fixture_id: value === '__none__' ? '' : value })}
                            >
                              <Select.Trigger />
                              <Select.Content>
                                <Select.Item value="__none__">(none)</Select.Item>
                                {fixtures.map(item => (
                                  <Select.Item key={item.id} value={item.id}>{item.name}</Select.Item>
                                ))}
                              </Select.Content>
                            </Select.Root>
                            <TextField.Root
                              type="number"
                              min={1}
                              max={512}
                              value={channelItem.channel}
                              onChange={event => updatePatternChannel(channelIndex, { ...channelItem, channel: clampNumber(Number(event.target.value), 1, 512) })}
                            />
                            <TextField.Root value={channelItem.label} onChange={event => updatePatternChannel(channelIndex, { ...channelItem, label: event.target.value })} />
                            <Button variant="soft" onClick={() => addKeyframe(channelIndex)}>キーフレーム追加</Button>
                            <Button color="red" variant="soft" onClick={() => removePatternChannel(channelIndex)}>トラック削除</Button>
                          </Flex>

                          <Flex direction="column" gap="2">
                            {channelItem.keyframes.map((keyframe, keyframeIndex) => (
                              <Flex key={`${channelIndex}-${keyframeIndex}`} gap="2" wrap="wrap" align="end">
                                <Text size="2">
                                  Keyframe
                                  {keyframeIndex + 1}
                                </Text>
                                <TextField.Root
                                  type="number"
                                  style={{ width: 100 }}
                                  min={0}
                                  max={1}
                                  step={0.01}
                                  value={keyframe.time}
                                  onChange={event => updateKeyframe(channelIndex, keyframeIndex, current => ({ ...current, time: clampNumber(Number(event.target.value), 0, 1) }))}
                                />
                                <TextField.Root
                                  type="number"
                                  style={{ width: 100 }}
                                  min={0}
                                  max={255}
                                  value={keyframe.value}
                                  onChange={event => updateKeyframe(channelIndex, keyframeIndex, current => ({ ...current, value: clampNumber(Number(event.target.value), 0, 255) }))}
                                />
                                <Select.Root
                                  value={keyframe.easing}
                                  onValueChange={value => updateKeyframe(channelIndex, keyframeIndex, current => ({ ...current, easing: value as Easing }))}
                                >
                                  <Select.Trigger />
                                  <Select.Content>
                                    {easingOptions.map(option => (
                                      <Select.Item key={option} value={option}>{option}</Select.Item>
                                    ))}
                                  </Select.Content>
                                </Select.Root>
                                <Button color="red" variant="soft" onClick={() => removeKeyframe(channelIndex, keyframeIndex)}>削除</Button>
                              </Flex>
                            ))}
                          </Flex>
                        </Flex>
                      </Card>
                    ))}
                  </Flex>
                </Flex>
              </Card>

              <Card>
                <Flex direction="column" gap="3">
                  <Heading size="4">3D Preview</Heading>
                  <Grid columns={{ initial: '2', md: '5' }} gap="2">
                    {[
                      ['X', fixture.position.x, (v: number) => setFixture(prev => ({ ...prev, position: { ...prev.position, x: v } }))],
                      ['Y', fixture.position.y, (v: number) => setFixture(prev => ({ ...prev, position: { ...prev.position, y: v } }))],
                      ['Z', fixture.position.z, (v: number) => setFixture(prev => ({ ...prev, position: { ...prev.position, z: v } }))],
                    ].map(([label, value, onChange], idx) => (
                      <Flex key={`pos-${idx}`} direction="column" gap="1">
                        <Text size="2">{String(label)}</Text>
                        <TextField.Root
                          type="number"
                          step={0.1}
                          value={Number(value)}
                          onChange={event => (onChange as (v: number) => void)(Number(event.target.value))}
                        />
                      </Flex>
                    ))}
                    {[
                      ['Dimmer CH', 'dimmer'],
                      ['Pan CH', 'pan'],
                      ['Tilt CH', 'tilt'],
                      ['R CH', 'red'],
                      ['G CH', 'green'],
                      ['B CH', 'blue'],
                    ].map(([label, key]) => (
                      <Flex key={String(key)} direction="column" gap="1">
                        <Text size="2">{String(label)}</Text>
                        <TextField.Root
                          type="number"
                          min={1}
                          max={512}
                          value={fixture.channelMap[key as keyof FixturePreview['channelMap']]}
                          onChange={event => setFixture(prev => ({
                            ...prev,
                            channelMap: {
                              ...prev.channelMap,
                              [key]: clampNumber(Number(event.target.value), 1, 512),
                            },
                          }))}
                        />
                      </Flex>
                    ))}
                  </Grid>
                  <Text size="2" color="gray">
                    黄色コーン: パン方向 / 水色コーン: チルト方向 / ピンク点: 発光方向（ライト軸と一致）
                  </Text>
                  <div ref={previewHostRefCallback} style={{ width: '100%', minHeight: '640px', border: '1px solid var(--gray-6)', borderRadius: 8 }} />
                </Flex>
              </Card>
            </Flex>
          </Tabs.Content>

          <Tabs.Content value="fixture">
            <Flex direction="column" gap="4" mt="3">
              <Card>
                <Flex direction="column" gap="3">
                  <Heading size="4">Fixture Library (OFL MVP)</Heading>
                  <TextArea
                    rows={8}
                    placeholder="Paste fixture JSON (id/name/type/channel_map)"
                    value={fixtureImportText}
                    onChange={event => setFixtureImportText(event.target.value)}
                  />
                  <Flex gap="2" wrap="wrap">
                    <Button onClick={() => void importFixtureJson()}>フィクスチャJSON取込</Button>
                    <Button variant="soft" onClick={() => void loadFixtures()}>フィクスチャ更新</Button>
                  </Flex>
                  <ScrollArea type="always" scrollbars="vertical" style={{ maxHeight: 320 }}>
                    <Flex direction="column" gap="2" pr="2">
                      {fixtures.length === 0 && <Text color="gray">No fixtures</Text>}
                      {fixtures.map(item => (
                        <Card key={item.id} size="1">
                          <Text size="2">
                            <Strong>{item.name}</Strong>
                            {' '}
                            (
                            {item.id}
                            ) type=
                            {item.type}
                            {' '}
                            ch=
                            {item.channel_count}
                            {' '}
                            map=
                            {Object.entries(item.channel_map).map(([key, value]) => `${key}:${value}`).join(', ')}
                          </Text>
                        </Card>
                      ))}
                    </Flex>
                  </ScrollArea>
                </Flex>
              </Card>
            </Flex>
          </Tabs.Content>
        </Tabs.Root>
      </Flex>
    </Container>
  )
}
