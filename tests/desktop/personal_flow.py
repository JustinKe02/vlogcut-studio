"""Exercise the production frontend, services, queue and encoders with disposable media.

Build the frontend first, then run python -m tests.desktop.personal_flow.
VLOGCUT_FLOW_ARTIFACTS may point to a directory for screenshots of this fixture.
"""
import socket
import shutil
import subprocess
import threading
import time
from pathlib import Path

import av
import numpy as np
import uvicorn

from tests.helpers import (
    REPO_ROOT, add_local_asset_to_project, generate_photo_png, generate_smooth_pan_video,
    isolated_project, save_project, write_wav_pcm16,
)


def run():
    import config
    root = config.PROJECTS_DIR.parent
    assert root.name.startswith("vlogcut-qa-") and not root.is_relative_to(REPO_ROOT/"projects")
    config.BASE_DIR = root
    config.LUTS_DIR = root/"luts"
    config.MODELS_DIR = root/"models"
    for directory in (config.LUTS_DIR,config.MODELS_DIR):
        directory.mkdir(exist_ok=True)
    # Freeze a single compiled bundle, including lazy chunks, across the reload.
    shutil.copytree(REPO_ROOT/"frontend"/"dist",root/"frontend"/"dist")
    from services import lut_manager, presets
    lut_manager.LUTS_DIR = config.LUTS_DIR
    presets.save_user_presets({"strict_offline":True})
    import main
    from models import BgmClip
    from services.storage import load_project
    from services.media import generate_proxy_and_assets

    assert main.PROJECTS_DIR == config.PROJECTS_DIR
    assert main._frontend_dist.is_relative_to(root)
    with isolated_project(name="海边一日") as (p,d,_), socket.socket() as sock:
        p.fps = 30
        media = [
            generate_photo_png(d/"media"/"清晨.png","beach",960,540),
            generate_smooth_pan_video(d/"media"/"街角.mp4",duration=2,fps=30,width=640,height=360),
            generate_photo_png(d/"media"/"林间.png","forest",960,540),
        ]
        for i,src in enumerate(media):
            asset = add_local_asset_to_project(p,src)
            generate_proxy_and_assets(p.id,asset)
            p.clips[i].source_end=2
            p.clips[i].timeline_start=2*i
        sr = 48000
        t = np.arange(sr*2)/sr
        path = write_wav_pcm16(d/"audio"/"loop.wav",.24*np.sin(t*440*2*np.pi)*np.sin(2*np.pi*t)**2,sr)
        p.bgm_clips=[BgmClip(id="beat",name="律动",file_path=str(path),
            audio_url=f"/api/projects/{p.id}/files/audio/loop.wav",duration=2,source_end=2,
            beat_markers=[0,.5,1,1.5],loop=True,ducking_enabled=False)]
        save_project(p)
        sock.bind(("127.0.0.1",0))
        origin = f"http://127.0.0.1:{sock.getsockname()[1]}"
        server = uvicorn.Server(uvicorn.Config(main.app,log_level="warning",timeout_graceful_shutdown=3))
        worker = threading.Thread(target=server.run,kwargs={"sockets":[sock]},daemon=True)
        worker.start()
        try:
            deadline=time.monotonic()+25
            while not server.started:
                if not worker.is_alive() or time.monotonic()>deadline:
                    raise RuntimeError("QA server failed to start")
                time.sleep(.05)
            subprocess.run(["node","frontend/tests/personalFlow.browser.mjs",origin,p.id],
                           cwd=REPO_ROOT,timeout=185,check=True)
        finally:
            server.should_exit=True
            worker.join(10)
        assert not worker.is_alive()
        fresh = load_project(p.id)
        assert len(fresh.clips)==3 and [c.transition_in.type for c in fresh.clips[1:]]==["slideup"]*2
        assert fresh.effect_clips[0].effect_type == "spotlight"
        assert fresh.subtitles[0].secondary_text == "A new day"
        files = list((d/"exports").glob("*.mp4"))
        assert len(files)==3,files
        assert [s.aspect_ratio for s in fresh.sequences]==['16:9','1:1','4:5']
        assert fresh.aspect_ratio=='1:1'
        assert fresh.sequences[2].subtitle_style.pos_y==.78
        assert fresh.sequences[2].clips[0].transform.fit_mode=='cover'
        by_size={}
        for path in files:
            with av.open(str(path)) as movie:
                video=movie.streams.video[0]
                by_size[(video.width,video.height)]=path
                if video.width==480:
                    assert sum(1 for _ in movie.decode(video=0))==150
                    assert movie.streams.audio[0].rate==48000
        assert set(by_size)=={(1920,1080),(480,480),(480,600)}
        main_file=by_size[(1920,1080)]
        assert "A new day" in next((d/"exports").glob("*.vtt")).read_text("utf-8-sig")
        with av.open(str(main_file)) as movie:
            video = movie.streams.video[0]
            assert (video.width,video.height)==(1920,1080)
            assert movie.streams.audio[0].rate==48000
            count=0
            samples=[]
            for frame in movie.decode(video=0):
                if count in (15,75,135):
                    samples.append(frame.reformat(128,72,format="rgb24").to_ndarray().astype(float))
                count+=1
            assert count==150,count
            assert min(np.mean(abs(a-b)) for a,b in zip(samples,samples[1:]))>15
        with av.open(str(main_file)) as movie:
            audio=np.concatenate([f.to_ndarray()[0] for f in movie.decode(audio=0)])
            assert np.std(audio[4*sr:round(4.6*sr)])>.01
        assert not list((d/"exports").glob(".*"))
        print("PASS production bundle + API + saved draft + 3 versions + 450 decoded frames + looped audio")


if __name__ == "__main__":
    run()
