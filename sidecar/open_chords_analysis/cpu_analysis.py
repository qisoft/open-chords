"""Deterministic CPU-first musical analysis over canonical PCM WAV."""

from __future__ import annotations

import wave
from dataclasses import dataclass
from pathlib import Path
import re
from typing import Final, Literal

import numpy as np
from librosa import beat, feature, frames_to_samples, onset

from .analysis_profiles import PROFILE_SETTINGS

CANONICAL_SAMPLE_RATE: Final = 48_000
SUPPORTED_CAPABILITIES: Final = frozenset({"rhythm", "meter", "key", "chords", "sections"})
SHA256_PATTERN: Final = re.compile(r"^sha256:[a-f0-9]{64}$")
PITCH_CLASSES: Final = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
MAJOR_KEY_PROFILE: Final = np.array(
    [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
    dtype=np.float64,
)
MINOR_KEY_PROFILE: Final = np.array(
    [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
    dtype=np.float64,
)

Capability = Literal["rhythm", "meter", "key", "chords", "sections"]
Profile = Literal["eco", "balanced", "fast"]
StageState = Literal["completed", "completed_with_abstentions"]
SettingValue = bool | int | float | str


@dataclass(frozen=True)
class VersionedComponent:
    id: str
    version: str
    hash: str

    def __post_init__(self) -> None:
        if not self.id or not self.version or SHA256_PATTERN.fullmatch(self.hash) is None:
            raise ValueError("analysis component provenance is invalid")

    def to_document(self) -> dict[str, str]:
        return {"hash": self.hash, "id": self.id, "version": self.version}


@dataclass(frozen=True)
class AnalysisProfile(VersionedComponent):
    name: Profile

    def __post_init__(self) -> None:
        super().__post_init__()
        if self.name not in PROFILE_SETTINGS:
            raise ValueError("analysis profile is unsupported")

    def to_document(self) -> dict[str, str]:
        return {**super().to_document(), "name": self.name}


@dataclass(frozen=True)
class AnalysisConfig:
    capabilities: tuple[Capability, ...]
    components: tuple[VersionedComponent, ...]
    numerical_backend: VersionedComponent
    profile: AnalysisProfile
    seeds: tuple[tuple[str, int], ...]
    settings: tuple[tuple[str, SettingValue], ...]

    def __post_init__(self) -> None:
        if not self.capabilities or len(set(self.capabilities)) != len(self.capabilities):
            raise ValueError("analysis capabilities must be non-empty and unique")
        if not set(self.capabilities) <= SUPPORTED_CAPABILITIES:
            raise ValueError("analysis capability is unsupported")
        if not self.components or len({component.id for component in self.components}) != len(
            self.components
        ):
            raise ValueError("analysis components must be non-empty with unique IDs")
        if not any(
            component.id == "open-chords-cpu-dsp" and component.version == "1.0.0"
            for component in self.components
        ):
            raise ValueError("analysis Recipe does not identify this CPU DSP implementation")
        if self.numerical_backend.id != "numpy" or self.numerical_backend.version != np.__version__:
            raise ValueError("analysis numerical backend does not match the runtime")
        if self.profile.id != self.profile.name or self.profile.version != "1.0.0":
            raise ValueError("analysis profile identity is unsupported")
        if not self.seeds or len({name for name, _value in self.seeds}) != len(self.seeds):
            raise ValueError("analysis seeds must be non-empty with unique names")
        if self.seeds != (("decoder", 0),):
            raise ValueError("analysis Recipe seeds do not match the deterministic decoder")
        if len({name for name, _value in self.settings}) != len(self.settings):
            raise ValueError("analysis settings must have unique names")
        if dict(self.settings) != PROFILE_SETTINGS[self.profile.name]:
            raise ValueError("analysis settings do not match the versioned resource profile")

    @property
    def hop_length(self) -> int:
        return int(dict(self.settings)["hopLength"])

    @property
    def n_fft(self) -> int:
        return int(dict(self.settings)["nFft"])

    @property
    def analysis_window_samples(self) -> int:
        return int(dict(self.settings)["analysisWindowSamples"])

    def to_recipe_document(self) -> dict[str, object]:
        requested = set(self.capabilities)
        capability_stages = []
        if requested & {"rhythm", "meter"}:
            capability_stages.append("rhythm")
        if requested & {"key", "chords"}:
            capability_stages.append("harmony")
        if "sections" in requested:
            capability_stages.append("sections")
        return {
            "capabilities": list(self.capabilities),
            "components": [component.to_document() for component in self.components],
            "numericalBackend": self.numerical_backend.to_document(),
            "pipeline": [
                "preflight",
                "canonical_decode",
                "shared_features",
                *capability_stages,
                "assemble",
                "main_validation",
                "publish",
            ],
            "profile": self.profile.to_document(),
            "seeds": dict(self.seeds),
            "settings": dict(self.settings),
        }

    @classmethod
    def from_recipe_document(cls, document: object) -> AnalysisConfig:
        if not isinstance(document, dict) or set(document) != {
            "capabilities",
            "components",
            "numericalBackend",
            "pipeline",
            "profile",
            "seeds",
            "settings",
        }:
            raise ValueError("analysis Recipe has an invalid shape")
        capabilities = document["capabilities"]
        components = document["components"]
        profile = document["profile"]
        seeds = document["seeds"]
        settings = document["settings"]
        if not isinstance(capabilities, list) or not all(
            isinstance(capability, str) for capability in capabilities
        ):
            raise ValueError("analysis Recipe capabilities are invalid")
        if not isinstance(components, list):
            raise ValueError("analysis Recipe components are invalid")
        if not isinstance(profile, dict) or set(profile) != {"hash", "id", "name", "version"}:
            raise ValueError("analysis Recipe profile is invalid")
        if not isinstance(seeds, dict) or not all(
            isinstance(name, str) and name and type(value) is int for name, value in seeds.items()
        ):
            raise ValueError("analysis Recipe seeds are invalid")
        if not isinstance(settings, dict) or not all(
            isinstance(name, str)
            and name
            and type(value) in {bool, int, float, str}
            for name, value in settings.items()
        ):
            raise ValueError("analysis Recipe settings are invalid")
        config = cls(
            capabilities=tuple(capabilities),
            components=tuple(_parse_component(component) for component in components),
            numerical_backend=_parse_component(document["numericalBackend"]),
            profile=AnalysisProfile(
                hash=_required_string(profile, "hash"),
                id=_required_string(profile, "id"),
                name=_required_string(profile, "name"),
                version=_required_string(profile, "version"),
            ),
            seeds=tuple(sorted(seeds.items())),
            settings=tuple(sorted(settings.items())),
        )
        if document["pipeline"] != config.to_recipe_document()["pipeline"]:
            raise ValueError("analysis Recipe pipeline does not match its capabilities")
        return config


@dataclass(frozen=True)
class AnalysisResult:
    duration_samples: int
    sample_rate: int
    stage_outcomes: tuple[tuple[str, StageState], ...]
    support_claim_ids: tuple[str, ...]
    timeline: dict[str, list[dict[str, object]]]
    warnings: tuple[str, ...]
    recipe: dict[str, object]

    def to_document(self) -> dict[str, object]:
        return {
            "durationSamples": self.duration_samples,
            "sampleRate": self.sample_rate,
            "stageOutcomes": [
                {"stage": stage, "state": state} for stage, state in self.stage_outcomes
            ],
            "supportClaimIds": list(self.support_claim_ids),
            "timeline": self.timeline,
            "warnings": list(self.warnings),
            "recipe": self.recipe,
        }


def _parse_component(document: object) -> VersionedComponent:
    if not isinstance(document, dict) or set(document) != {"hash", "id", "version"}:
        raise ValueError("analysis Recipe component is invalid")
    return VersionedComponent(
        hash=_required_string(document, "hash"),
        id=_required_string(document, "id"),
        version=_required_string(document, "version"),
    )


def _required_string(document: dict[object, object], key: str) -> str:
    value = document.get(key)
    if not isinstance(value, str) or not value:
        raise ValueError(f"analysis Recipe {key} is invalid")
    return value


def analyze_canonical(path: Path, config: AnalysisConfig) -> AnalysisResult:
    """Analyze one exact canonical WAV without decoding or resampling it again."""

    samples, sample_rate = _read_canonical_wav(path)
    duration_samples = int(samples.size)
    feature_samples = np.pad(samples, (0, max(0, config.n_fft - duration_samples)))
    onset_envelope = onset.onset_strength(
        y=feature_samples,
        sr=sample_rate,
        n_fft=config.n_fft,
        hop_length=config.hop_length,
        center=False,
    )
    chroma = feature.chroma_stft(
        y=feature_samples,
        sr=sample_rate,
        n_fft=config.n_fft,
        hop_length=config.hop_length,
        center=False,
        tuning=0.0,
    )
    frame_rms = feature.rms(
        y=feature_samples,
        frame_length=config.n_fft,
        hop_length=config.hop_length,
        center=False,
    )[0]
    rms = float(np.sqrt(np.mean(np.square(samples), dtype=np.float64)))
    if rms <= np.finfo(np.float32).eps and not np.any(onset_envelope) and not np.any(chroma):
        return _silent_result(duration_samples, sample_rate, config)

    requested = set(config.capabilities)
    if requested & {"rhythm", "meter"}:
        bars, unmetered_regions = _decode_rhythm(
            onset_envelope, sample_rate, duration_samples, config.hop_length
        )
    else:
        bars, unmetered_regions = [], [
            _unmetered(
                0,
                duration_samples,
                0,
                reason_code="meter_capability_not_requested",
            )
        ]
    windows = _analysis_windows(
        chroma.shape[1], duration_samples, config.hop_length, config.analysis_window_samples
    )
    chord_events = (
        _harmony(samples)
        if "chords" in requested
        else [_unrequested_interval("chord", duration_samples, {"kind": "no_chord"})]
    )
    key_regions = (
        _decode_key_regions(chroma, frame_rms, windows)
        if "key" in requested
        else [_unrequested_interval("key", duration_samples, {"kind": "unknown"})]
    )
    section_regions = (
        _decode_sections(chroma, frame_rms, duration_samples, windows)
        if "sections" in requested
        else [_unrequested_section(duration_samples)]
    )
    rhythm_abstained = bool(unmetered_regions) or not bars
    requested_harmony = []
    if "chords" in requested:
        requested_harmony.extend(chord_events)
    if "key" in requested:
        requested_harmony.extend(key_regions)
    harmony_abstained = any(
        item["assertion"]["state"] == "abstained" for item in requested_harmony
    )
    section_abstained = any(
        item["assertion"]["state"] == "abstained" for item in section_regions
    )
    outcomes: list[tuple[str, StageState]] = [("shared_features", "completed")]
    if requested & {"rhythm", "meter"}:
        outcomes.append(
            ("rhythm", "completed_with_abstentions" if rhythm_abstained else "completed")
        )
    if requested & {"key", "chords"}:
        outcomes.append(
            ("harmony", "completed_with_abstentions" if harmony_abstained else "completed")
        )
    if "sections" in requested:
        outcomes.append(
            ("sections", "completed_with_abstentions" if section_abstained else "completed")
        )
    outcomes.append(("assemble", "completed"))
    return AnalysisResult(
        duration_samples=duration_samples,
        sample_rate=sample_rate,
        stage_outcomes=tuple(outcomes),
        support_claim_ids=(),
        timeline={
            "bars": bars,
            "chordEvents": chord_events,
            "keyRegions": key_regions,
            "sectionRegions": section_regions,
            "unmeteredRegions": unmetered_regions,
        },
        warnings=("CPU baseline output is uncalibrated and carries no Support Claim",),
        recipe=config.to_recipe_document(),
    )


def _silent_result(
    duration_samples: int, sample_rate: int, config: AnalysisConfig
) -> AnalysisResult:
    abstained = {
        "evidence": [{"name": "frame_rms", "scale": "linear", "value": 0.0}],
        "reasonCodes": ["insufficient_energy"],
        "state": "abstained",
    }
    requested = set(config.capabilities)
    timeline: dict[str, list[dict[str, object]]] = {
        "bars": [],
        "chordEvents": [
            {
                "assertion": abstained,
                "endSample": duration_samples,
                "id": "chord_0000",
                "startSample": 0,
                "value": {"kind": "no_chord"},
            }
        ]
        if "chords" in requested
        else [_unrequested_interval("chord", duration_samples, {"kind": "no_chord"})],
        "keyRegions": [
            {
                "assertion": abstained,
                "endSample": duration_samples,
                "id": "key_0000",
                "startSample": 0,
                "value": {"kind": "unknown"},
            }
        ]
        if "key" in requested
        else [_unrequested_interval("key", duration_samples, {"kind": "unknown"})],
        "sectionRegions": [
            {
                "assertion": abstained,
                "endSample": duration_samples,
                "id": "section_0000",
                "label": "unknown",
                "startSample": 0,
            }
        ]
        if "sections" in requested
        else [_unrequested_section(duration_samples)],
        "unmeteredRegions": [
            {
                "endSample": duration_samples,
                "id": "unmetered_0000",
                "reasonCode": "meter_insufficient_evidence"
                if requested & {"rhythm", "meter"}
                else "meter_capability_not_requested",
                "startSample": 0,
            }
        ],
    }
    return AnalysisResult(
        duration_samples=duration_samples,
        sample_rate=sample_rate,
        stage_outcomes=_stage_outcomes(config.capabilities, abstained=True),
        support_claim_ids=(),
        timeline=timeline,
        warnings=("All requested musical capabilities abstained because energy was insufficient",),
        recipe=config.to_recipe_document(),
    )


def _decode_rhythm(
    onset_envelope: np.ndarray,
    sample_rate: int,
    duration_samples: int,
    hop_length: int,
) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
    _tempo, beat_frames = beat.beat_track(
        onset_envelope=onset_envelope,
        sr=sample_rate,
        hop_length=hop_length,
        sparse=True,
    )
    beat_samples = [
        int(sample)
        for sample in frames_to_samples(beat_frames, hop_length=hop_length)
        if 0 <= int(sample) < duration_samples
    ]
    if len(beat_samples) < 5:
        return [], [_unmetered(0, duration_samples, 0)]
    intervals = np.diff(np.asarray(beat_samples, dtype=np.float64))
    median_interval = float(np.median(intervals))
    if median_interval <= 0 or float(np.std(intervals) / median_interval) > 0.15:
        return [], [_unmetered(0, duration_samples, 0)]

    # Stable beat spacing establishes tempo, not meter or downbeat phase. Until a
    # dedicated meter decoder provides both, publishing Bars would fabricate 4/4.
    return [], [_unmetered(0, duration_samples, 0)]


def _unmetered(
    start_sample: int,
    end_sample: int,
    index: int,
    *,
    reason_code: str = "meter_insufficient_evidence",
) -> dict[str, object]:
    return {
        "endSample": end_sample,
        "id": f"unmetered_{index:04d}",
        "reasonCode": reason_code,
        "startSample": start_sample,
    }


def _unrequested_interval(
    prefix: str, duration_samples: int, value: dict[str, object]
) -> dict[str, object]:
    return {
        "assertion": {
            "evidence": [],
            "reasonCodes": ["capability_not_requested"],
            "state": "abstained",
        },
        "endSample": duration_samples,
        "id": f"{prefix}_0000",
        "startSample": 0,
        "value": value,
    }


def _unrequested_section(duration_samples: int) -> dict[str, object]:
    return {
        "assertion": {
            "evidence": [],
            "reasonCodes": ["capability_not_requested"],
            "state": "abstained",
        },
        "endSample": duration_samples,
        "id": "section_0000",
        "label": "unknown",
        "startSample": 0,
    }


def _decode_key_value(vector: np.ndarray) -> tuple[dict[str, str], dict[str, object]]:
    candidates: list[tuple[float, int, str]] = []
    for tonic in range(12):
        candidates.append((_cosine(vector, np.roll(MAJOR_KEY_PROFILE, tonic)), tonic, "major"))
        candidates.append((_cosine(vector, np.roll(MINOR_KEY_PROFILE, tonic)), tonic, "minor"))
    candidates.sort(key=lambda candidate: (-candidate[0], candidate[2], candidate[1]))
    score, tonic, mode = candidates[0]
    margin = score - candidates[1][0]
    return (
        {"kind": "key", "mode": mode, "tonic": PITCH_CLASSES[tonic]},
        _low_confidence(
            "key_profile_margin", "cosine_margin", margin, "uncalibrated_key_profile"
        ),
    )


def _pitch_bands(samples: np.ndarray, hop: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Centered spectra. Keep prominent low notes separate from upper harmonics."""
    # A short low-pass before decimation keeps high percussion out of the bass.
    from scipy.signal import resample_poly

    signal = resample_poly(samples, 1, 8)
    width = 2048
    padded = np.pad(signal, width // 2)
    frames = np.lib.stride_tricks.sliding_window_view(padded, width)[::hop // 8]
    frames = frames[:(len(samples) + hop - 1) // hop]
    ranges = ((30, 72.5), (72.5, 145), (145, 1100), (145, 410), (140, 210))
    bands = np.zeros((len(ranges), len(frames), 12))
    window = np.hanning(width)
    # Zero padding and interpolating local maxima resolve low notes between bins.
    hz_per_bin = CANONICAL_SAMPLE_RATE / 8 / 8192
    for start in range(0, len(frames), 128):
        spectrum = np.abs(np.fft.rfft(frames[start:start + 128] * window, 8192))[:, :1550]
        rows, bins = np.nonzero((spectrum[:, 1:-1] > spectrum[:, :-2]) &
                                (spectrum[:, 1:-1] >= spectrum[:, 2:]))
        bins += 1
        left, peak, right = (spectrum[rows, bins + offset] for offset in (-1, 0, 1))
        hz = (bins + 0.5 * (left - right) / (left + right - 2 * peak)) * hz_per_bin
        notes = 69 + 12 * np.log2(hz / 440)
        pitch = np.rint(notes).astype(int) % 12
        strength = peak * np.exp(-2 * (notes - np.rint(notes)) ** 2)
        for band, (lo, hi) in enumerate(ranges):
            mask = (hz >= lo) & (hz < hi)
            np.maximum.at(bands[band], (start + rows[mask], pitch[mask]), strength[mask])
    low, high, mids, lower, tenor = bands
    return np.maximum(low, high), mids, lower, tenor, np.minimum(low, high)


def _octave_support(bass: np.ndarray, paired: np.ndarray, noise: np.ndarray,
                    in_key: np.ndarray) -> np.ndarray:
    from scipy.ndimage import maximum_filter1d, median_filter, uniform_filter1d

    # The loudest bass pitch may be a held fifth above a quieter moving root.
    # Require the root in both bass octaves, simultaneous with its fifth.
    bass_fifth = np.roll(bass, -7, axis=1)
    # Reject broad kicks or distortion that fill unrelated bass bins.
    clear = (noise < 0.09) & (np.partition(bass, -3, axis=1)[:, -3] < 0.23)
    paired_fifth = (paired > 0.115) & (bass_fifth > 0.25) & clear[:, None]
    persistence = uniform_filter1d(paired_fifth.astype(float), size=25, axis=0, mode="nearest")
    # Require the fifth to persist across the change, not just sound in a single chord.
    pedal = uniform_filter1d(bass_fifth, size=121, axis=0, mode="nearest")
    support_pedal = np.clip((pedal - 0.32) / 0.23, 0, 1)
    power = np.clip((persistence - 0.17) / 0.25, 0, 1) * in_key * support_pedal
    # Let the octave pair ring through brief gaps in the fifth.
    ringing = median_filter(paired, size=(11, 1), mode="nearest")
    return np.maximum(power, maximum_filter1d(power, size=47, axis=0)
                       * np.clip((ringing - 0.05) / 0.10, 0, 1))


def _color_chord(value: dict[str, object], root: int, frames: np.ndarray,
                 seventh_support: np.ndarray) -> None:
    """Require sustained intervals across the segment, ignoring passing melody notes."""
    if len(frames) < 12:
        return
    notes = np.roll(np.percentile(frames, 35, axis=0), -root)
    if notes[0] < 0.20 or np.count_nonzero(notes > 0.25) > 5:
        return
    # Compare complete altered triads against the ordinary fifth and third.
    # Require each defining pitch to persist, including the seventh when present.
    if min(notes[3], notes[6]) > max(0.26, 1.6 * max(notes[4], notes[7])):
        value["quality"] = "diminished"
        if max(notes[9], notes[10]) > 0.3:
            value["quality"] = "diminished7" if notes[9] > notes[10] else "half_diminished"
    elif min(notes[4], notes[8]) > max(0.26, 1.6 * max(notes[3], notes[7])):
        value["quality"] = "augmented"
    elif min(notes[2], notes[7]) > max(0.25, 2 * max(notes[3], notes[4], notes[5])):
        value["quality"] = "sus2"
    elif notes[5] > 0.25 and notes[5] > 2 * max(notes[3], notes[4]) and notes[7] > 0.10:
        value["quality"] = "sus4"
        if notes[10] > 0.35:
            value["extensions"] = ["7"]
    elif value["quality"] == "minor" and notes[3] > 0.26 and notes[10] > 0.34:
        value["quality"] = "minor7"
    elif (value["quality"] == "major" and len(frames) >= 30 and notes[7] > 0.28
          and np.median(seventh_support) > 0.25 and notes[11] > 0.26
          and notes[11] > 2 * notes[10] and notes[3] < 0.2):
        value["quality"] = "major7"
    elif value["quality"] == "major" and notes[7] > 0.32 and notes[2] > 0.25:
        value["additions"] = ["add9"]


def _harmony(samples: np.ndarray) -> list[dict[str, object]]:
    # Score the accompaniment every 40 ms rather than committing to a fixed bar grid.
    hop = 1920
    bass, mids, lower, tenor, octaves = _pitch_bands(samples, hop)
    energy = np.sqrt(np.add.reduceat(samples ** 2, np.arange(0, len(samples), hop)) / hop)
    # Reject drum transients that sweep across pitches. Leave changes at
    # their original sample positions by using a centered median.
    from scipy.ndimage import maximum_filter1d, median_filter, uniform_filter1d

    noise = np.median(bass, axis=1) / (bass.max(axis=1) + 1e-8)
    bass = median_filter(bass, size=(9, 1), mode="nearest")
    bass_level = bass.max(axis=1, keepdims=True)
    mid_level = mids.max(axis=1, keepdims=True)
    bass = np.maximum(0, bass - np.median(bass, axis=1, keepdims=True))
    bass /= np.maximum(bass_level, 0.65 * mid_level + 1e-8)
    mids /= np.maximum(mid_level, 0.15 * bass_level + 1e-8)
    # A key prior breaks ties for power chords without forcing every chord into one key.
    profile = (mids + bass).mean(axis=0)
    key, _ = _decode_key_value(profile)
    tonic = PITCH_CLASSES.index(key["tonic"])
    scale = (0, 2, 4, 5, 7, 9, 11) if key["mode"] == "major" else (0, 2, 3, 5, 7, 8, 10)
    in_key = np.array([(i - tonic) % 12 in scale for i in range(12)])
    # Discount persistent, detuned low percussion outside the inferred scale.
    bass *= 0.6 + 0.4 * in_key
    # A sustained lower voice can carry the harmony without a distinct bass.
    # Measure persistence per pitch so a kick or a single pluck has little weight.
    anchor = median_filter(lower / (mid_level + 1e-8), size=(21, 1), mode="nearest")
    pad = median_filter(mids, size=(17, 1), mode="nearest")
    stable_bass = uniform_filter1d(bass, size=25, axis=0, mode="nearest").max(axis=1)
    fifth = np.roll(pad, -7, axis=1)
    companion = np.maximum.reduce([fifth, np.roll(pad, -3, axis=1), np.roll(pad, -4, axis=1)])
    tonal = (np.minimum(pad, companion).max(axis=1) > 0.18) & (mid_level[:, 0] > 90 * energy)
    blend = (tonal * np.clip((0.52 - stable_bass) / 0.32, 0, 1))[:, None]
    # The lowest pad voice can move independently of the upper arpeggio.
    # Reject drum sweeps by requiring a stable pitch above the local noise floor.
    tenor /= mid_level + 1e-8
    voice = median_filter(tenor, size=(19, 1), mode="nearest")
    # Several similarly loud peaks here usually belong to broadband percussion.
    runner_up = np.partition(voice, -2, axis=1)[:, -2]
    distinct = np.clip((0.26 - uniform_filter1d(runner_up, size=47)) / 0.11, 0, 1)
    # Confirm persistence on either side without shifting the measured attack.
    continuity = uniform_filter1d((voice > 0.24).astype(float), size=60, axis=0, mode="nearest")
    persistent = maximum_filter1d(continuity, size=61, axis=0)
    support = np.clip((voice - 0.18) / 0.3, 0, 1) * np.clip(persistent * 4 - 2, 0, 1)
    support *= blend * distinct[:, None]
    paired = octaves / np.maximum(bass_level, 0.65 * mid_level + 1e-8)
    octave_support = _octave_support(bass, paired, noise, in_key)
    # A lead can sustain a major seventh without the accompaniment playing it.
    # Require it in the lower register with a voiced third or octave-backed root.
    seventh = np.minimum(np.roll(anchor, -11, axis=1),
                         np.maximum(np.roll(pad, -4, axis=1), octave_support))
    seventh *= in_key * np.roll(in_key, -11)
    seventh[median_filter(noise, size=25) > 0.09] = 0
    scores = []
    for third in (4, 3):
        prior = 0.25 * np.roll(in_key, -third) + 0.20 * in_key
        rhythm = (1.25 * bass + 0.75 * mids + 0.5 * np.roll(mids, -7, axis=1)
                  + 0.45 * np.roll(mids, -third, axis=1))
        sustained = 1.1 * anchor + 0.55 * pad + 0.65 * fifth + 0.65 * np.roll(pad, -third, axis=1)
        # A complete triad can change above a held pedal note.
        triad = np.minimum(np.minimum(pad, fifth), np.roll(pad, -third, axis=1))
        clarity = np.clip((triad - 0.45) / 0.4, 0, 1)
        pedal_support = 1.5 * clarity * (tonal & (pad.sum(axis=1) < 3.8))[:, None]
        # A sustained major seventh over a voiced major triad can otherwise
        # be mistaken for the third of the chord a fifth above.
        if third == 4:
            rhythm += 0.95 * np.minimum(bass, seventh)
        scores.append(prior + rhythm + blend * (sustained - rhythm)
                      + pedal_support + 1.4 * support + 2.3 * octave_support)
    # A flattened fifth otherwise lets the minor third win as a false root.
    # Require the bass and both upper voices, and penalize a natural fifth.
    diminished = np.minimum.reduce([bass, np.roll(pad, -3, axis=1),
                                     np.roll(pad, -6, axis=1)])
    scores[1] += 5.0 * np.clip(diminished - fifth - 0.10, 0, 1)
    evidence = np.column_stack((*scores, np.full(len(energy), 1.37)))
    # A bass drop or drum fill may precede the next pitched attack.
    evidence[~tonal & (bass_level[:, 0] < mid_level[:, 0] * 0.08) & (mids.sum(axis=1) > 4), 24] += 0.55
    # Normalizing broadband noise can otherwise turn random peaks into chords.
    diffuse = np.maximum(bass_level, mid_level)[:, 0] < 45 * energy
    evidence[diffuse | (energy < np.where(tonal, 0.0005, 0.005)), :24] = -2
    # Give uncertain pad transitions more time to accumulate evidence.
    evidence /= 1 + blend
    # Viterbi with a uniform change cost. A brief passing tone should not
    # replace the sustained chord. Track the best predecessor in linear time.
    cost = 6.0
    cumulative = evidence[0].copy()
    previous = np.empty(evidence.shape, dtype=np.int16)
    states = np.arange(25)
    for i in range(1, len(evidence)):
        best = cumulative.argmax()
        switch = cumulative[best] - cost
        previous[i] = np.where(cumulative < switch, best, states)
        cumulative = np.maximum(cumulative, switch) + evidence[i]
    path = np.empty(len(evidence), dtype=np.int16)
    path[-1] = cumulative.argmax()
    for i in range(len(path) - 1, 0, -1):
        path[i - 1] = previous[i, path[i]]
    boundaries = [0, *(np.flatnonzero(np.diff(path)) + 1).tolist(), len(path)]
    # A decaying pad can lose the vote before the next note actually starts.
    # Snap only to a strong new attack inside the decoded segment.
    attack = median_filter(tenor, size=(5, 1), mode="nearest")
    for start, end in zip(boundaries[1:-1], boundaries[2:]):
        root = path[start] % 12
        if 24 in (path[start - 1], path[start]) or end - start < 30:
            continue
        if support[start:start + 25, root].max() < 0.5 or attack[start, root] >= 0.35:
            continue
        onset = np.flatnonzero(attack[start:start + 18, root] >= 0.55)
        if onset.size:
            path[start:start + onset[0]] = path[start - 1]
    boundaries = [0, *(np.flatnonzero(np.diff(path)) + 1).tolist(), len(path)]
    events: list[dict[str, object]] = []
    for start, end in zip(boundaries, boundaries[1:]):
        state = path[start]
        value: dict[str, object] = {"kind": "no_chord"}
        if state != 24:
            value = {"kind": "chord", "root": PITCH_CLASSES[state % 12],
                     "quality": "major" if state < 12 else "minor",
                     "extensions": [], "additions": [], "alterations": [], "omissions": []}
            _color_chord(value, state % 12, np.maximum(mids[start:end], bass[start:end]),
                         seventh[start:end, state % 12])
        mean = evidence[start:end].mean(axis=0)
        margin = max(0.0, float(mean[state] - np.max(np.delete(mean, state))))
        assertion = _low_confidence("accompaniment_margin", "score", margin, "uncalibrated_chord_template")
        _append_or_extend(events, "chord", start * hop, min(end * hop, len(samples)), value, assertion)
    return events


def _decode_key_regions(
    chroma: np.ndarray,
    frame_rms: np.ndarray,
    windows: list[tuple[int, int, np.ndarray]],
) -> list[dict[str, object]]:
    regions: list[dict[str, object]] = []
    for start_sample, end_sample, frame_indices in windows:
        rms = _window_energy(frame_rms, frame_indices)
        if rms <= 0.005:
            value: dict[str, object] = {"kind": "unknown"}
            assertion = _abstained(
                "frame_rms", "linear", rms, "key_insufficient_energy"
            )
        else:
            value, assertion = _decode_key_value(
                np.mean(chroma[:, frame_indices], axis=1, dtype=np.float64)
            )
        _append_or_extend(regions, "key", start_sample, end_sample, value, assertion)
    return regions


def _decode_sections(
    chroma: np.ndarray,
    frame_rms: np.ndarray,
    duration_samples: int,
    windows: list[tuple[int, int, np.ndarray]],
) -> list[dict[str, object]]:
    window_vectors = np.stack(
        [np.mean(chroma[:, frame_indices], axis=1, dtype=np.float64) for _, _, frame_indices in windows],
        axis=1,
    )
    affinity = _mean_cosine_affinity(window_vectors)
    boundaries = [0]
    previous_vector: np.ndarray | None = None
    previous_silent: bool | None = None
    for start_sample, _end_sample, frame_indices in windows:
        vector = np.mean(chroma[:, frame_indices], axis=1, dtype=np.float64)
        rms = _window_energy(frame_rms, frame_indices)
        silent = rms <= 0.005
        if previous_vector is not None and (
            silent != previous_silent or (not silent and 1.0 - _cosine(previous_vector, vector) >= 0.2)
        ):
            boundaries.append(start_sample)
        previous_vector = vector
        previous_silent = silent
    boundaries.append(duration_samples)
    boundaries = sorted(set(boundaries))
    sections: list[dict[str, object]] = []
    for start_sample, end_sample in zip(boundaries, boundaries[1:]):
        if end_sample <= start_sample:
            continue
        energies = [
            _window_energy(frame_rms, indices)
            for window_start, _window_end, indices in windows
            if start_sample <= window_start < end_sample
        ]
        silent = not energies or max(energies) <= 0.005
        sections.append(
            {
                "assertion": _abstained(
                    "frame_rms", "linear", max(energies, default=0.0), "section_insufficient_energy"
                )
                if silent
                else _low_confidence(
                    "recurrence_mean_affinity",
                    "cosine_affinity",
                    affinity,
                    "uncalibrated_generic_boundary",
                ),
                "endSample": end_sample,
                "id": f"section_{len(sections):04d}",
                "label": "unknown" if silent else "neutral",
                "startSample": start_sample,
            }
        )
    return sections


def _mean_cosine_affinity(window_vectors: np.ndarray) -> float:
    norms = np.linalg.norm(window_vectors, axis=0)
    nonzero = norms > 0
    if not np.any(nonzero):
        return 0.0
    normalized = window_vectors[:, nonzero] / norms[nonzero]
    vector_sum = np.sum(normalized, axis=1, dtype=np.float64)
    count = normalized.shape[1]
    return max(0.0, min(1.0, float(np.dot(vector_sum, vector_sum) / (count * count))))


def _analysis_windows(
    frame_count: int,
    duration_samples: int,
    hop_length: int,
    window_samples: int,
) -> list[tuple[int, int, np.ndarray]]:
    boundaries = list(range(0, duration_samples, window_samples)) + [duration_samples]
    frame_samples = np.arange(frame_count, dtype=np.int64) * hop_length
    windows: list[tuple[int, int, np.ndarray]] = []
    for start_sample, end_sample in zip(boundaries, boundaries[1:]):
        indices = np.flatnonzero((frame_samples >= start_sample) & (frame_samples < end_sample))
        if indices.size == 0:
            indices = np.array([min(frame_count - 1, start_sample // hop_length)], dtype=np.int64)
        windows.append((start_sample, end_sample, indices))
    return windows


def _window_energy(values: np.ndarray, indices: np.ndarray) -> float:
    value = float(np.median(values[indices]))
    return value if np.isfinite(value) else 0.0


def _append_or_extend(
    track: list[dict[str, object]],
    prefix: str,
    start_sample: int,
    end_sample: int,
    value: dict[str, object],
    assertion: dict[str, object],
) -> None:
    if track and track[-1]["value"] == value and track[-1]["assertion"] == assertion:
        track[-1]["endSample"] = end_sample
        return
    track.append(
        {
            "assertion": assertion,
            "endSample": end_sample,
            "id": f"{prefix}_{len(track):04d}",
            "startSample": start_sample,
            "value": value,
        }
    )


def _low_confidence(name: str, scale: str, value: float, reason: str) -> dict[str, object]:
    return {
        "evidence": [{"name": name, "scale": scale, "value": _evidence_value(value)}],
        "reasonCodes": [reason],
        "state": "low_confidence",
    }


def _abstained(name: str, scale: str, value: float, reason: str) -> dict[str, object]:
    return {
        "evidence": [{"name": name, "scale": scale, "value": _evidence_value(value)}],
        "reasonCodes": [reason],
        "state": "abstained",
    }


def _cosine(left: np.ndarray, right: np.ndarray) -> float:
    denominator = float(np.linalg.norm(left) * np.linalg.norm(right))
    if denominator == 0.0 or not np.isfinite(denominator):
        return 0.0
    value = float(np.dot(left, right) / denominator)
    return value if np.isfinite(value) else 0.0


def _evidence_value(value: float) -> float:
    finite = float(value)
    return round(finite, 8) if np.isfinite(finite) else 0.0


def _read_canonical_wav(path: Path) -> tuple[np.ndarray, int]:
    with wave.open(str(path), "rb") as canonical:
        if (
            canonical.getnchannels() != 1
            or canonical.getsampwidth() != 2
            or canonical.getframerate() != CANONICAL_SAMPLE_RATE
            or canonical.getcomptype() != "NONE"
            or canonical.getnframes() <= 0
        ):
            raise ValueError("analysis input must be non-empty canonical mono PCM16 at 48 kHz")
        frame_count = canonical.getnframes()
        content = canonical.readframes(frame_count)
    if len(content) != frame_count * 2:
        raise ValueError("canonical WAV ended before its declared sample count")
    return np.frombuffer(content, dtype="<i2").astype(np.float32) / 32768.0, CANONICAL_SAMPLE_RATE


def _stage_outcomes(
    capabilities: tuple[Capability, ...], *, abstained: bool
) -> tuple[tuple[str, StageState], ...]:
    requested = set(capabilities)
    state: StageState = "completed_with_abstentions" if abstained else "completed"
    outcomes: list[tuple[str, StageState]] = [("shared_features", "completed")]
    if requested & {"rhythm", "meter"}:
        outcomes.append(("rhythm", state))
    if requested & {"key", "chords"}:
        outcomes.append(("harmony", state))
    if "sections" in requested:
        outcomes.append(("sections", state))
    outcomes.append(("assemble", "completed"))
    return tuple(outcomes)
