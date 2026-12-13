from __future__ import annotations

import math
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np
from librosa import onset as librosa_onset

from sidecar.open_chords_analysis.cpu_analysis import (
    PROFILE_SETTINGS,
    AnalysisConfig,
    AnalysisProfile,
    VersionedComponent,
    _append_or_extend,
    _harmony,
    analyze_canonical,
)


class CpuAnalysisTests(unittest.TestCase):
    def test_sustained_altered_triads(self) -> None:
        time = np.arange(3 * 48000) / 48000
        for quality, intervals in (("diminished", [3, 6]), ("augmented", [4, 8]),
                                   ("sus2", [2, 7]), ("diminished7", [3, 6, 9]),
                                   ("half_diminished", [3, 6, 10])):
            with self.subTest(quality=quality):
                audio = sum(0.08 * np.sin(2 * np.pi * 440 * 2 ** ((48 + n - 69) / 12) * time)
                            for n in [-12, 0, *intervals])
                event = max(_harmony(audio), key=lambda e: e["endSample"] - e["startSample"])
                self.assertEqual(event["value"]["root"], "C")
                self.assertEqual(event["value"]["quality"], quality)


    def test_quieter_octave_pair_moves_under_a_loud_held_fifth(self) -> None:
        time = np.arange(3 * 48000) / 48000

        def render(notes: list[tuple[int, float]], shift: int) -> np.ndarray:
            signal = np.zeros_like(time)
            for note, volume in notes:
                hz = 440 * 2 ** ((note + shift - 69) / 12)
                signal += volume * np.sin(2 * np.pi * hz * time)
            return signal

        for shift, tonic, fourth in [(0, "F#", "B"), (-2, "E", "A"), (1, "G", "C")]:
            with self.subTest(tonic=tonic):
                first = render([(42, .20), (49, .07), (53, .10), (58, .13), (61, .09)], shift)
                second = render([(42, .20), (35, .07), (47, .055), (54, .13), (58, .12), (63, .035)], shift)
                events = _harmony(np.concatenate([first, second, first, second, first]))
                self.assertEqual([e["value"]["root"] for e in events], [tonic, fourth, tonic, fourth, tonic])
                for index, event in enumerate(events):
                    self.assertEqual(event["value"]["quality"], "major7")
                    self.assertAlmostEqual(event["startSample"] / 48000, 3 * index, delta=0.1)

    def test_high_lead_alone_does_not_turn_major_into_major_seven(self) -> None:
        time = np.arange(3 * 48000) / 48000
        audio = sum(.09 * np.sin(2 * np.pi * hz * time) for hz in (65.41, 261.63, 329.63, 392, 987.77))
        chord, = _harmony(audio)
        self.assertEqual(chord["value"]["root"], "C")
        self.assertEqual(chord["value"]["quality"], "major")

    def test_lower_voice_changes_under_shared_upper_notes(self) -> None:
        time = np.arange(3 * 48000) / 48000
        # A and E ring through the first four changes. The final B is below the mid band.
        voicings = [(50, 57, 64, 66), (54, 57, 61, 64), (52, 57, 59, 64),
                    (54, 57, 61, 64), (47, 52, 54, 57)]
        audio = np.concatenate([
            sum(0.07 * np.sin(2 * np.pi * 440 * 2 ** ((note - 69) / 12) * time) for note in chord)
            for chord in voicings
        ])
        events = _harmony(audio)
        self.assertEqual(len(events), len(voicings))
        for index, event in enumerate(events):
            self.assertAlmostEqual(event["startSample"] / 48000, 3 * index, delta=0.08)
        values = [event["value"] for event in events]
        self.assertEqual([v["root"] for v in values], ["D", "F#", "E", "F#", "B"])
        self.assertEqual([v["quality"] for v in values], ["major", "minor7", "sus4", "minor7", "sus4"])
        self.assertEqual([v["extensions"] for v in values], [[], [], [], [], ["7"]])
        self.assertEqual([v["additions"] for v in values], [["add9"], [], [], [], []])

    def test_passing_ninth_does_not_change_a_triad(self) -> None:
        time = np.arange(3 * 48000) / 48000
        audio = sum(0.08 * np.sin(2 * np.pi * hz * time) for hz in (146.83, 220, 369.99))
        audio += 0.1 * np.sin(2 * np.pi * 329.63 * time) * ((time > 1) & (time < 1.4))
        chord, = _harmony(audio)
        self.assertEqual(chord["value"]["root"], "D")
        self.assertEqual(chord["value"]["additions"], [])

    def test_quiet_pads_change_above_silence_or_a_held_pedal(self) -> None:
        time = np.arange(2 * 48000) / 48000
        for pedal, level in ((0, 0.002), (92.5, 0.1)):
            with self.subTest(pedal=pedal):
                parts = []
                for tones in ((370, 440, 554.37), (293.66, 370, 440), (370, 440, 554.37)):
                    parts.append(sum(level * np.sin(2 * np.pi * hz * time) for hz in (*tones, pedal)))
                events = _harmony(np.concatenate(parts))
                self.assertEqual([e["value"].get("root") for e in events], ["F#", "D", "F#"])
                self.assertEqual([e["value"]["quality"] for e in events], ["minor", "major", "minor"])
                for index, event in enumerate(events):
                    self.assertAlmostEqual(event["startSample"] / 48000, 2 * index, delta=0.12)

    def test_no_pad_from_a_single_note_or_unpitched_noise(self) -> None:
        time = np.arange(2 * 48000) / 48000
        for signal in (0.1 * np.sin(2 * np.pi * 370 * time), np.random.default_rng(42).normal(0, 0.05, time.size)):
            self.assertEqual([e["value"]["kind"] for e in _harmony(signal)], ["no_chord"])

    def test_off_grid_changes_follow_bass_and_midrange_despite_a_high_lead(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "canonical.wav"
            samples = [0] * 17760
            for notes in ((65.406, 261.63, 329.63, 392), (55, 220, 261.63, 329.63), (41.203, 164.81, 196, 246.94)):
                samples += self._tonal_samples(71040, tuple((hz, 0.13) for hz in notes) + ((1975.53, 0.32),))
            self._write_mono_fixture(path, samples)
            events = analyze_canonical(path, self._config(("chords",))).timeline["chordEvents"]
            self.assertEqual([event["value"].get("root") for event in events], [None, "C", "A", "E"])
            self.assertEqual([event["value"]["quality"] for event in events[1:]], ["major", "minor", "minor"])
            for index, event in enumerate(events[1:]):
                self.assertAlmostEqual(event["startSample"]/48000, 0.37 + index * 1.48, delta=0.08)

    def test_silence_produces_complete_deterministic_abstentions(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-cpu-analysis-") as temporary:
            canonical = Path(temporary) / "canonical.wav"
            self._write_mono_fixture(canonical, [0] * 48_000)
            config = self._config(("rhythm", "meter", "key", "chords", "sections"))

            first = analyze_canonical(canonical, config)
            second = analyze_canonical(canonical, config)

            self.assertEqual(first, second)
            self.assertEqual(first.sample_rate, 48_000)
            self.assertEqual(first.duration_samples, 48_000)
            self.assertEqual(first.support_claim_ids, ())
            self.assertEqual(
                first.stage_outcomes,
                (
                    ("shared_features", "completed"),
                    ("rhythm", "completed_with_abstentions"),
                    ("harmony", "completed_with_abstentions"),
                    ("sections", "completed_with_abstentions"),
                    ("assemble", "completed"),
                ),
            )
            self.assertEqual(first.timeline["bars"], [])
            self.assertEqual(
                first.timeline["unmeteredRegions"],
                [
                    {
                        "endSample": 48_000,
                        "id": "unmetered_0000",
                        "reasonCode": "meter_insufficient_evidence",
                        "startSample": 0,
                    }
                ],
            )
            self.assertEqual(first.timeline["chordEvents"][0]["value"], {"kind": "no_chord"})
            self.assertEqual(
                first.timeline["chordEvents"][0]["assertion"],
                {
                    "evidence": [{"name": "frame_rms", "scale": "linear", "value": 0.0}],
                    "reasonCodes": ["insufficient_energy"],
                    "state": "abstained",
                },
            )
            self.assertEqual(first.timeline["keyRegions"][0]["value"], {"kind": "unknown"})
            self.assertEqual(first.timeline["sectionRegions"][0]["label"], "unknown")
            for track in ("chordEvents", "keyRegions", "sectionRegions"):
                self.assertEqual(
                    [(item["startSample"], item["endSample"]) for item in first.timeline[track]],
                    [(0, 48_000)],
                )

    def test_weight_free_fixture_produces_low_confidence_complete_tracks(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-cpu-analysis-tonal-") as temporary:
            canonical = Path(temporary) / "canonical.wav"
            samples = self._c_major_click_fixture(duration_samples=8 * 48_000)
            self._write_mono_fixture(canonical, samples)
            config = self._config(("rhythm", "meter", "key", "chords", "sections"))

            first = analyze_canonical(canonical, config)
            second = analyze_canonical(canonical, config)

            self.assertEqual(first, second)
            self.assertEqual(first.support_claim_ids, ())
            self.assertEqual(first.timeline["bars"], [])
            self.assertEqual(
                first.timeline["unmeteredRegions"],
                [
                    {
                        "endSample": 8 * 48_000,
                        "id": "unmetered_0000",
                        "reasonCode": "meter_insufficient_evidence",
                        "startSample": 0,
                    }
                ],
            )
            self.assertEqual(first.timeline["keyRegions"][0]["value"], {
                "kind": "key",
                "mode": "major",
                "tonic": "C",
            })
            self.assertEqual(first.timeline["keyRegions"][0]["assertion"]["state"], "low_confidence")
            self.assertEqual(first.timeline["chordEvents"][0]["value"], {
                "additions": [],
                "alterations": [],
                "extensions": [],
                "kind": "chord",
                "omissions": [],
                "quality": "major",
                "root": "C",
            })
            self.assertEqual(first.timeline["chordEvents"][0]["assertion"]["state"], "low_confidence")
            section = first.timeline["sectionRegions"][0]
            self.assertEqual(section["label"], "neutral")
            self.assertEqual(section["assertion"]["state"], "low_confidence")
            self.assertEqual(
                section["assertion"]["evidence"][0]["name"], "recurrence_mean_affinity"
            )
            self.assertGreaterEqual(section["assertion"]["evidence"][0]["value"], 0.0)
            self.assertLessEqual(section["assertion"]["evidence"][0]["value"], 1.0)
            self._assert_track_cover(first.timeline["chordEvents"], 8 * 48_000)
            self._assert_track_cover(first.timeline["keyRegions"], 8 * 48_000)
            self._assert_track_cover(first.timeline["sectionRegions"], 8 * 48_000)
            self._assert_track_cover(
                sorted(
                    first.timeline["bars"] + first.timeline["unmeteredRegions"],
                    key=lambda item: item["startSample"],
                ),
                8 * 48_000,
            )

    def test_chord_and_section_decoders_preserve_silence_and_harmonic_changes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-cpu-analysis-sections-") as temporary:
            canonical = Path(temporary) / "canonical.wav"
            samples = (
                self._tonal_samples(4 * 48_000, ((261.625565, 0.25), (329.627557, 0.10), (391.995436, 0.10)))
                + [0] * (2 * 48_000)
                + self._tonal_samples(4 * 48_000, ((220.0, 0.25), (261.625565, 0.10), (329.627557, 0.10)))
            )
            self._write_mono_fixture(canonical, samples)

            result = analyze_canonical(
                canonical,
                self._config(("key", "chords", "sections")),
            )

            values = [event["value"] for event in result.timeline["chordEvents"]]
            self.assertEqual(values[0]["root"], "C")
            self.assertEqual(values[0]["quality"], "major")
            self.assertIn({"kind": "no_chord"}, values)
            self.assertEqual(values[-1]["root"], "A")
            self.assertEqual(values[-1]["quality"], "minor")
            self.assertGreaterEqual(len(result.timeline["sectionRegions"]), 2)
            self.assertIn(
                ("unknown", "abstained"),
                [
                    (section["label"], section["assertion"]["state"])
                    for section in result.timeline["sectionRegions"]
                ],
            )
            self._assert_track_cover(result.timeline["chordEvents"], 10 * 48_000)
            self._assert_track_cover(result.timeline["keyRegions"], 10 * 48_000)
            self._assert_track_cover(result.timeline["sectionRegions"], 10 * 48_000)
            self.assertEqual(result.support_claim_ids, ())
            self.assertEqual(
                [stage for stage, _state in result.stage_outcomes],
                ["shared_features", "harmony", "sections", "assemble"],
            )

    def test_every_profile_is_recipe_bound_and_deterministic(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-cpu-analysis-profiles-") as temporary:
            canonical = Path(temporary) / "canonical.wav"
            self._write_mono_fixture(canonical, self._c_major_click_fixture(4 * 48_000))

            for profile in ("eco", "balanced", "fast"):
                with self.subTest(profile=profile):
                    config = self._config(("chords",), profile=profile)
                    first = analyze_canonical(canonical, config)
                    second = analyze_canonical(canonical, config)

                    self.assertEqual(first, second)
                    self.assertEqual(first.recipe, config.to_recipe_document())
                    self.assertEqual(first.recipe["profile"]["name"], profile)
                    self.assertEqual(first.recipe["settings"], PROFILE_SETTINGS[profile])
                    self.assertIn(("harmony", "completed"), first.stage_outcomes)
                    self.assertEqual(
                        first.timeline["keyRegions"][0]["assertion"]["reasonCodes"],
                        ["capability_not_requested"],
                    )
                    self.assertEqual(
                        first.timeline["sectionRegions"][0]["assertion"]["reasonCodes"],
                        ["capability_not_requested"],
                    )
                    self.assertEqual(first.timeline["bars"], [])
                    self.assertEqual(
                        first.timeline["unmeteredRegions"][0]["reasonCode"],
                        "meter_capability_not_requested",
                    )

    def test_onset_extraction_uses_the_recipe_fft_size(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-cpu-analysis-onset-") as temporary:
            canonical = Path(temporary) / "canonical.wav"
            self._write_mono_fixture(canonical, self._c_major_click_fixture(2 * 48_000))
            config = self._config(("rhythm", "meter"))

            with patch(
                "sidecar.open_chords_analysis.cpu_analysis.onset.onset_strength",
                wraps=librosa_onset.onset_strength,
            ) as onset_strength:
                analyze_canonical(canonical, config)

            self.assertEqual(onset_strength.call_args.kwargs["n_fft"], config.n_fft)

    def test_three_four_clicks_abstain_from_inventing_four_four_bars(self) -> None:
        with tempfile.TemporaryDirectory(prefix="open-chords-cpu-analysis-three-four-") as temporary:
            canonical = Path(temporary) / "canonical.wav"
            self._write_mono_fixture(canonical, self._three_four_click_fixture(9 * 48_000))

            result = analyze_canonical(canonical, self._config(("rhythm", "meter")))

            self.assertEqual(result.timeline["bars"], [])
            self.assertEqual(
                result.timeline["unmeteredRegions"],
                [
                    {
                        "endSample": 9 * 48_000,
                        "id": "unmetered_0000",
                        "reasonCode": "meter_insufficient_evidence",
                        "startSample": 0,
                    }
                ],
            )

    def test_interval_merge_preserves_different_assertion_evidence(self) -> None:
        track: list[dict[str, object]] = []
        value = {"kind": "key", "mode": "major", "tonic": "C"}
        first_assertion = {
            "evidence": [{"name": "key_margin", "scale": "unit_interval", "value": 0.1}],
            "reasonCodes": ["uncalibrated_key_profile"],
            "state": "low_confidence",
        }
        second_assertion = {
            "evidence": [{"name": "key_margin", "scale": "unit_interval", "value": 0.2}],
            "reasonCodes": ["uncalibrated_key_profile"],
            "state": "low_confidence",
        }

        _append_or_extend(track, "key", 0, 48_000, value, first_assertion)
        _append_or_extend(track, "key", 48_000, 96_000, value, second_assertion)

        self.assertEqual(len(track), 2)
        self.assertEqual(track[0]["assertion"], first_assertion)
        self.assertEqual(track[1]["assertion"], second_assertion)

    def test_rejects_recipe_runtime_and_canonical_input_mismatches(self) -> None:
        config = self._config(("chords",))
        recipe = config.to_recipe_document()
        recipe["settings"] = {**recipe["settings"], "hopLength": 7}
        with self.assertRaisesRegex(ValueError, "resource profile"):
            AnalysisConfig.from_recipe_document(recipe)

        with tempfile.TemporaryDirectory(prefix="open-chords-cpu-analysis-invalid-") as temporary:
            stereo = Path(temporary) / "stereo.wav"
            with wave.open(str(stereo), "wb") as fixture:
                fixture.setnchannels(2)
                fixture.setsampwidth(2)
                fixture.setframerate(48_000)
                fixture.writeframes(b"\0\0\0\0")
            with self.assertRaisesRegex(ValueError, "canonical mono PCM16"):
                analyze_canonical(stereo, config)

    @staticmethod
    def _config(
        capabilities: tuple[str, ...], *, profile: str = "balanced"
    ) -> AnalysisConfig:
        return AnalysisConfig(
            capabilities=capabilities,
            components=(
                VersionedComponent(
                    id="open-chords-cpu-dsp",
                    version="1.0.0",
                    hash=f"sha256:{'1' * 64}",
                ),
            ),
            numerical_backend=VersionedComponent(
                id="numpy",
                version="2.5.2",
                hash=f"sha256:{'2' * 64}",
            ),
            profile=AnalysisProfile(
                id=profile,
                name=profile,
                version="1.0.0",
                hash=f"sha256:{'3' * 64}",
            ),
            seeds=(("decoder", 0),),
            settings=tuple(PROFILE_SETTINGS[profile].items()),
        )

    @staticmethod
    def _assert_track_cover(track: list[dict[str, object]], duration_samples: int) -> None:
        cursor = 0
        for item in track:
            assert item["startSample"] == cursor
            cursor = int(item["endSample"])
        assert cursor == duration_samples

    @staticmethod
    def _c_major_click_fixture(duration_samples: int) -> list[int]:
        sample_rate = 48_000
        frequencies = ((261.625565, 0.25), (329.627557, 0.10), (391.995436, 0.10))
        samples: list[int] = []
        for index in range(duration_samples):
            tonal = sum(
                amplitude * math.sin(2 * math.pi * frequency * index / sample_rate)
                for frequency, amplitude in frequencies
            )
            within_beat = index % (sample_rate // 2)
            click = 1.0 - within_beat / 240 if within_beat < 240 else 0.0
            value = max(-1.0, min(1.0, tonal + click * 0.65))
            samples.append(round(value * 30_000))
        return samples

    @staticmethod
    def _three_four_click_fixture(duration_samples: int) -> list[int]:
        sample_rate = 48_000
        samples: list[int] = []
        for index in range(duration_samples):
            within_beat = index % (sample_rate // 2)
            beat_index = index // (sample_rate // 2)
            click_amplitude = 0.8 if beat_index % 3 == 0 else 0.45
            click = (
                click_amplitude * (1.0 - within_beat / 240) if within_beat < 240 else 0.0
            )
            samples.append(round(click * 30_000))
        return samples

    @staticmethod
    def _tonal_samples(
        duration_samples: int, frequencies: tuple[tuple[float, float], ...]
    ) -> list[int]:
        sample_rate = 48_000
        return [
            round(
                max(
                    -1.0,
                    min(
                        1.0,
                        sum(
                            amplitude
                            * math.sin(2 * math.pi * frequency * index / sample_rate)
                            for frequency, amplitude in frequencies
                        ),
                    ),
                )
                * 30_000
            )
            for index in range(duration_samples)
        ]

    @staticmethod
    def _write_mono_fixture(path: Path, samples: list[int]) -> None:
        with wave.open(str(path), "wb") as fixture:
            fixture.setnchannels(1)
            fixture.setsampwidth(2)
            fixture.setframerate(48_000)
            fixture.writeframes(
                b"".join(sample.to_bytes(2, "little", signed=True) for sample in samples)
            )


if __name__ == "__main__":
    unittest.main()
