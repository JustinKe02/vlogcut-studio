"""
Manifest, Offline HTML Report, Excel-Friendly CSV, and README generator
for VlogCut Studio Selection Packages.

All artifacts are 100% offline, UTF-8 safe (with UTF-8-SIG BOM for CSV),
and use zero external CSS/JS CDNs.
"""
from __future__ import annotations

import csv
import html
import json
from pathlib import Path
from typing import Dict, List
from urllib.parse import quote

from inspection_schemas import SelectionManifest, SelectionManifestEntry

_ISSUE_LABELS: Dict[str, str] = {
    "blur": "画面偏糊",
    "overexposed": "过曝",
    "underexposed": "欠曝",
    "shaky": "抖动明显",
    "noisy": "画面噪点高",
    "noisy_audio": "音频底噪偏高",
    "clipping_audio": "音频爆音",
    "low_audio": "音量偏低",
    "dark": "画面偏暗",
    "duplicate": "重复镜头",
}

_COPY_MODE_LABELS: Dict[str, str] = {
    "reference_only": "仅引用清单（不复制大体积媒体）",
    "stream_copy": "无损快拷 / Stream Copy（推荐）",
    "standard_mp4": "剪映标准 CFR MP4（H.264/AAC）",
}

_ORDER_MODE_LABELS: Dict[str, str] = {
    "custom": "自定义精选顺序",
    "capture_time": "拍摄时间先后顺序",
    "score": "AI 综合评分从高到低",
}


def _fmt_timecode(sec: float) -> str:
    sec = max(0.0, float(sec))
    total_ms = int(round(sec * 1000))
    ms = total_ms % 1000
    total_s = total_ms // 1000
    s = total_s % 60
    m = (total_s // 60) % 60
    h = total_s // 3600
    if h > 0:
        return f"{h:02d}:{m:02d}:{s:02d}.{ms // 100}"
    return f"{m:02d}:{s:02d}.{ms // 100}"


def _fmt_duration_human(sec: float) -> str:
    sec = max(0.0, float(sec))
    if sec < 60.0:
        return f"{sec:.1f} 秒"
    m = int(sec // 60)
    rem = sec - m * 60
    if m < 60:
        return f"{m} 分 {rem:.1f} 秒"
    h = m // 60
    m = m % 60
    return f"{h} 小时 {m} 分 {rem:.0f} 秒"


def _rel_href(rel_path: str) -> str:
    norm = rel_path.replace("\\", "/").lstrip("/")
    return "/".join(quote(part, safe="-_.~") for part in norm.split("/"))


def _score_color(score: float) -> str:
    if score >= 80:
        return "#34d399"
    if score >= 60:
        return "#38bdf8"
    if score >= 40:
        return "#fbbf24"
    return "#f87171"


def _render_entry_card(entry: SelectionManifestEntry) -> str:
    status_cls = "status-keep" if entry.review_status == "KEEP" else "status-maybe"
    status_txt = "精选 KEEP" if entry.review_status == "KEEP" else "待定 MAYBE"
    media_txt = "照片" if entry.media_type == "image" else "视频"
    media_cls = "badge-photo" if entry.media_type == "image" else "badge-video"
    fav_badge = '<span class="badge badge-fav">★ 收藏</span>' if entry.is_favorite else ""

    dur = max(0.0, float(entry.source_end) - float(entry.source_start))
    time_range = (
        f"{_fmt_timecode(entry.source_start)} - {_fmt_timecode(entry.source_end)} ({dur:.2f}s)"
        if entry.media_type == "video"
        else "静态照片"
    )

    if entry.thumbnail_rel_path:
        thumb_src = html.escape(_rel_href(entry.thumbnail_rel_path), quote=True)
        thumb_html = (
            f'<img src="{thumb_src}" alt="{html.escape(entry.asset_name, quote=True)}" '
            f'loading="lazy" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'flex\';" />'
            f'<div class="thumb-fallback" style="display:none;">无缩略图</div>'
        )
    else:
        thumb_html = '<div class="thumb-fallback">无缩略图</div>'

    score_val = float(entry.ai_score)
    s_color = _score_color(score_val)

    dims = [
        ("画质", entry.score_breakdown.get("quality", 0.0)),
        ("内容", entry.score_breakdown.get("content", 0.0)),
        ("视觉", entry.score_breakdown.get("visual", 0.0)),
        ("音频", entry.score_breakdown.get("audio", 0.0)),
        ("剪辑", entry.score_breakdown.get("editing_fit", 0.0)),
    ]
    dim_bars_html = "".join(
        f'<div class="dim-row">'
        f'<span class="dim-label">{label}</span>'
        f'<div class="dim-track"><div class="dim-fill" style="width:{max(0.0, min(100.0, float(val))):.0f}%;"></div></div>'
        f'<span class="dim-val">{float(val):.0f}</span>'
        f"</div>"
        for label, val in dims
    )

    tags_html = "".join(
        f'<span class="tag-pill">{html.escape(t)}</span>' for t in (entry.tags or [])[:12]
    )
    issues_html = "".join(
        f'<span class="issue-pill">⚠ {html.escape(_ISSUE_LABELS.get(iss, iss))}</span>'
        for iss in (entry.quality_issues or [])
    )

    reasons_items = "".join(f"<li>{html.escape(r)}</li>" for r in (entry.reasons or [])[:6])
    reasons_html = f'<ul class="reason-list">{reasons_items}</ul>' if reasons_items else ""

    summary_html = (
        f'<p class="entry-summary">{html.escape(entry.summary)}</p>' if entry.summary else ""
    )

    exported_line = (
        f'<span class="meta-chip">📦 {html.escape(entry.exported_rel_path)}</span>'
        if entry.exported_rel_path
        else '<span class="meta-chip">🔗 仅引用原文件</span>'
    )
    audio_line = (
        f'<span class="meta-chip">🎙 {html.escape(entry.audio_rel_path)}</span>'
        if entry.audio_rel_path
        else ""
    )
    hash_short = entry.file_hash[:12] if entry.file_hash else "—"
    fb_count = len(entry.user_feedback_history or [])
    fb_line = f'<span class="meta-chip">📝 人工记录 {fb_count} 条</span>' if fb_count else ""

    search_blob = " ".join(
        [
            entry.asset_name,
            entry.segment_id,
            entry.summary,
            " ".join(entry.tags or []),
            " ".join(entry.reasons or []),
            entry.exported_rel_path,
        ]
    ).lower()

    return f"""
    <article class="card"
      data-status="{html.escape(entry.review_status, quote=True)}"
      data-media="{html.escape(entry.media_type, quote=True)}"
      data-fav="{'1' if entry.is_favorite else '0'}"
      data-search="{html.escape(search_blob, quote=True)}">
      <div class="thumb-wrap">
        {thumb_html}
        <span class="order-chip">#{entry.index:03d}</span>
        <span class="score-chip" style="border-color:{s_color};color:{s_color};">{score_val:.1f}</span>
      </div>
      <div class="card-body">
        <div class="card-top">
          <div class="title-row">
            <h3 class="asset-title" title="{html.escape(entry.original_path, quote=True)}">{html.escape(entry.asset_name)}</h3>
            <div class="badges">
              <span class="badge {status_cls}">{status_txt}</span>
              <span class="badge {media_cls}">{media_txt}</span>
              {fav_badge}
            </div>
          </div>
          <div class="time-row">
            <span>⏱ {html.escape(time_range)}</span>
            <span class="mono" title="SHA-256">SHA256: {html.escape(hash_short)}</span>
          </div>
        </div>
        {summary_html}
        <div class="dims-grid">{dim_bars_html}</div>
        {f'<div class="pill-row">{tags_html}{issues_html}</div>' if (tags_html or issues_html) else ''}
        {reasons_html}
        <div class="meta-footer">
          {exported_line}
          {audio_line}
          {fb_line}
        </div>
      </div>
    </article>
    """


def _build_html_report(manifest: SelectionManifest) -> str:
    s = manifest.summary or {}
    total_segments = int(s.get("total_segments", len(manifest.entries)))
    keep_count = int(s.get("keep_count", 0))
    maybe_count = int(s.get("maybe_count", 0))
    reject_count = int(s.get("reject_count", 0))
    favorite_count = int(s.get("favorite_count", 0))
    orig_dur = float(s.get("original_total_duration", 0.0))
    keep_dur = float(s.get("selected_keep_duration", 0.0))
    maybe_dur = float(s.get("selected_maybe_duration", 0.0))
    reduction_pct = float(s.get("reduction_ratio", 0.0)) * 100.0

    copy_label = _COPY_MODE_LABELS.get(manifest.copy_mode, manifest.copy_mode)
    order_label = _ORDER_MODE_LABELS.get(manifest.order_mode, manifest.order_mode)

    jy_banner = ""
    if manifest.jianying_handoff is not None:
        if manifest.jianying_handoff.get("ok"):
            dp = html.escape(str(manifest.jianying_handoff.get("draft_path") or ""))
            jy_banner = (
                f'<div class="handoff handoff-ok">'
                f"<strong>🎬 剪映草稿已联动生成</strong>（适配层 v{html.escape(str(manifest.jianying_handoff.get('adapter_version', '1.0')))}）："
                f"<code>{dp}</code></div>"
            )
        else:
            err = html.escape(str(manifest.jianying_handoff.get("error") or "未知原因"))
            jy_banner = (
                f'<div class="handoff handoff-warn">'
                f"<strong>⚠ 剪映草稿联动未成功（通用精选素材包已完整交付）</strong>：{err}</div>"
            )

    cards_html = "\n".join(_render_entry_card(e) for e in manifest.entries)
    if not cards_html:
        cards_html = '<div class="empty-box">当前精选包暂无条目。</div>'

    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>VlogCut Studio 精选素材报告 - {html.escape(manifest.project_name)}</title>
<style>
  :root {{
    --bg: #0b0f17;
    --surface: #131926;
    --surface-2: #1b2334;
    --border: #263147;
    --text: #e6edf7;
    --muted: #93a3bd;
    --accent: #38bdf8;
    --keep: #10b981;
    --maybe: #f59e0b;
    --danger: #ef4444;
    --fav: #eab308;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }}
  .container {{
    max-width: 1360px;
    margin: 0 auto;
    padding: 28px 24px 56px;
  }}
  header {{
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: flex-end;
    gap: 16px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 18px;
    margin-bottom: 22px;
  }}
  .brand {{
    font-size: 12px;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--accent);
    font-weight: 700;
  }}
  h1 {{
    margin: 4px 0 6px;
    font-size: 26px;
    font-weight: 700;
  }}
  .sub-meta {{
    font-size: 13px;
    color: var(--muted);
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
  }}
  .kpi-grid {{
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
    gap: 12px;
    margin-bottom: 18px;
  }}
  .kpi {{
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 14px 16px;
  }}
  .kpi-label {{
    font-size: 12px;
    color: var(--muted);
  }}
  .kpi-val {{
    font-size: 22px;
    font-weight: 700;
    margin-top: 4px;
  }}
  .kpi-sub {{
    font-size: 12px;
    color: var(--muted);
    margin-top: 2px;
  }}
  .handoff {{
    border-radius: 10px;
    padding: 12px 16px;
    margin-bottom: 18px;
    font-size: 13px;
    border: 1px solid var(--border);
  }}
  .handoff-ok {{
    background: rgba(16, 185, 129, 0.12);
    border-color: rgba(16, 185, 129, 0.4);
  }}
  .handoff-warn {{
    background: rgba(245, 158, 11, 0.12);
    border-color: rgba(245, 158, 11, 0.4);
  }}
  .handoff code {{
    background: rgba(0, 0, 0, 0.35);
    padding: 2px 6px;
    border-radius: 4px;
    word-break: break-all;
  }}
  .toolbar {{
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 18px;
  }}
  .filter-group {{
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }}
  .btn {{
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 14px;
    font-size: 13px;
    cursor: pointer;
  }}
  .btn.active {{
    background: var(--accent);
    color: #06131f;
    border-color: var(--accent);
    font-weight: 600;
  }}
  .search-input {{
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 12px;
    font-size: 13px;
    min-width: 240px;
  }}
  .cards {{
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(390px, 1fr));
    gap: 16px;
  }}
  .card {{
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }}
  .thumb-wrap {{
    position: relative;
    width: 100%;
    aspect-ratio: 16 / 9;
    background: #070a10;
    overflow: hidden;
  }}
  .thumb-wrap img {{
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }}
  .thumb-fallback {{
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
    font-size: 13px;
  }}
  .order-chip {{
    position: absolute;
    top: 10px;
    left: 10px;
    background: rgba(11, 15, 23, 0.84);
    border: 1px solid rgba(255, 255, 255, 0.16);
    padding: 3px 8px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 700;
  }}
  .score-chip {{
    position: absolute;
    top: 10px;
    right: 10px;
    background: rgba(11, 15, 23, 0.88);
    border: 2px solid var(--accent);
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 13px;
    font-weight: 700;
  }}
  .card-body {{
    padding: 14px 16px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex: 1;
  }}
  .title-row {{
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }}
  .asset-title {{
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    word-break: break-all;
  }}
  .badges {{
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    flex-shrink: 0;
  }}
  .badge {{
    font-size: 11px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 5px;
  }}
  .status-keep {{ background: rgba(16, 185, 129, 0.18); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.4); }}
  .status-maybe {{ background: rgba(245, 158, 11, 0.18); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.4); }}
  .badge-video {{ background: rgba(56, 189, 248, 0.15); color: #7dd3fc; }}
  .badge-photo {{ background: rgba(168, 85, 247, 0.18); color: #d8b4fe; }}
  .badge-fav {{ background: rgba(234, 179, 8, 0.2); color: #fde047; }}
  .time-row {{
    margin-top: 4px;
    font-size: 12px;
    color: var(--muted);
    display: flex;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }}
  .mono {{
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  }}
  .entry-summary {{
    margin: 0;
    font-size: 13px;
    color: #cbd5e1;
  }}
  .dims-grid {{
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 6px;
    background: var(--surface-2);
    border-radius: 8px;
    padding: 8px;
  }}
  .dim-row {{
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 11px;
  }}
  .dim-label {{ color: var(--muted); }}
  .dim-track {{
    height: 5px;
    background: #0b0f17;
    border-radius: 4px;
    overflow: hidden;
  }}
  .dim-fill {{
    height: 100%;
    background: linear-gradient(90deg, #38bdf8, #34d399);
  }}
  .dim-val {{ font-weight: 600; color: var(--text); }}
  .pill-row {{
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }}
  .tag-pill {{
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.14);
    color: #cbd5e1;
  }}
  .issue-pill {{
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(239, 68, 68, 0.18);
    color: #fca5a5;
    border: 1px solid rgba(239, 68, 68, 0.35);
  }}
  .reason-list {{
    margin: 0;
    padding-left: 18px;
    font-size: 12px;
    color: var(--muted);
  }}
  .meta-footer {{
    margin-top: auto;
    padding-top: 8px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 11px;
    color: var(--muted);
  }}
  .meta-chip {{
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 2px 6px;
    word-break: break-all;
  }}
  .empty-box {{
    grid-column: 1 / -1;
    padding: 40px;
    text-align: center;
    background: var(--surface);
    border: 1px dashed var(--border);
    border-radius: 12px;
    color: var(--muted);
  }}
  footer {{
    margin-top: 32px;
    padding-top: 16px;
    border-top: 1px solid var(--border);
    font-size: 12px;
    color: var(--muted);
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
  }}
</style>
</head>
<body>
<div class="container">
  <header>
    <div>
      <div class="brand">VlogCut Studio · AI 选片精选报告</div>
      <h1>{html.escape(manifest.project_name)}</h1>
      <div class="sub-meta">
        <span>导出时间：{html.escape(manifest.exported_at)}</span>
        <span>拷贝模式：{html.escape(copy_label)}</span>
        <span>排序方式：{html.escape(order_label)}</span>
        <span>清单版本：v{html.escape(manifest.schema_version)}</span>
      </div>
    </div>
  </header>

  <section class="kpi-grid">
    <div class="kpi">
      <div class="kpi-label">总检测片段</div>
      <div class="kpi-val">{total_segments}</div>
      <div class="kpi-sub">导出清单条目：{len(manifest.entries)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">精选 KEEP</div>
      <div class="kpi-val" style="color:#34d399;">{keep_count}</div>
      <div class="kpi-sub">时长：{_fmt_duration_human(keep_dur)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">待定 MAYBE</div>
      <div class="kpi-val" style="color:#fbbf24;">{maybe_count}</div>
      <div class="kpi-sub">时长：{_fmt_duration_human(maybe_dur)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">已剔除 / 收藏</div>
      <div class="kpi-val">{reject_count} / <span style="color:#fde047;">★{favorite_count}</span></div>
      <div class="kpi-sub">原始总长：{_fmt_duration_human(orig_dur)}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">素材精简比例</div>
      <div class="kpi-val" style="color:#38bdf8;">{reduction_pct:.1f}%</div>
      <div class="kpi-sub">非破坏性导出 · 原始素材零修改</div>
    </div>
  </section>

  {jy_banner}

  <div class="toolbar">
    <div class="filter-group" id="filters">
      <button class="btn active" data-filter="ALL">全部 ({len(manifest.entries)})</button>
      <button class="btn" data-filter="KEEP">精选 KEEP</button>
      <button class="btn" data-filter="MAYBE">待定 MAYBE</button>
      <button class="btn" data-filter="FAV">★ 收藏</button>
      <button class="btn" data-filter="IMAGE">照片</button>
    </div>
    <input class="search-input" id="searchBox" type="search" placeholder="筛选文件名、标签、AI摘要..." />
  </div>

  <main class="cards" id="cardGrid">
    {cards_html}
  </main>

  <footer>
    <span>VlogCut Studio 本地离线选片报告（无需联网，支持直接拖拽 01_精选视频/ 导入剪映专业版）</span>
    <span>工程 ID：{html.escape(manifest.project_id)}</span>
  </footer>
</div>
<script>
(function() {{
  var mode = 'ALL';
  var btns = document.querySelectorAll('#filters .btn');
  var search = document.getElementById('searchBox');
  var cards = document.querySelectorAll('#cardGrid .card');
  function apply() {{
    var q = (search.value || '').trim().toLowerCase();
    cards.forEach(function(c) {{
      var st = c.getAttribute('data-status');
      var md = c.getAttribute('data-media');
      var fv = c.getAttribute('data-fav');
      var txt = c.getAttribute('data-search') || '';
      var ok = true;
      if (mode === 'KEEP') ok = st === 'KEEP';
      else if (mode === 'MAYBE') ok = st === 'MAYBE';
      else if (mode === 'FAV') ok = fv === '1';
      else if (mode === 'IMAGE') ok = md === 'image';
      if (ok && q) ok = txt.indexOf(q) !== -1;
      c.style.display = ok ? '' : 'none';
    }});
  }}
  btns.forEach(function(b) {{
    b.addEventListener('click', function() {{
      btns.forEach(function(x) {{ x.classList.remove('active'); }});
      b.classList.add('active');
      mode = b.getAttribute('data-filter') || 'ALL';
      apply();
    }});
  }});
  if (search) search.addEventListener('input', apply);
}})();
</script>
</body>
</html>
"""


def _write_csv(csv_path: Path, entries: List[SelectionManifestEntry]) -> None:
    headers = [
        "序号",
        "片段ID",
        "素材名称",
        "类型",
        "审核状态",
        "是否收藏",
        "综合评分",
        "画质分",
        "内容分",
        "视觉分",
        "音频分",
        "剪辑适配分",
        "起始秒",
        "结束秒",
        "时长秒",
        "AI摘要",
        "标签",
        "评分理由",
        "质量问题",
        "导出相对路径",
        "保留音频路径",
        "缩略图路径",
        "原始文件路径",
        "SHA256",
        "拷贝模式",
    ]
    with csv_path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(headers)
        for e in entries:
            dur = round(max(0.0, float(e.source_end) - float(e.source_start)), 3)
            sb = e.score_breakdown or {}
            writer.writerow(
                [
                    f"{e.index:03d}",
                    e.segment_id,
                    e.asset_name,
                    "照片" if e.media_type == "image" else "视频",
                    e.review_status,
                    "是" if e.is_favorite else "否",
                    round(float(e.ai_score), 2),
                    round(float(sb.get("quality", 0.0)), 2),
                    round(float(sb.get("content", 0.0)), 2),
                    round(float(sb.get("visual", 0.0)), 2),
                    round(float(sb.get("audio", 0.0)), 2),
                    round(float(sb.get("editing_fit", 0.0)), 2),
                    round(float(e.source_start), 3),
                    round(float(e.source_end), 3),
                    dur,
                    e.summary,
                    " / ".join(e.tags or []),
                    "；".join(e.reasons or []),
                    "、".join(_ISSUE_LABELS.get(i, i) for i in (e.quality_issues or [])),
                    e.exported_rel_path,
                    e.audio_rel_path or "",
                    e.thumbnail_rel_path or "",
                    e.original_path,
                    e.file_hash,
                    e.copy_mode,
                ]
            )


def _build_readme_txt(manifest: SelectionManifest) -> str:
    s = manifest.summary or {}
    keep_count = int(s.get("keep_count", 0))
    maybe_count = int(s.get("maybe_count", 0))
    orig_dur = float(s.get("original_total_duration", 0.0))
    keep_dur = float(s.get("selected_keep_duration", 0.0))
    reduction_pct = float(s.get("reduction_ratio", 0.0)) * 100.0

    copy_label = _COPY_MODE_LABELS.get(manifest.copy_mode, manifest.copy_mode)
    order_label = _ORDER_MODE_LABELS.get(manifest.order_mode, manifest.order_mode)

    jy_section = ""
    if manifest.jianying_handoff is not None:
        if manifest.jianying_handoff.get("ok"):
            jy_section = (
                "\n【剪映草稿联动信息】\n"
                f"- 状态：已成功生成剪映草稿（适配层 v{manifest.jianying_handoff.get('adapter_version', '1.0')}）\n"
                f"- 草稿路径：{manifest.jianying_handoff.get('draft_path')}\n"
                "- 提示：打开剪映专业版即可直接精剪，也可继续使用下方通用素材目录自由重组。\n"
            )
        else:
            jy_section = (
                "\n【剪映草稿联动信息】\n"
                f"- 状态：未自动生成剪映草稿（原因：{manifest.jianying_handoff.get('error', '未知')}）\n"
                "- 说明：通用精选素材包已完整交付，可直接按下方步骤拖入剪映专业版。\n"
            )

    return (
        f"============================================================\n"
        f"  VlogCut Studio 精选素材交付包使用指南\n"
        f"============================================================\n\n"
        f"工程名称：{manifest.project_name}\n"
        f"工程 ID ：{manifest.project_id}\n"
        f"导出时间：{manifest.exported_at}\n"
        f"拷贝模式：{copy_label}\n"
        f"排序方式：{order_label}\n"
        f"统计摘要：精选 KEEP {keep_count} 段（{_fmt_duration_human(keep_dur)}） / "
        f"待定 MAYBE {maybe_count} 段 / 原始总长 {_fmt_duration_human(orig_dur)} / "
        f"精简比例 {reduction_pct:.1f}%\n"
        f"{jy_section}\n"
        f"【目录结构说明】\n"
        f"├── 01_精选视频/            已标记 KEEP 的精选视频片段（按 001_日期_文件名 编号，顺序稳定）\n"
        f"├── 02_待定视频/            已标记 MAYBE 的备选视频片段\n"
        f"├── 03_精选照片/            已标记 KEEP/MAYBE 的精选照片素材\n"
        f"├── 04_保留音频/            从精选视频片段提取的独立 WAV 音轨（48kHz PCM）\n"
        f"├── 05_缩略图/              各片段代表关键帧缩略图\n"
        f"├── selection_report.html   离线可视化选片报告（双击浏览器直接打开，无需联网）\n"
        f"├── selection_list.csv      选片清单表格（UTF-8 BOM，可直接用 Excel / WPS 打开）\n"
        f"├── selection_manifest.json 完整机器可读溯源清单（含原文件路径、SHA-256、起止时间、AI评分及反馈记录）\n"
        f"└── README.txt              本使用说明\n\n"
        f"【导入剪映专业版（Jianying Pro）推荐步骤】\n"
        f"1. 打开剪映专业版，点击「开始创作」新建空白草稿。\n"
        f"2. 在左上角「媒体 → 本地 → 导入」中，直接拖拽「01_精选视频/」（及「03_精选照片/」）文件夹进入素材库。\n"
        f"3. 在剪映素材库中按「文件名升序」排列（文件已按 001_、002_... 编号），全选后一键拖入主时间轴即可按选片顺序排布。\n"
        f"4. 如需使用独立高保真音轨或垫音，可将「04_保留音频/」中的 WAV 文件拖入音频轨。\n"
        f"5. 剪辑期间可随时双击打开 selection_report.html 查看 AI 评分理由、标签和候补镜头（02_待定视频/）。\n\n"
        f"【非破坏性安全声明】\n"
        f"- 本次导出绝不修改、覆盖或删除您的任何原始拍摄文件。\n"
        f"- 所有原始文件路径、精确入出点及 SHA-256 校验值均完整记录在 selection_manifest.json 中。\n"
    )


def write_selection_manifest_and_reports(
    package_dir: Path,
    manifest: SelectionManifest,
) -> Dict[str, str]:
    """Write selection_manifest.json, selection_report.html, selection_list.csv, and README.txt."""
    package_dir.mkdir(parents=True, exist_ok=True)

    manifest_path = package_dir / "selection_manifest.json"
    html_path = package_dir / "selection_report.html"
    csv_path = package_dir / "selection_list.csv"
    readme_path = package_dir / "README.txt"

    manifest_path.write_text(
        json.dumps(manifest.model_dump(), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    html_path.write_text(_build_html_report(manifest), encoding="utf-8")
    _write_csv(csv_path, manifest.entries)
    readme_path.write_text(_build_readme_txt(manifest), encoding="utf-8")

    return {
        "manifest_json": str(manifest_path),
        "report_html": str(html_path),
        "list_csv": str(csv_path),
        "readme_txt": str(readme_path),
    }
