"""Speech jobs use synthetic timestamps and temporary projects. No models or GPU needed."""
import threading
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fastapi.testclient import TestClient

from tests.helpers import ensure_backend_on_path

ensure_backend_on_path()
import main
from media.segment_store import SegmentStore
from models import MediaAsset, SpeedCurvePoint, SubtitleSegment, TimelineClip, TranscriptWord
from services import storage
from services.clip_transcription import clip_targets, commit_clip_captions
from services.tasks import TaskManager


class ClipTranscriptionTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory(prefix="vlogcut_asr_")))
        self.enterContext(patch.object(storage, "PROJECTS_DIR", root))
        self.enterContext(patch.object(storage, "_last_snapshot_ts", {}))
        self.manager = TaskManager()
        self.enterContext(patch.object(main, "task_manager", self.manager))
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        p = storage.create_project("语音测试")
        self.pid = p.id
        self.url = f"/api/projects/{p.id}/transcribe"
        self.asset = MediaAsset(id="a", name="原片", source_path="generated.mp4", duration=600)
        self.clip = TimelineClip(id="cut", asset_id="a", track="V2", timeline_start=7,
                                 source_start=401, source_end=405, speed=2)
        p.assets = [self.asset]
        p.clips = [self.clip.model_copy(update={"id": "other", "track": "V1"}), self.clip]
        p.subtitles = [
            SubtitleSegment(id="manual", text="手写", timeline_start=7, timeline_end=8),
            SubtitleSegment(id="source", text="素材字幕", asset_id="a", source_start=401, source_end=403),
        ]
        self.project = storage.save_project(p)
        self.speech = [SubtitleSegment(
            id="speech", asset_id="a", source_start=401.2, source_end=404.8, text="你好",
            words=[TranscriptWord(word="你", start=401.2, end=402),
                   TranscriptWord(word="好", start=403, end=404.8)],
        )]
        self.mock = self.enterContext(patch.object(main, "transcribe_asset", return_value=self.speech))

    def submit(self, **options):
        response = self.client.post(self.url, json={"clip_id": "cut", "model_size": "small", **options})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["id"]

    def commit_one(self, original):
        cuts, skipped = clip_targets(original, ["cut"])
        return commit_clip_captions(original, cuts, {"cut": self.speech}, skipped)

    def batch(self, *ids):
        return self.submit(clip_id=None, clip_ids=list(ids))

    def done(self, task_id):
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            task = self.manager.get(task_id)
            if task["status"] not in ("queued", "running"):
                self.assertEqual(task["status"], "done", task)
                self.assertEqual(task["progress"], 100)
                return task["result"]
            time.sleep(.01)
        self.fail("Task did not finish")

    def test_only_requested_cut_and_words_are_mapped_once(self):
        result = self.done(self.submit(asset_ids=["a"]))
        self.assertEqual(result, {"clip_id": "cut", "subtitle_items": 1})
        params = self.mock.call_args.kwargs
        self.assertEqual((params["source_start"], params["source_end"]), (401, 405))
        self.assertFalse(params["detect_silence"])
        saved = storage.load_project(self.pid)
        self.assertEqual(saved.assets[0].transcription_status, "idle")
        self.assertEqual(saved.subtitles[:-1], self.project.subtitles)
        self.assertEqual(saved.subtitle_track_count, 2)
        mapped = [s for s in storage.map_subtitles_to_timeline(saved) if s["text"] == "你好"]
        self.assertEqual(len(mapped), 1)
        sub = mapped[0]
        self.assertEqual((sub["track_index"], sub["start"], sub["end"]), (1, 7.1, 8.9))
        self.assertEqual(sub["words"][0], {"word": "你", "start": 7.1, "end": 7.5})
        self.done(self.submit())
        self.assertEqual(storage.load_project(self.pid).subtitles, saved.subtitles)
        self.mock.return_value = []
        self.assertEqual(self.done(self.submit())["subtitle_items"], 0)
        self.assertEqual(storage.load_project(self.pid).subtitles, saved.subtitles)

    def test_silent_rerun_removes_only_untouched_prompt_echoes_on_selected_cuts(self):
        self.mock.return_value = [
            SubtitleSegment(id="p1", source_start=401.2, source_end=402.5, text="词：Action 5 Pro、"),
            SubtitleSegment(id="p2", source_start=402.5, source_end=404.8, text="D-Log M、Vlog、Rec.709。"),
        ]
        self.done(self.batch("other", "cut"))
        before = storage.load_project(self.pid)
        self.assertEqual(len(before.subtitles), 6)
        self.mock.return_value = []
        self.done(self.submit())
        self.assertEqual(storage.load_project(self.pid).subtitles, before.subtitles[:4])
        edited, _ = storage.mutate_project(self.pid, lambda p: setattr(p.subtitles[-1], "text", "我校对的内容"))
        self.assertEqual(self.client.post(self.url, json={"clip_id": "other"}).status_code, 400)
        self.assertEqual(storage.load_project(self.pid).subtitles, edited.subtitles)

    def test_recheck_edits_and_locks_without_erasing_other_captions(self):
        self.done(self.submit())
        before = storage.load_project(self.pid)
        edited, _ = storage.mutate_project(self.pid, lambda p: setattr(p.subtitles[-1], "text", "校对过的字幕"))
        with self.assertRaisesRegex(ValueError, "编辑"):
            self.commit_one(before)
        self.assertEqual(storage.load_project(self.pid).subtitles, edited.subtitles)
        self.assertEqual(self.client.post(self.url, json={"clip_id": "cut"}).status_code, 400)
        storage.mutate_project(self.pid, lambda p: p.track_locks.update(T2=True))
        response = self.client.post(self.url, json={"clip_id": "cut"})
        self.assertIn("锁定", response.json()["detail"])
        self.mock.assert_called_once()

    def test_retime_after_move_and_curve_on_submitted_sequence(self):
        def switch(p):
            p.clips[1].timeline_start = 30
            p.clips[1].speed_curve_preset = "custom"
            p.clips[1].speed_curve = [SpeedCurvePoint(x=0, y=1), SpeedCurvePoint(x=1, y=2)]
            p.sequences = [p.snapshot_sequence()]
            p.active_sequence_id = "another"
            p.subtitles = []
        storage.mutate_project(self.pid, switch)
        self.assertEqual(self.commit_one(self.project), 1)
        current = storage.load_project(self.pid)
        self.assertEqual(current.active_sequence_id, "another")
        self.assertFalse(current.subtitles)
        target = current.for_sequence(self.project.active_sequence_id)
        end = 30 + storage.source_offset_to_timeline_offset(target.clips[1], 3.8)
        self.assertAlmostEqual(target.subtitles[-1].timeline_end, end, places=3)
        self.assertAlmostEqual(target.subtitles[-1].words[-1].end, end, places=3)

    def test_invalid_target_and_trim_during_job(self):
        for params in ({"clip_id": "unknown"}, {"clip_id": "cut", "asset_ids": ["wrong"]}, {}):
            self.assertEqual(self.client.post(self.url, json=params).status_code, 400)
        self.mock.assert_not_called()
        storage.mutate_project(self.pid, lambda p: setattr(p.clips[1], "source_end", 402))
        with self.assertRaisesRegex(ValueError, "裁剪"):
            self.commit_one(self.project)
        self.assertEqual(storage.load_project(self.pid).subtitles, self.project.subtitles)

    def test_batch_decodes_repeated_range_once_then_places_each_use_in_one_revision(self):
        def add_clips(p):
            p.clips.extend([
                self.clip.model_copy(update={"id": "overlap", "track": "V3", "speed": 1}),
                self.clip.model_copy(update={"id": "not_selected", "timeline_start": 18}),
            ])
        before, _ = storage.mutate_project(self.pid, add_clips)
        result = self.done(self.batch("overlap", "cut", "cut", "other"))
        self.assertEqual(result["subtitle_items"], 3)
        self.assertEqual(result["clip_ids"], ["other", "cut", "overlap"])
        self.mock.assert_called_once()
        saved = storage.load_project(self.pid)
        self.assertEqual(saved.revision, before.revision + 1)
        self.assertEqual(saved.subtitles[:2], before.subtitles)
        captions = saved.subtitles[2:]
        self.assertEqual(len({s.id for s in captions}), 3)
        self.assertEqual([(s.timeline_start, s.timeline_end, s.track_index) for s in captions],
                         [(.1, 1.9, 1), (7.1, 8.9, 1), (7.2, 10.8, 2)])
        self.assertEqual([s.words[0].end for s in captions], [.5, 7.5, 8])
        self.done(self.batch("other", "cut", "overlap"))
        self.assertEqual(storage.load_project(self.pid).subtitles, saved.subtitles)

    def test_batch_multiple_assets_ranges_and_silent_clips(self):
        def add_clips(p):
            p.assets.extend([self.asset.model_copy(update={"id": "b", "source_path": "b.mp4"}),
                             self.asset.model_copy(update={"id": "mute", "has_audio": False})])
            p.clips.extend([
                self.clip.model_copy(update={"id": "third", "asset_id": "b", "timeline_start": 25}),
                self.clip.model_copy(update={"id": "mute", "asset_id": "mute"}),
                self.clip.model_copy(update={"id": "trim", "source_start": 402, "timeline_start": 15}),
                self.clip.model_copy(update={"id": "off", "disabled": True}),
            ])
        storage.mutate_project(self.pid, add_clips)
        self.mock.side_effect = [self.speech, [], self.speech]
        result = self.done(self.batch("third", "cut", "trim", "mute", "off"))
        self.assertEqual(result["subtitle_items"], 2)
        self.assertEqual(set(result["skipped"]), {"mute", "off"})
        self.assertEqual([(c.args[0].id, c.kwargs["source_start"], c.kwargs["source_end"])
                          for c in self.mock.call_args_list], [("a",401,405), ("a",402,405), ("b",401,405)])
        self.assertTrue(all(not c.kwargs["detect_silence"] for c in self.mock.call_args_list))
        saved = storage.load_project(self.pid)
        self.assertEqual([s.timeline_start for s in saved.subtitles[2:]], [7.1, 25.1])
        self.assertTrue(all(a.transcription_status == "idle" for a in saved.assets))

    def test_unreadable_audio_does_not_block_remaining_cuts(self):
        storage.mutate_project(self.pid, lambda p: setattr(p.clips[0], "source_start", 402))
        self.mock.side_effect = [main.AudioDecodeError("无法读取音轨"), self.speech]
        result = self.done(self.batch("other", "cut"))
        self.assertEqual(result["clip_ids"], ["cut"])
        self.assertEqual(result["skipped"], {"other": "无法读取音轨"})
        self.assertEqual(result["subtitle_items"], 1)
        self.assertEqual(storage.load_project(self.pid).subtitles[-1].timeline_start, 7.1)

    def test_batch_protects_edited_captions_and_skips_a_cut_changed_during_recognition(self):
        self.done(self.submit())
        def edit(p):
            p.subtitles[-1].text = "已校对"
            p.clips.append(self.clip.model_copy(update={"id": "new", "timeline_start": 12}))
        storage.mutate_project(self.pid, edit)
        def recognize(*args, **kwargs):
            storage.mutate_project(self.pid, lambda p: setattr(p.clips[-1], "source_end", 403))
            return self.speech
        self.mock.side_effect = recognize
        result = self.done(self.batch("other", "cut", "new"))
        self.assertEqual(result["clip_ids"], ["other"])
        self.assertIn("编辑", result["skipped"]["cut"])
        self.assertIn("裁剪", result["skipped"]["new"])
        saved = storage.load_project(self.pid)
        self.assertEqual([s.text for s in saved.subtitles[2:]], ["已校对", "你好"])
        self.assertEqual(saved.clips[-1].source_end, 403)

    def test_batch_reordered_selection_shares_one_job_and_cancel_does_not_partially_write(self):
        before, _ = storage.mutate_project(self.pid, lambda p: setattr(p.clips[1], "source_start", 402))
        entered, resume, finished = threading.Event(), threading.Event(), threading.Event()
        def recognize(asset, **kwargs):
            if kwargs["source_start"] == 402:
                entered.set()
                resume.wait(6)
                finished.set()
            return self.speech
        self.mock.side_effect = recognize
        try:
            job = self.batch("other", "cut")
            self.assertTrue(entered.wait(3))
            self.assertEqual(job, self.batch("cut", "other", "other"))
            self.assertEqual(storage.load_project(self.pid).revision, before.revision)
            self.manager.cancel(job)
        finally:
            resume.set()
        self.assertTrue(finished.wait(3))
        self.assertEqual(self.manager.get(job)["status"], "cancelled")
        self.assertEqual(storage.load_project(self.pid).subtitles, before.subtitles)

    def test_invalid_batch_never_falls_back_to_full_asset(self):
        for params in ({"clip_ids": []}, {"clip_ids": ["cut"], "clip_id": "other"},
                       {"clip_ids": ["cut"], "asset_ids": ["wrong"]}, {"clip_ids": ["gone"]}):
            response = self.client.post(self.url, json={"asset_ids": ["a"], **params})
            self.assertEqual(response.status_code, 400, response.text)
        self.mock.assert_not_called()

    def test_default_model_is_resolved_before_queuing(self):
        with patch("services.transcriber.cached_qwen3_asr_dir", return_value=None), \
                patch("services.transcriber.cached_sensevoice_dir", return_value=None), \
                patch("services.transcriber.cached_whisper_path", return_value=None):
            response = self.client.post(self.url, json={"clip_id": "cut"})
            self.assertEqual(response.status_code, 400)
            self.assertIn("下载", response.json()["detail"])
            self.mock.assert_not_called()
        with patch("services.transcriber.cached_qwen3_asr_dir", return_value=None), \
                patch("services.transcriber.cached_sensevoice_dir", return_value=None), \
                patch("services.transcriber.cached_whisper_path", return_value=Path("local")):
            response = self.client.post(self.url, json={"clip_id": "cut"})
            self.assertEqual(response.status_code, 200)
            self.assertIn("large-v3-turbo", response.json()["title"])
            self.done(response.json()["id"])
        self.assertEqual(self.mock.call_args.kwargs["model_size"], "large-v3-turbo")

    def test_clear_existing_replaces_edited_unlocked_captions_and_respects_locks(self):
        self.done(self.submit())
        storage.mutate_project(self.pid, lambda p: setattr(p.subtitles[-1], "text", "旧编辑字幕"))
        # Without clear_existing, edited captions are protected
        self.assertEqual(self.client.post(self.url, json={"clip_id": "cut"}).status_code, 400)
        # Lock T1 (manual) so clear_scope="timeline" preserves T1 but replaces unlocked T2
        storage.mutate_project(self.pid, lambda p: p.track_locks.update(T1=True))
        result = self.done(self.submit(clear_existing=True, clear_scope="timeline"))
        self.assertEqual(result["subtitle_items"], 1)
        saved = storage.load_project(self.pid)
        texts = [s.text for s in saved.subtitles]
        self.assertIn("手写", texts)
        self.assertNotIn("旧编辑字幕", texts)
        self.assertIn("你好", texts)

    def test_script_match_preview_and_auto_asr_task(self):
        # Preview against existing mapped speech subtitles
        self.done(self.submit())
        resp = self.client.post(
            f"/api/projects/{self.pid}/subtitles/match-script",
            json={"script_text": "你好！", "max_chars": 14, "punctuation_mode": "clean"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["mode"], "preview")
        self.assertEqual(len(body["items"]), 1)
        self.assertEqual(body["items"][0]["text"], "你好！")
        self.assertGreaterEqual(body["matched_count"], 1)

        # Auto-ASR + alignment task when retranscribe=True
        resp2 = self.client.post(
            f"/api/projects/{self.pid}/subtitles/match-script",
            json={"script_text": "你好", "retranscribe": True, "clear_existing": True, "model_size": "small"},
        )
        self.assertEqual(resp2.status_code, 200, resp2.text)
        body2 = resp2.json()
        self.assertEqual(body2["mode"], "task")
        res = self.done(body2["task"]["id"])
        self.assertEqual(res["subtitle_items"], 1)

    def test_running_and_queued_duplicates_cancel_and_retry(self):
        entered, resume = threading.Event(), threading.Event()

        def slow(asset, **options):
            options["progress_cb"](50, "测试进度")
            entered.set()
            if not resume.wait(6):
                raise TimeoutError
            return self.speech

        self.mock.side_effect = slow
        try:
            active = self.submit()
            self.assertTrue(entered.wait(3))
            self.assertEqual(self.submit(), active)
            self.assertEqual(self.manager.get(active)["progress"], 50)
            queued = self.submit(language="en")
            self.assertNotEqual(queued, active)
            self.assertEqual(self.submit(language="en"), queued)
            self.manager.cancel(queued)
            self.manager.cancel(active)
            retry = self.submit()
            self.assertNotEqual(active, retry)
        finally:
            resume.set()
        self.done(retry)
        self.assertEqual(self.manager.get(active)["status"], "cancelled")
        self.assertEqual(self.manager.get(queued)["status"], "cancelled")
        self.assertEqual(self.mock.call_count, 2)
        self.assertEqual(storage.load_project(self.pid).revision, self.project.revision + 1)

    def test_whole_asset_retains_original_mapping(self):
        self.done(self.submit())
        result = self.done(self.submit(clip_id=None, asset_ids=["a"]))
        self.assertEqual(result["subtitle_items"], 1)
        self.assertNotIn("source_start", self.mock.call_args.kwargs)
        saved = storage.load_project(self.pid)
        self.assertEqual(saved.assets[0].transcription_status, "done")
        self.assertEqual(len(saved.subtitles), 3)
        self.assertEqual(saved.subtitles[0].id, "manual")
        self.assertEqual(saved.subtitles[-1], self.speech[0])

    def test_asset_job_reindexes_only_the_finished_source(self):
        store = SegmentStore(self.pid)
        original = self.project.model_copy(deep=True)
        original.assets.append(self.asset.model_copy(update={"id": "b"}))
        original.subtitles.append(SubtitleSegment(id="unrelated", asset_id="b", text="其他素材", source_end=1))
        storage.save_project(original)
        self.assertEqual(store.sync_subtitles_to_transcripts(original), 2)
        with patch.object(SegmentStore, "replace_transcripts_for_asset", autospec=True,
                          side_effect=SegmentStore.replace_transcripts_for_asset) as replace:
            self.done(self.submit(clip_id=None, asset_ids=["a"]))
            self.assertEqual([c.args[1] for c in replace.call_args_list], ["a"])
        self.assertEqual([s.text for s in store.list_transcripts("b")], ["其他素材"])
        self.assertEqual([s.text for s in store.list_transcripts("a")], ["你好"])
