"""Behavioral tests for Fusion decoding, independent of optional model packages."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np


def load_decoder():
    spec = importlib.util.spec_from_file_location(
        "fusion_test_worker", Path(__file__).parents[1] / "fusion" / "align.py"
    )
    module = importlib.util.module_from_spec(spec)
    dependencies = {
        "torch": SimpleNamespace(set_num_threads=lambda count: None),
        "soundfile": SimpleNamespace(),
        "scipy.signal": SimpleNamespace(resample_poly=None),
        "espeakng_loader": SimpleNamespace(
            make_library_available=lambda: None,
            get_data_path=lambda: "unused",
            get_library_path=lambda: "unused",
        ),
    }
    with patch.dict(sys.modules, dependencies), patch.dict(os.environ):
        spec.loader.exec_module(module)
    return module


worker = load_decoder()


class FusionAlignmentTests(unittest.TestCase):
    vocabulary = {"a": 2, "b": 3, "'": 4}

    def decode(self, rows, path):
        # Only the specified emissions have finite probability. 0 is the CTC
        # blank, 1 is the word delimiter, and each frame lasts 20 milliseconds.
        logits = np.full((len(path), 5), -np.inf, dtype=np.float32)
        logits[np.arange(len(path)), path] = 0
        return worker.decode(logits, rows, self.vocabulary)

    def test_repeated_characters_require_a_blank_and_words_keep_their_occurrences(self):
        starts = self.decode(
            [["aa", "aa"], ["ab"]],
            [0, 1, 2, 2, 0, 2, 1, 2, 0, 2, 1, 2, 3, 1, 0],
        )
        self.assertEqual(starts, [[0.04, 0.14], [0.22]])

    def test_unsupported_words_leave_holes_without_shifting_later_matches(self):
        starts = self.decode(
            [["?", "A", "!!!"], ["ab", "b’a"]],
            [1, 2, 1, 2, 3, 1, 3, 4, 2, 1],
        )
        self.assertEqual(starts, [[None, 0.02, None], [0.06, 0.12]])

    def test_impossible_paths_do_not_produce_partial_evidence(self):
        for path in ([1, 2, 2, 1], [1, 2, 0, 2], []):
            with self.subTest(path=path):
                with self.assertRaisesRegex(ValueError, "No complete acoustic path"):
                    self.decode([["aa"]], path)

    def echora(self, rows, lines):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work) / "mix"
            folder.mkdir()

            def run_cli():
                self.assertEqual(
                    (folder / "i.txt").read_text(),
                    "".join(" ".join(row) + "\n" for row in rows),
                )
                (folder / "o.alignment.json").write_text(
                    json.dumps({"alignment": {"lines": lines}})
                )

            cli = SimpleNamespace(main=run_cli)
            with (
                patch.object(worker, "WORK", Path(work)),
                patch.object(sys, "argv", []),
                patch.dict(sys.modules, {"echora_kara.inference.cli": cli}),
            ):
                return worker.echora(rows, "en", "mix")

    @staticmethod
    def line(index, *tokens):
        return {
            "source_index": index,
            "tokens": [{"text": text, "start_ms": ms} for text, ms in tokens],
        }

    def test_echora_rebuilds_syllables_and_uses_source_indices_after_skipped_lines(self):
        starts = self.echora(
            [["again", "again"], ["missing"], ["again"]],
            [
                self.line(2, ("a", 3210), ("gain", 3420)),
                self.line(0, ("a", 120), ("gain", 200), ("again", 670)),
            ],
        )
        self.assertEqual(starts, [[0.12, 0.67], [None], [3.21]])

    def test_echora_dropped_and_extra_tokens_cannot_move_evidence_to_another_occurrence(self):
        starts = self.echora(
            [["go", "go", "home"], ["stay"], ["go", "home"]],
            [
                self.line(0, ("go", 200), ("home", 450)),
                self.line(1, ("stay", 810), ("extra", 1100)),
                self.line(2, ("go", 1350), ("home", 1670)),
            ],
        )
        self.assertEqual(starts, [[None, None, None], [None], [1.35, 1.67]])
