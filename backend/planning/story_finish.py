"""Choose non-destructive color and a music bed for a reviewed story edit."""
import hashlib
import re
import uuid
from pathlib import Path

from config import LUTS_DIR
from models import BgmClip, ColorSettings

ACTION_LUT = "DJI OSMO Action 5 Pro D-Log M to Rec.709 V1.cube"
ACTION_SHA256 = "b18162854ab47702068410c33afa98a8cb6eef159fc5a04ce0e65fad0fd8947e"


def official_lut_available():
    try:
        return hashlib.sha256((LUTS_DIR / ACTION_LUT).read_bytes()).hexdigest() == ACTION_SHA256
    except OSError:
        return False


def _action5(asset):
    return asset.media_type == "video" and (
        asset.device_type == "dji_action5_log"
        or re.search(r"action[ _-]*5(?!\d)", asset.device_label + " " + asset.name, re.I)
        or any(re.fullmatch(r"(?:大疆|dji|osmo)?[ _-]*action[ _-]*5(?:[ _-]*pro)?", part, re.I)
               for part in Path(asset.source_path).parts)
    )


def clip_color(project, asset, start, end, action_lut):
    if action_lut and _action5(asset) and official_lut_available():
        return ColorSettings(lut_id=ACTION_LUT, lut_enabled=True,
                             lut_intensity=1.0 if asset.bit_depth >= 10 else 0.35)
    # Prefer a deliberate grade over the device default only for the same source interval.
    matches = [(min(end,c.source_end)-max(start,c.source_start), c)
               for c in project.clips if c.asset_id == asset.id and c.track == "V1" and c.color.lut_id]
    overlap, source = max(matches, key=lambda pair: pair[0], default=(0, None))
    if overlap > 0:
        return source.color.model_copy(deep=True)
    lut_id = asset.default_lut_id or project.device_lut_rules.get(asset.device_type)
    return ColorSettings(lut_id=lut_id, lut_enabled=bool(lut_id))


def choose_finish(project, segments, clips, duration, req, settings, warnings):
    from routers.music import list_music
    assets = {a.id:a for a in project.assets}
    action = [assets[key] for key in dict.fromkeys(c.asset_id for c in clips) if _action5(assets[key])]
    settings.update(action_lut=req.action_lut, music_id=req.music_id)
    if action and req.action_lut:
        if official_lut_available():
            settings["official_lut"] = ACTION_LUT
            if any(a.bit_depth < 10 for a in action):
                warnings.append("8-bit Action 5 片段使用 35% 官方 LUT，降低夜景暗部过重的风险。")
        else:
            warnings.append("未找到匹配的 Action 5 Pro 官方 LUT，暂时沿用原调色。")
    if req.music_id == "none":
        return
    songs = [s for s in list_music() if s["duration"] >= 5 and req.music_id in ("auto", s["id"])]
    if not songs:
        if req.music_id != "auto":
            raise ValueError("指定的音乐已不可用，请重新选曲。")
        warnings.append("本地曲库没有可用音乐，保留现场声。可导入配乐后重新生成。")
        return
    motion = sum(s.motion_intensity for s in segments)/len(segments)
    speech = sum(s.has_speech for s in segments)/len(segments)
    bpm = round(84 + 48*motion + (14 if req.transition_style=="rhythmic" else 0) - 12*speech)
    def cost(song):
        short = max(0, duration-song["duration"])/max(1, duration)
        return (abs((song.get("bpm") or bpm+18)-bpm) + short*60, song["id"])
    song = min(songs, key=cost)
    settings["music"] = {k:song.get(k) for k in ("id","name","duration","bpm","audio_url")}
    settings["music"].update(target_bpm=bpm, volume=0.13 if speech>0.2 else 0.23)


def music_bed(settings, duration):
    from routers.music import _read
    music = settings.get("music")
    if not music:
        return []
    # Resolve the library ID again. Never open a supplied plan's arbitrary file path.
    song = _read(str(music.get("id","")))
    if not song or song["duration"] < 5:
        raise ValueError("预览中的音乐已不可用，请重新生成粗剪方案。")
    volume = min(0.4, max(0.0, float(music["volume"])))
    length = min(song["duration"], duration)
    return [BgmClip(id=f"bgm_{uuid.uuid4().hex[:8]}", name=song["name"],
                    audio_url=song["audio_url"], file_path=song["file_path"],
                    duration=song["duration"], source_end=length, loop=length < duration,
                    volume=volume, ducking_enabled=True, ducking_volume=volume*0.38,
                    fade_in=0.65, fade_out=2.2)]
