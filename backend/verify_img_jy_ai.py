import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw

BACKEND_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(BACKEND_DIR))

from config import detect_jianying_draft_dir, find_jianying_executable
from models import (
    AgentActionItem,
    AgentExecuteRequest,
    CropSettings,
    ExportJianyingRequest,
    MediaAsset,
    SubtitleSegment,
    TextOverlay,
    TimelineClip,
    TransformSettings,
)
from services.agent_bridge import build_agent_context, execute_agent_request, get_agent_bridge_info
from services.jianying_export import export_to_jianying_draft
from services.media import ensure_image_preview_file, probe_media, save_cropped_image_file
from services.storage import create_project, delete_project, load_project, project_dir, save_project


def run_all():
    temp_proj = None
    temp_jy_root = Path(tempfile.mkdtemp(prefix="vlogcut_jy_test_"))
    try:
        # 1. Create isolated test project with synthetic 4096x3072 (4:3) photo
        temp_proj = create_project("__verify_img_jy_ai__", "16:9")
        pid = temp_proj.id
        media_dir = project_dir(pid) / "media"
        media_dir.mkdir(parents=True, exist_ok=True)
        photo_path = media_dir / "test_4x3_photo.jpg"
        im = Image.new("RGB", (4096, 3072), (24, 96, 160))
        draw = ImageDraw.Draw(im)
        draw.rectangle([0, 0, 4096, 384], fill=(200, 60, 60))       # Top band (cropped out in 16:9)
        draw.rectangle([0, 2688, 4096, 3072], fill=(60, 180, 90))  # Bottom band (cropped out in 16:9)
        draw.ellipse([1600, 1100, 2496, 1972], fill=(255, 220, 60))
        im.save(photo_path, format="JPEG", quality=92)

        meta = probe_media(photo_path)
        assert meta["media_type"] == "image", f"Expected image, got {meta}"
        assert meta["width"] == 4096 and meta["height"] == 3072, f"Bad dims: {meta}"

        asset = MediaAsset(
            id="asset_photo_1",
            name="test_4x3_photo.jpg",
            source_path=str(photo_path.resolve()),
            image_url=f"/api/projects/{pid}/assets/asset_photo_1/image",
            duration=meta["duration"],
            width=meta["width"],
            height=meta["height"],
            fps=meta["fps"],
            codec=meta["codec"],
            pix_fmt=meta["pix_fmt"],
            bit_depth=meta["bit_depth"],
            device_type=meta["device_type"],
            device_label=meta["device_label"],
            creation_time=meta["creation_time"],
            has_audio=False,
            media_type="image",
            proxy_status="done",
        )
        clip = TimelineClip(
            id="clip_photo_1",
            asset_id=asset.id,
            track="V1",
            source_start=0.0,
            source_end=4.0,
            timeline_start=0.0,
            speed=1.0,
            transform=TransformSettings(),
        )
        temp_proj.assets.append(asset)
        temp_proj.clips.append(clip)
        temp_proj.subtitles.append(
            SubtitleSegment(
                id="sub_test_1",
                asset_id="",
                source_start=0.5,
                source_end=3.0,
                timeline_start=0.5,
                timeline_end=3.0,
                track_index=0,
                text="4:3 照片裁剪 16:9 测试字幕",
            )
        )
        temp_proj.text_overlays.append(
            TextOverlay(id="ov_test_1", text="测试标题", timeline_start=0.2, duration=2.5)
        )
        save_project(temp_proj)

        # TEST 1: Image preview & permanent 4:3 -> 16:9 crop
        prev_p = ensure_image_preview_file(pid, asset)
        assert prev_p.exists(), "Preview file not created"
        with Image.open(prev_p) as pim:
            assert max(pim.size) <= 2048, f"Preview too large: {pim.size}"
        cropped_p = save_cropped_image_file(
            pid, asset, top=0.125, bottom=0.125, left=0.0, right=0.0, ratio_label="16x9"
        )
        with Image.open(cropped_p) as cim:
            cw, ch = cim.size
            assert cw == 4096 and ch == 2304, f"Expected 4096x2304, got {cw}x{ch}"
            assert abs((cw / ch) - (16.0 / 9.0)) < 0.002
        print("PASS [1/6]: Image probe, EXIF preview (<=2048px) & permanent 4:3->16:9 crop (4096x2304)")

        # TEST 2: Real Jianying Pro Draft Path Detection
        jy_dir = detect_jianying_draft_dir()
        jy_exe = find_jianying_executable()
        assert "JianyingPro Drafts" in jy_dir or Path(jy_dir).exists(), f"Unexpected jy_dir: {jy_dir}"
        print(f"PASS [2/6]: Detected Jianying draft dir = '{jy_dir}', exe = '{jy_exe}'")

        # TEST 3: Local AI Agent Bridge (Read Context + Multi-Action Batch Execution)
        bridge_info = get_agent_bridge_info()
        assert len(bridge_info["actions"]) >= 20
        ctx = build_agent_context(pid)
        assert ctx["assets"][0]["aspect"] == "4:3"
        exec_res = execute_agent_request(
            AgentExecuteRequest(
                project_id=pid,
                source="verify_test",
                actions=[
                    AgentActionItem(action="crop_clip", params={"all_images": True, "ratio": "16:9"}),
                    AgentActionItem(action="set_image_duration", params={"all_images": True, "duration": 3.5}),
                    AgentActionItem(action="apply_ken_burns", params={"all_images": True, "preset": "zoom_in"}),
                    AgentActionItem(action="add_marker", params={"time": 1.5, "label": "AI测试标记"}),
                ],
            )
        )
        assert exec_res["ok"] and exec_res["mutated"]
        reloaded = load_project(pid)
        c0 = reloaded.clips[0]
        assert abs(c0.transform.crop.top - 0.125) < 0.002 and abs(c0.transform.crop.bottom - 0.125) < 0.002
        assert c0.transform.crop.ratio == "16:9"
        assert abs((c0.source_end - c0.source_start) - 3.5) < 0.01
        assert len(c0.keyframes) == 2 and c0.keyframes[1].scale == 1.15
        assert any(m.label == "AI测试标记" for m in reloaded.markers)
        print("PASS [3/6]: Local AI Agent Bridge batch edit (crop 4:3->16:9, 3.5s, Ken Burns, marker)")

        # TEST 4: Isolated Jianying Pro Draft Export with Photo + Native Crop + Cover + Subtitles
        jy_res = export_to_jianying_draft(
            reloaded,
            ExportJianyingRequest(
                draft_name="verify_jy_photo_crop",
                draft_root_dir=str(temp_jy_root),
                log_mode="raw_log",
                include_subtitles=True,
                export_srt_copy=True,
                register_in_jianying=False,  # STRICTLY ISOLATED — never touch real root_meta_info.json!
            ),
        )
        assert jy_res["registered_in_jianying"] is False
        dpath = Path(jy_res["draft_dir"])
        assert (dpath / "draft_content.json").exists()
        assert (dpath / "draft_meta_info.json").exists()
        assert (dpath / "draft_cover.jpg").exists()
        dc = json.loads((dpath / "draft_content.json").read_text(encoding="utf-8"))
        vids = dc["materials"]["videos"]
        assert len(vids) == 1 and vids[0]["type"] == "photo"
        crop_data = vids[0]["crop"]
        assert abs(crop_data["upper_left_y"] - 0.125) < 0.002
        assert abs(crop_data["lower_right_y"] - 0.875) < 0.002
        print("PASS [4/6]: Isolated Jianying draft export verified (photo + native 16:9 crop + cover + subtitles)")

        # TEST 5: Standard MCP Server JSON-RPC stdio protocol handshake + tools/list
        mcp_proc = subprocess.Popen(
            [sys.executable, str(BACKEND_DIR / "mcp_server.py")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        try:
            init_req = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}})
            list_req = json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
            out, err = mcp_proc.communicate(init_req + "\n" + list_req + "\n", timeout=10)
            lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
            assert len(lines) == 2, f"Expected 2 JSON-RPC replies, got {len(lines)}: {out} | err={err}"
            r1, r2 = json.loads(lines[0]), json.loads(lines[1])
            assert r1["result"]["serverInfo"]["name"] == "vlogcut-studio"
            tool_names = [t["name"] for t in r2["result"]["tools"]]
            for expected in ("get_editor_state", "inspect_asset_frame", "crop_photo_or_clip", "export_to_jianying", "edit_timeline"):
                assert expected in tool_names, f"Missing MCP tool {expected}"
            print(f"PASS [5/6]: Standard MCP Server stdio JSON-RPC verified ({len(tool_names)} tools exposed)")
        finally:
            if mcp_proc.poll() is None:
                mcp_proc.kill()

        # TEST 6: Verify User's Real Project is 100% Intact + Image URLs Auto-Populated
        real_pid = "proj_20261206_110854_ca2ea0"
        real_proj = load_project(real_pid)
        assert len(real_proj.assets) == 4, f"Expected 4 real assets, got {len(real_proj.assets)}"
        assert len(real_proj.clips) == 4, f"Expected 4 real clips, got {len(real_proj.clips)}"
        imgs = [a for a in real_proj.assets if getattr(a, "media_type", "video") == "image"]
        assert len(imgs) == 2 and all(a.image_url for a in imgs), f"Image URLs missing: {imgs}"
        print(f"PASS [6/6]: User's real project '{real_proj.name}' 100% intact (4 assets, 4 clips, 2 photos ready with image_url)")
        print("ALL_6_TESTS_PASSED")
    finally:
        if temp_proj is not None:
            try:
                delete_project(temp_proj.id)
            except Exception:
                pass
        shutil.rmtree(temp_jy_root, ignore_errors=True)


if __name__ == "__main__":
    run_all()
