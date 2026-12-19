"""Place speech on selected timeline cuts without captioning other uses of the assets."""
import re
from collections import defaultdict
from dataclasses import dataclass
from hashlib import sha256
from typing import Callable

from models import MediaAsset, ProjectState, SubtitleSegment, TimelineClip
from services.storage import map_subtitles_to_timeline, mutate_sequence, source_offset_to_timeline_offset
from services.tasks import TaskCancelledError


def _prefix(clip: TimelineClip) -> str:
    return "sub_asr_" + sha256(clip.id.encode()).hexdigest()[:16] + "_"


def _caption_id(clip: TimelineClip, caption: SubtitleSegment) -> str:
    # The editor assigns new IDs on copy/split. A changed body under the old
    # ID signals a manual edit, so re-running recognition must not replace it.
    body = caption.model_dump_json(exclude={"id"}, exclude_none=True)
    return _prefix(clip) + sha256(body.encode()).hexdigest()[:20]


@dataclass
class ClipTarget:
    clip: TimelineClip
    asset: MediaAsset
    previous: list[SubtitleSegment]

    @property
    def source_key(self) -> tuple:
        return self.asset.id, self.asset.source_path, self.clip.source_start, self.clip.source_end


def clip_targets(
    project: ProjectState,
    clip_ids: list[str],
    *,
    clear_existing: bool = False,
) -> tuple[dict[str, ClipTarget], dict[str, str]]:
    """Index once per snapshot. A protected caption on one cut must not block the others."""
    if project.track_muted.get("T") or project.track_locks.get("T"):
        raise ValueError("请先显示并解锁字幕轨")
    clips = {c.id: c for c in project.clips}
    assets = {a.id: a for a in project.assets}
    grouped = {m.id for g in project.timeline_groups for m in g.members if m.kind == "sub"}
    by_prefix = defaultdict(list)
    for sub in project.subtitles:
        if sub.id.startswith("sub_asr_"):
            by_prefix[sub.id.rpartition("_")[0] + "_"].append(sub)
    targets, skipped = {}, {}
    for cid in dict.fromkeys(clip_ids):
        clip = clips.get(cid)
        if not clip or clip.disabled or clip.is_compound or clip.source_end <= clip.source_start:
            skipped[cid] = "请选择一个可用的普通视频片段"
            continue
        asset = assets.get(clip.asset_id)
        previous = by_prefix[_prefix(clip)]
        if not asset or asset.media_type != "video" or not asset.has_audio:
            skipped[cid] = "该片段没有可识别的音轨"
        elif any(project.track_locks.get(f"T{s.track_index + 1}") for s in previous):
            skipped[cid] = "该片段的识别字幕已锁定，请先解锁字幕轨"
        elif not clear_existing and any(s.id in grouped or s.id != _caption_id(clip, s) for s in previous):
            skipped[cid] = "该片段的识别字幕已编辑或组合，已保留原字幕。请先处理旧字幕再重新识别"
        else:
            targets[cid] = ClipTarget(clip, asset, previous)
    if not targets:
        raise ValueError(next(iter(skipped.values()), "请选择要识别的视频片段"))
    return targets, skipped


def _map_captions(clip: TimelineClip, subs: list[SubtitleSegment]) -> list[SubtitleSegment]:
    def timeline(t: float) -> float:
        offset = source_offset_to_timeline_offset(clip, t - clip.source_start)
        return round(clip.timeline_start + offset, 4)

    result = []
    for sub in subs:
        if sub.deleted or sub.is_silence or not sub.text.strip():
            continue
        start, end = timeline(sub.source_start), timeline(sub.source_end)
        if end - start < .06:
            continue
        words = []
        for word in sub.words:
            ws, we = max(start, timeline(word.start)), min(end, timeline(word.end))
            if we > ws and not word.deleted:
                words.append(word.model_copy(update={"start": ws, "end": we}))
        # Independent subtitles and their word times use timeline coordinates.
        # An asset_id here would also leak the partial transcript into source search.
        result.append(SubtitleSegment(
            id=sub.id, text=sub.text, words=words, source_start=start, source_end=end,
            timeline_start=start, timeline_end=end,
        ))
    return result


def _old_asr_artifact(previous: list[SubtitleSegment]) -> bool:
    """Match old prompt fragments and stock credits, sometimes split across caption rows."""
    compact = re.sub(r"[^\w]", "", "".join(s.text for s in previous)).lower()
    if len(compact) < 5:
        return False
    if compact == "优优独播剧场yoyotelevisionseriesexclusive":
        return True
    template = "以下是日常vlog口播记录请使用规范简体中文标点常用专有名词action5prodlogmvlogrec709"
    return compact in template and (
        "规范简" in compact or "简体中文标点" in compact or "词action5" in compact
        or "action5prodlog" in compact or "vlogrec70" in compact
    )


def commit_clip_captions(original: ProjectState, targets: dict[str, ClipTarget],
                         results: dict[str, list[SubtitleSegment]], skipped: dict[str, str],
                         cancel_check: Callable[[], bool] | None = None,
                         *, clear_existing: bool = False, clear_scope: str = "clips",
                         added_out: list[str] | None = None) -> int:
    """Commit all spoken cuts together, rechecking the latest version of the submitted sequence."""
    # An explicit re-run can clear untouched prompt echoes on clips now found to
    # be silent. Never remove normal dialogue just because this pass heard nothing.
    echoes = {cid for cid, target in targets.items() if cid not in results and cid not in skipped
              and _old_asr_artifact(target.previous)}
    if not results and not echoes and not clear_existing:
        return 0

    def apply(current: ProjectState):
        live, invalid = clip_targets(current, [*results, *echoes] if (results or echoes) else list(targets),
                                     clear_existing=clear_existing)
        skipped.update(invalid)
        pending = []
        replaced = set()
        if clear_existing:
            if clear_scope == "timeline":
                for s in current.subtitles:
                    if not current.track_locks.get(f"T{s.track_index + 1}"):
                        replaced.add(s.id)
            else:
                # Clear unlocked subtitles belonging to target clips or overlapping selected clip spans
                clip_spans = [
                    (
                        t.clip.timeline_start,
                        t.clip.timeline_start + source_offset_to_timeline_offset(
                            t.clip, t.clip.source_end - t.clip.source_start
                        ),
                    )
                    for t in live.values()
                ]
                mapped_all = map_subtitles_to_timeline(current)
                for m in mapped_all:
                    if current.track_locks.get(f"T{m['track_index'] + 1}"):
                        continue
                    if any(m["end"] > cs and m["start"] < ce for cs, ce in clip_spans):
                        replaced.add(m["id"])
        for cid, target in live.items():
            if target.source_key != targets[cid].source_key:
                skipped[cid] = "识别期间片段已裁剪或更换素材，请重新识别"
            elif not clear_existing and target.previous != targets[cid].previous:
                skipped[cid] = "识别期间字幕已更改，已保留最新编辑，请重新识别"
            elif cid in echoes:
                replaced.update(s.id for s in target.previous)
            elif cid in results:
                # Use current positions and speed curves, even after a move during recognition.
                captions = _map_captions(target.clip, results[cid])
                if captions:
                    pending.append((target, captions))
        # Map existing source and standalone captions only once. New cuts are placed in
        # chronological order, so the last end on each track covers all earlier additions.
        occupied = map_subtitles_to_timeline(current)
        writable = [i for i in range(6) if not current.track_locks.get(f"T{i+1}")
                    and not current.track_muted.get(f"T{i+1}")]
        ends = [0.] * 6
        added = []
        for target, captions in sorted(pending, key=lambda item: item[1][0].source_start):
            old_ids = {s.id for s in target.previous}
            start = round(captions[0].source_start, 3)
            end = round(max(c.source_end for c in captions), 3)
            busy = {s["track_index"] for s in occupied
                    if s["end"] > start and s["start"] < end and s["id"] not in old_ids
                    and s["id"] not in replaced}
            track = next((i for i in writable if i not in busy and ends[i] <= start), None)
            if track is None:
                skipped[target.clip.id] = "当前时段没有可写的空闲字幕轨，请先解锁或腾出一条字幕轨"
                continue
            for caption in captions:
                caption.track_index = track
                caption.id = _caption_id(target.clip, caption)
            ends[track] = end
            current.subtitle_track_count = max(current.subtitle_track_count, track + 1)
            replaced.update(old_ids)
            added.extend(captions)
        if cancel_check and cancel_check():
            raise TaskCancelledError("任务已取消")
        if not added and results and all(cid in skipped for cid in results):
            raise ValueError(next(skipped[cid] for cid in results))
        current.subtitles = [s for s in current.subtitles if s.id not in replaced] + added
        if added:
            current.subtitle_style.enabled = True
        if added_out is not None:
            added_out.extend(s.id for s in added)
        return len(added)

    _, count = mutate_sequence(original.id, original.active_sequence_id, apply)
    return count
