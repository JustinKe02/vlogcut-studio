"""
Tests for `backend/media/`:
  - `probe_asset_extended` (SHA-256 hash, VFR detection, orientation/rotation, image metadata)
  - `detect_scenes_for_asset` (hard cut + fade-to-black, exposure ramp no-over-split,
    short-shot merging, manual split & merge)
  - `extract_adaptive_keyframes` (adaptive frame counts + 64-bit DCT pHash)
  - `SegmentStore` SQLite WAL CRUD/filtering/sorting + `duplicate_project` SQLite clone isolation
"""
from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

from tests.helpers import (
    add_local_asset_to_project,
    ensure_backend_on_path,
    generate_exposure_ramp_video,
    generate_multi_scene_video,
    generate_photo_png,
    generate_short_flash_video,
    isolated_project,
    sha256_file,
)

ensure_backend_on_path()

from inspection_schemas import (  # noqa: E402
    DuplicateGroup,
    HighlightScoreBreakdown,
    QualityMetrics,
    ReviewFeedbackRecord,
    SceneSegment,
    sec_to_us,
)
from media.keyframe import (  # noqa: E402
    compute_dct_phash,
    extract_adaptive_keyframes,
    phash_similarity,
)
from media.probe import compute_file_hash, probe_asset_extended  # noqa: E402
from media.scene_detect import (  # noqa: E402
    detect_scenes_for_asset,
    merge_two_segments,
    split_segment_at,
)
from media.segment_store import SegmentStore  # noqa: E402
from models import MediaAsset  # noqa: E402
from services.storage import duplicate_project  # noqa: E402


class TestMediaAndSegmentStore(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmpdir = tempfile.TemporaryDirectory(prefix="vlogcut_qa_media_")
        cls.tmp = Path(cls._tmpdir.name)
        cls.multi_scene_mp4 = generate_multi_scene_video(cls.tmp / "multi_scene.mp4")
        cls.exposure_ramp_mp4 = generate_exposure_ramp_video(cls.tmp / "exposure_ramp.mp4")
        cls.short_flash_mp4 = generate_short_flash_video(cls.tmp / "short_flash.mp4")
        cls.photo_land = generate_photo_png(cls.tmp / "beach_land.png", kind="beach", width=640, height=360)
        cls.photo_port = generate_photo_png(cls.tmp / "portrait_vert.png", kind="portrait", width=360, height=640)
        cls.photo_dup = generate_photo_png(cls.tmp / "beach_dup.png", kind="duplicate_b", width=640, height=360)
        cls.photo_food = generate_photo_png(cls.tmp / "food.png", kind="food", width=640, height=360)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmpdir.cleanup()

    def test_probe_asset_extended_video_photo_and_vfr(self) -> None:
        with isolated_project("QA_Probe") as (proj, _pdir, _extras):
            vid_asset = add_local_asset_to_project(
                proj,
                self.multi_scene_mp4,
                creation_time="2026-12-06T09:15:00",
            )
            photo_asset = add_local_asset_to_project(
                proj,
                self.photo_port,
                creation_time="2026-12-06T09:20:00",
            )

            # 1. Video probe + exact SHA-256 hash
            v_meta = probe_asset_extended(proj.id, vid_asset)
            self.assertEqual(v_meta.media_type, "video")
            self.assertEqual(v_meta.file_hash, sha256_file(self.multi_scene_mp4))
            self.assertEqual(v_meta.file_hash, compute_file_hash(self.multi_scene_mp4))
            self.assertEqual(len(v_meta.file_hash), 64)
            self.assertEqual(v_meta.orientation, "landscape")
            self.assertFalse(v_meta.is_vfr)
            self.assertGreater(v_meta.duration_us, 8_000_000)
            self.assertEqual(v_meta.video_codec, "h264")
            self.assertEqual(v_meta.audio_codec, "aac")
            self.assertTrue(v_meta.metadata_json.get("has_audio"))

            # 2. Portrait photo probe
            p_meta = probe_asset_extended(proj.id, photo_asset)
            self.assertEqual(p_meta.media_type, "image")
            self.assertEqual(p_meta.file_hash, sha256_file(self.photo_port))
            self.assertEqual(p_meta.orientation, "portrait")
            self.assertEqual(p_meta.width, 360)
            self.assertEqual(p_meta.height, 640)
            self.assertEqual(p_meta.duration_us, 4_000_000)

            # 3. Simulated VFR + 90-degree rotation metadata
            fake_ffprobe = {
                "format": {"duration": "12.5", "format_name": "mov,mp4", "size": "123456", "tags": {"creation_time": "2026-12-06T10:00:00Z"}},
                "streams": [
                    {
                        "codec_type": "video",
                        "codec_name": "hevc",
                        "width": 1920,
                        "height": 1080,
                        "r_frame_rate": "60/1",
                        "avg_frame_rate": "29.97/1",
                        "time_base": "1/90000",
                        "start_pts": 1800,
                        "side_data_list": [{"rotation": -90}],
                    }
                ],
            }
            with mock.patch("media.probe._probe_video_ffprobe", return_value=(fake_ffprobe, None)):
                vfr_meta = probe_asset_extended(proj.id, vid_asset)
            self.assertTrue(vfr_meta.is_vfr)
            self.assertEqual(vfr_meta.rotation, 270)
            self.assertEqual(vfr_meta.width, 1080)
            self.assertEqual(vfr_meta.height, 1920)
            self.assertEqual(vfr_meta.orientation, "portrait")
            self.assertEqual(vfr_meta.time_base, "1/90000")
            self.assertEqual(vfr_meta.start_pts, 1800)

    def test_scene_detection_hard_cut_fade_ramp_merge_and_manual_ops(self) -> None:
        with isolated_project("QA_SceneDetect") as (proj, _pdir, _extras):
            multi_asset = add_local_asset_to_project(proj, self.multi_scene_mp4)
            ramp_asset = add_local_asset_to_project(proj, self.exposure_ramp_mp4)
            flash_asset = add_local_asset_to_project(proj, self.short_flash_mp4)

            # 1. Hard cut + fade-to-black -> >= 3 segments covering 0..duration gap-free
            multi_meta = probe_asset_extended(proj.id, multi_asset)
            segs = detect_scenes_for_asset(proj.id, multi_asset, meta=multi_meta)
            self.assertGreaterEqual(len(segs), 3, f"Expected >=3 scenes on multi_scene video, got {len(segs)}")
            self.assertEqual(segs[0].source_start_us, 0)
            self.assertEqual(segs[-1].source_end_us, multi_meta.duration_us)
            for a, b in zip(segs, segs[1:]):
                self.assertEqual(a.source_end_us, b.source_start_us)

            # 2. Gentle exposure ramp must NOT over-split
            ramp_meta = probe_asset_extended(proj.id, ramp_asset)
            ramp_segs = detect_scenes_for_asset(proj.id, ramp_asset, meta=ramp_meta)
            self.assertEqual(len(ramp_segs), 1, f"Exposure ramp over-split into {len(ramp_segs)} segments")

            # 3. Short 0.5s flash merged under min_shot_sec=1.2
            flash_meta = probe_asset_extended(proj.id, flash_asset)
            flash_segs = detect_scenes_for_asset(proj.id, flash_asset, meta=flash_meta, min_shot_sec=1.2)
            self.assertGreaterEqual(len(flash_segs), 2)
            for s in flash_segs:
                dur_s = (s.source_end_us - s.source_start_us) / 1_000_000.0
                self.assertGreaterEqual(dur_s, 1.15, f"Short shot was not merged: {dur_s:.2f}s")

            # 4. Manual split_segment_at & merge_two_segments round-trip
            target = segs[0]
            mid = round((target.source_start + target.source_end) * 0.5, 3)
            left, right = split_segment_at(target, mid)
            self.assertEqual(left.source_start_us, target.source_start_us)
            self.assertEqual(left.source_end_us, right.source_start_us)
            self.assertEqual(right.source_end_us, target.source_end_us)
            self.assertEqual(left.end_pts, right.start_pts)

            with self.assertRaises(ValueError):
                split_segment_at(target, target.source_start)

            merged = merge_two_segments(left, right)
            self.assertEqual(merged.source_start_us, target.source_start_us)
            self.assertEqual(merged.source_end_us, target.source_end_us)
            self.assertEqual(merged.start_pts, target.start_pts)
            self.assertEqual(merged.end_pts, target.end_pts)

            # Cross-asset merge must fail
            other_seg = ramp_segs[0]
            with self.assertRaises(ValueError):
                merge_two_segments(left, other_seg)

    def test_extract_adaptive_keyframes_and_dct_phash(self) -> None:
        with isolated_project("QA_Keyframes") as (proj, _pdir, _extras):
            vid_asset = add_local_asset_to_project(proj, self.multi_scene_mp4)
            photo_asset = add_local_asset_to_project(proj, self.photo_land)

            # Construct short (2.5s), medium (6.0s), and simulated long (9.0s high-motion) segments
            short_seg = SceneSegment(
                segment_id="seg_short",
                project_id=proj.id,
                asset_id=vid_asset.id,
                asset_name=vid_asset.name,
                source_start_us=0,
                source_end_us=sec_to_us(2.5),
                source_start=0.0,
                source_end=2.5,
            )
            med_seg = SceneSegment(
                segment_id="seg_med",
                project_id=proj.id,
                asset_id=vid_asset.id,
                asset_name=vid_asset.name,
                source_start_us=sec_to_us(2.5),
                source_end_us=sec_to_us(8.5),
                source_start=2.5,
                source_end=8.5,
                motion_intensity=0.45,  # high motion >= 0.35 -> 3 adaptive frames
            )

            kf_map = extract_adaptive_keyframes(proj.id, vid_asset, [short_seg, med_seg])
            self.assertEqual(len(kf_map["seg_short"]), 1)
            self.assertEqual(len(kf_map["seg_med"]), 3)
            self.assertEqual(len(short_seg.keyframe_paths), 1)
            self.assertEqual(len(med_seg.keyframe_paths), 3)
            for fa in kf_map["seg_short"] + kf_map["seg_med"]:
                p = Path(fa.image_path)
                self.assertTrue(p.is_file())
                with Image.open(p) as im:
                    self.assertLessEqual(im.width, 640)
                self.assertEqual(len(fa.phash), 16)
                int(fa.phash, 16)  # valid 64-bit hex

            # Photo keyframe extraction
            photo_segs = detect_scenes_for_asset(proj.id, photo_asset)
            self.assertEqual(len(photo_segs), 1)
            p_kf = extract_adaptive_keyframes(proj.id, photo_asset, photo_segs)
            self.assertEqual(len(p_kf[photo_segs[0].segment_id]), 1)

            # 64-bit DCT pHash similarity: near-duplicate high vs distinct scene low
            with Image.open(self.photo_land) as im_a, Image.open(self.photo_dup) as im_b, Image.open(self.photo_food) as im_c:
                h_a = compute_dct_phash(im_a)
                h_b = compute_dct_phash(im_b)
                h_c = compute_dct_phash(im_c)
            sim_dup = phash_similarity(h_a, h_b)
            sim_diff = phash_similarity(h_a, h_c)
            self.assertGreaterEqual(sim_dup, 0.85, f"Expected near-duplicate pHash sim >=0.85, got {sim_dup}")
            self.assertLess(sim_diff, sim_dup, f"Distinct image pHash ({sim_diff}) should be below duplicate ({sim_dup})")

    def test_segment_store_wal_crud_filtering_and_duplicate_project_isolation(self) -> None:
        with isolated_project("QA_StoreOrig") as (proj, _pdir, extras):
            asset_a = add_local_asset_to_project(proj, self.photo_land, creation_time="2026-12-06T08:00:00")
            asset_b = add_local_asset_to_project(proj, self.photo_food, creation_time="2026-12-06T12:00:00")
            store = SegmentStore(proj.id)

            # Verify SQLite WAL mode
            conn = sqlite3.connect(str(store.db_path))
            try:
                mode = conn.execute("PRAGMA journal_mode;").fetchone()[0]
            finally:
                conn.close()
            self.assertEqual(str(mode).lower(), "wal")

            meta_a = probe_asset_extended(proj.id, asset_a)
            store.upsert_asset_meta(meta_a)
            self.assertEqual(store.get_asset_meta(asset_a.id).file_hash, meta_a.file_hash)

            seg1 = SceneSegment(
                segment_id="seg_1",
                project_id=proj.id,
                asset_id=asset_a.id,
                asset_name=asset_a.name,
                capture_time="2026-12-06T08:00:00",
                source_start_us=0,
                source_end_us=4_000_000,
                source_start=0.0,
                source_end=4.0,
                keyframe_urls=[f"/api/projects/{proj.id}/inspection/keyframes/seg_1_f0.jpg"],
                scene_type="海边",
                subjects=["自然景物"],
                has_speech=False,
                review_status="KEEP",
                is_favorite=True,
                selection_order=1,
                score=HighlightScoreBreakdown(overall=88.5),
                quality=QualityMetrics(issues=[]),
                duplicate_group_id="dup_1",
            )
            seg2 = SceneSegment(
                segment_id="seg_2",
                project_id=proj.id,
                asset_id=asset_b.id,
                asset_name=asset_b.name,
                capture_time="2026-12-06T12:00:00",
                source_start_us=0,
                source_end_us=6_000_000,
                source_start=0.0,
                source_end=6.0,
                keyframe_urls=[f"/api/projects/{proj.id}/inspection/keyframes/seg_2_f0.jpg"],
                scene_type="餐厅",
                subjects=["食物", "人物"],
                has_speech=True,
                review_status="MAYBE",
                is_favorite=False,
                selection_order=0,
                score=HighlightScoreBreakdown(overall=65.0),
                quality=QualityMetrics(issues=["blur"]),
            )
            store.upsert_segments([seg1, seg2])
            store.replace_duplicate_groups([
                DuplicateGroup(duplicate_group_id="dup_1", project_id=proj.id, segment_ids=["seg_1"], similarity=0.9)
            ])
            store.add_feedback(
                ReviewFeedbackRecord(
                    feedback_id="fb_001",
                    project_id=proj.id,
                    segment_id="seg_1",
                    action="KEEP",
                    previous_status="UNREVIEWED",
                    new_status="KEEP",
                    original_score=88.5,
                )
            )
            store.set_meta("vlog_mode", "travel")
            self.assertEqual(store.get_meta("vlog_mode"), "travel")

            # Filtering assertions
            self.assertEqual([s.segment_id for s in store.list_segments(review_status="KEEP")], ["seg_1"])
            self.assertEqual([s.segment_id for s in store.list_segments(scene_type="餐厅")], ["seg_2"])
            self.assertEqual([s.segment_id for s in store.list_segments(subject="食物")], ["seg_2"])
            self.assertEqual([s.segment_id for s in store.list_segments(has_speech=True)], ["seg_2"])
            self.assertEqual([s.segment_id for s in store.list_segments(min_score=80.0)], ["seg_1"])
            self.assertEqual([s.segment_id for s in store.list_segments(only_issues=True)], ["seg_2"])
            self.assertEqual([s.segment_id for s in store.list_segments(only_duplicates=True)], ["seg_1"])
            self.assertEqual([s.segment_id for s in store.list_segments(only_favorites=True)], ["seg_1"])

            # Sorting assertions
            self.assertEqual(
                [s.segment_id for s in store.list_segments(sort_by="overall_score", sort_desc=True)],
                ["seg_1", "seg_2"],
            )
            self.assertEqual(
                [s.segment_id for s in store.list_segments(sort_by="selection_order")],
                ["seg_2", "seg_1"],
            )
            self.assertEqual(
                [s.segment_id for s in store.list_segments(sort_by="capture_time")],
                ["seg_1", "seg_2"],
            )

            # duplicate_project SQLite clone isolation
            cloned_proj = duplicate_project(proj.id, new_name="QA_StoreClone")
            extras.append(cloned_proj.id)
            clone_store = SegmentStore(cloned_proj.id)
            cloned_segs = clone_store.list_segments(sort_by="capture_time")
            self.assertEqual(len(cloned_segs), 2)
            for cs in cloned_segs:
                self.assertEqual(cs.project_id, cloned_proj.id)
                self.assertTrue(all(f"/api/projects/{cloned_proj.id}/" in u for u in cs.keyframe_urls))

            # Mutate clone -> original must remain untouched
            cloned_segs[0].review_status = "REJECT"
            clone_store.upsert_segment(cloned_segs[0])
            self.assertEqual(clone_store.get_segment("seg_1").review_status, "REJECT")
            self.assertEqual(store.get_segment("seg_1").review_status, "KEEP")


if __name__ == "__main__":
    unittest.main()
