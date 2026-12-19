"""Jianying-inspired subtitle post-processing: smart line breaking, Vlog punctuation
styling, optional filler cleanup, and DP script-to-audio alignment (文稿匹配).
"""
from __future__ import annotations

import re
import uuid
from typing import Dict, List, Literal, Optional, Sequence, Tuple

from models import SubtitleSegment, TranscriptWord

PunctuationMode = Literal["clean", "keep", "none"]

_PUNCT_END = set("。！？!?；;…")
_PUNCT_SOFT = set("，,、：:")
_PUNCT_ALL = set("，,。\.！？!?、；;：:…—–~～\"'“”‘’（）()《》【】[]")
_TRAILING_SOFT_PUNCT = set("，,。、；;：:.")
_CJK_RE = re.compile(r"[\u3400-\u9fff]")
_FILLER_ONLY_RE = re.compile(r"^(?:嗯+|啊+|呃+|额+|哦+|哎+|唉+|诶+|唔+)+$")
_LEADING_FILLER_WORDS = {"嗯", "呃", "额", "啊", "哦", "诶", "唔"}
_CONNECTIVE_BREAKS = (
    "但是", "不过", "因为", "所以", "然后", "而且", "或者", "其实", "如果",
    "虽然", "结果", "后来", "接着", "同时", "另外", "最后", "总之",
)
_CN_DIGIT_MAP = {
    "零": "0", "〇": "0", "一": "1", "二": "2", "两": "2", "三": "3",
    "四": "4", "五": "5", "六": "6", "七": "7", "八": "8", "九": "9",
}


def visual_width(text: str) -> float:
    """Count display width matching SubtitleReview: ASCII/half-width=0.5, CJK/full-width=1.0."""
    total = 0.0
    for ch in (text or "").strip():
        total += 0.5 if ord(ch) < 128 else 1.0
    return total


def normalize_for_alignment(text: str) -> str:
    """Normalize text for fuzzy character alignment (lowercase, strip punct, fold simple digits)."""
    out: List[str] = []
    for ch in (text or "").lower():
        if ch in _CN_DIGIT_MAP:
            out.append(_CN_DIGIT_MAP[ch])
        elif ch.isalnum() or _CJK_RE.match(ch):
            out.append(ch)
    return "".join(out)


def _glossary_rules(replacements: Sequence[dict]):
    rules: Dict[str, str] = {}
    for item in replacements:
        wrong = (item.get("wrong") or "").strip()
        right = (item.get("right") or "").strip()
        if wrong and right and wrong != right:
            rules.setdefault(wrong, right)
    terms = sorted(rules, key=len, reverse=True)
    return (re.compile("|".join(map(re.escape, terms))) if terms else None), rules


def apply_glossary_replacements(text: str, replacements: Sequence[dict]) -> str:
    pattern, rules = _glossary_rules(replacements)
    return pattern.sub(lambda m: rules[m[0]], text) if pattern else text


def correct_glossary_words(
    words: Sequence[TranscriptWord],
    replacements: Sequence[dict],
    max_gap: float,
) -> List[TranscriptWord]:
    """Apply longest-first glossary replacements without crossing speech pauses or corrupting timing."""
    pattern, rules = _glossary_rules(replacements)
    if not pattern:
        return list(words)
    corrected: List[TranscriptWord] = []
    start = 0
    for stop in range(1, len(words) + 1):
        if stop < len(words) and words[stop].start - words[stop - 1].end < max_gap:
            continue
        phrase = list(words[start:stop])
        start = stop
        matches = list(pattern.finditer("".join(w.word for w in phrase)))
        if matches:
            positions = [(i, j) for i, w in enumerate(phrase) for j in range(len(w.word))]
            for match in reversed(matches):
                first, left = positions[match.start()]
                last, right = positions[match.end() - 1]
                replacement = rules[match[0]]
                text = phrase[first].word[:left] + replacement + phrase[last].word[right + 1:]
                if len(replacement) == len(match[0]):
                    for i in range(first, last + 1):
                        size = len(phrase[i].word)
                        phrase[i] = phrase[i].model_copy(update={"word": text[:size]})
                        text = text[size:]
                else:
                    phrase[first : last + 1] = [
                        phrase[first].model_copy(update={"word": text, "end": phrase[last].end})
                    ]
        corrected.extend(phrase)
    return corrected


def _strip_word_punctuation(words: List[TranscriptWord], mode: PunctuationMode) -> List[TranscriptWord]:
    """Apply Jianying-style punctuation rules while keeping word timing synced with visible text."""
    if mode == "keep" or not words:
        return list(words)

    cleaned: List[TranscriptWord] = []
    for idx, w in enumerate(words):
        txt = w.word
        if mode == "none":
            # Replace internal Chinese/English punctuation with space or empty
            txt = re.sub(r"[，,。！？!?、；;：:…]+", " ", txt)
        elif mode == "clean":
            # Inside a line, turn soft pauses into a thin space so captions read cleanly
            if idx < len(words) - 1:
                txt = re.sub(r"[，,、；;]+", " ", txt)
        cleaned.append(w.model_copy(update={"word": txt}))

    # Strip trailing soft punctuation (，。、；：.) while preserving expressive ？！…
    while cleaned:
        last_txt = cleaned[-1].word.rstrip()
        if mode == "clean":
            trimmed = last_txt.rstrip("".join(_TRAILING_SOFT_PUNCT))
        else:
            trimmed = last_txt.rstrip("".join(_PUNCT_ALL))
        if trimmed != cleaned[-1].word:
            if trimmed.strip():
                cleaned[-1] = cleaned[-1].model_copy(update={"word": trimmed})
                break
            cleaned.pop()
        else:
            break

    # Strip leading leftover punctuation/spaces
    while cleaned:
        first_txt = cleaned[0].word.lstrip(" ，,。、；;：:")
        if first_txt != cleaned[0].word:
            if first_txt.strip():
                cleaned[0] = cleaned[0].model_copy(update={"word": first_txt})
                break
            cleaned.pop(0)
        else:
            break

    # Drop empty whitespace-only tokens
    out: List[TranscriptWord] = []
    for w in cleaned:
        t = re.sub(r"\s+", " ", w.word)
        if t.strip():
            out.append(w.model_copy(update={"word": t}))
    return out


def _strip_leading_fillers_words(words: List[TranscriptWord]) -> List[TranscriptWord]:
    """Remove isolated or leading hesitation particles (嗯/呃/啊) when remove_fillers is enabled."""
    if not words:
        return []
    raw_plain = re.sub(r"[\s，,。！？!?、；;：:…]+", "", "".join(w.word for w in words))
    if not raw_plain or _FILLER_ONLY_RE.match(raw_plain):
        return []

    out = list(words)
    # Trim leading single hesitation token followed by pause or comma (e.g. "嗯，今天...")
    while len(out) >= 2:
        head = out[0].word.strip()
        bare = re.sub(r"[，,、。…\s]+", "", head)
        has_break = (
            any(ch in head for ch in "，,、 ")
            or (out[1].start - out[0].end >= 0.12)
            or out[1].word.lstrip().startswith(("，", ",", "、"))
        )
        if bare in _LEADING_FILLER_WORDS and has_break:
            out.pop(0)
            if out:
                first_clean = out[0].word.lstrip("，,、 ")
                if first_clean:
                    out[0] = out[0].model_copy(update={"word": first_clean})
                else:
                    out.pop(0)
        else:
            break
    return out


def _find_best_split_index(buf: List[TranscriptWord], max_width: float) -> int:
    """Choose a balanced, natural Chinese/bilingual split index inside an overly long word buffer."""
    n = len(buf)
    if n <= 1:
        return n

    # Compute cumulative visual widths
    widths: List[float] = []
    acc = 0.0
    for w in buf:
        acc += visual_width(w.word)
        widths.append(acc)
    total = widths[-1]
    if total <= max_width:
        return n

    # Aim for balanced split (avoid leaving a 1-2 char orphan on either side)
    ideal = min(max_width * 0.85, total / 2.0 if total <= max_width * 1.75 else max_width * 0.85)
    best_idx = 0
    best_score = -1e9
    joined_prefix = ""
    for i in range(1, n):
        prev_txt = buf[i - 1].word.strip()
        cur_txt = buf[i].word.strip()
        w_left = widths[i - 1]
        w_right = total - w_left
        if w_left > max_width + 0.5:
            break
        joined_prefix += buf[i - 1].word
        score = -abs(w_left - ideal) * 0.6
        # Penalize tiny orphan chunks (< 2.5 chars)
        if w_left < 2.5 or w_right < 2.5:
            score -= 8.0
        # Reward punctuation boundaries
        if prev_txt and prev_txt[-1] in _PUNCT_END:
            score += 12.0
        elif prev_txt and prev_txt[-1] in _PUNCT_SOFT:
            score += 7.0
        # Reward acoustic pause between words
        gap = max(0.0, buf[i].start - buf[i - 1].end)
        if gap >= 0.12:
            score += min(9.0, gap * 18.0)
        # Reward breaking right before common Chinese connectives
        tail_preview = "".join(x.word for x in buf[i : min(n, i + 3)]).lstrip()
        if any(tail_preview.startswith(conn) for conn in _CONNECTIVE_BREAKS):
            score += 4.5
        # Avoid splitting directly between ASCII letters/digits of one token stream
        if prev_txt and cur_txt and prev_txt[-1].isascii() and prev_txt[-1].isalnum() and cur_txt[0].isascii() and cur_txt[0].isalnum():
            score -= 6.0
        if score > best_score:
            best_score = score
            best_idx = i

    if best_idx > 0:
        return best_idx
    # Fallback: cut right before overflow
    for i in range(1, n):
        if widths[i] > max_width:
            return i
    return max(1, n - 1)


def _format_chunk_text(words: Sequence[TranscriptWord]) -> str:
    """Join word tokens with clean CJK/Latin spacing without splitting numbers."""
    parts: List[str] = []
    for w in words:
        t = w.word
        if not t:
            continue
        if parts:
            prev = parts[-1]
            # Insert a space between two adjacent English letter words (including "I" / "a")
            if (
                prev[-1].isascii()
                and prev[-1].isalpha()
                and t[0].isascii()
                and t[0].isalpha()
            ):
                parts.append(" ")
        parts.append(t)
    return re.sub(r"\s+", " ", "".join(parts)).strip()


def split_words_into_subtitles(
    asset_id: str,
    raw_words: Sequence[TranscriptWord],
    max_chars: int = 22,
    max_gap: float = 0.75,
    replacements: Optional[Sequence[dict]] = None,
    *,
    punctuation_mode: PunctuationMode = "keep",
    remove_fillers: bool = False,
    smart_breaks: bool = False,
) -> List[SubtitleSegment]:
    """Split word-level timestamps into readable Vlog subtitle chunks.

    When `smart_breaks=False` and `punctuation_mode="keep"`, preserves legacy exact behavior.
    When `smart_breaks=True` (Jianying mode), uses display-width limits, balanced clause
    wrapping, breathing-pause breaks, optional filler removal, and Vlog punctuation styling.
    """
    if not raw_words:
        return []

    corrected = correct_glossary_words(raw_words, replacements or [], max_gap)
    segments: List[SubtitleSegment] = []

    def emit(chunk: List[TranscriptWord]) -> None:
        if not chunk:
            return
        if remove_fillers:
            chunk = _strip_leading_fillers_words(chunk)
        if not chunk:
            return
        chunk = _strip_word_punctuation(chunk, punctuation_mode)
        if not chunk:
            return
        text = _format_chunk_text(chunk)
        if not text:
            return
        # Ensure visible characters match words verbatim so karaoke stays 100% synced
        segments.append(
            SubtitleSegment(
                id=f"sub_{uuid.uuid4().hex[:8]}",
                asset_id=asset_id,
                source_start=round(chunk[0].start, 3),
                source_end=round(chunk[-1].end, 3),
                text=text,
                words=list(chunk),
                is_silence=False,
                deleted=False,
            )
        )

    if not smart_breaks:
        buf: List[TranscriptWord] = []

        def flush_legacy() -> None:
            if buf:
                emit(buf)
                buf.clear()

        for w in corrected:
            if buf:
                gap = w.start - buf[-1].end
                cur_len = sum(len(x.word) for x in buf)
                prev_txt = buf[-1].word.strip()
                if gap >= max_gap:
                    flush_legacy()
                elif prev_txt and prev_txt[-1] in _PUNCT_END:
                    flush_legacy()
                elif cur_len >= max_chars:
                    flush_legacy()
                elif cur_len >= int(max_chars * 0.65) and prev_txt and prev_txt[-1] in _PUNCT_SOFT:
                    flush_legacy()
            buf.append(w)
        flush_legacy()
        return segments

    # Jianying-grade smart clause & balanced line breaking
    max_w = float(max(6, max_chars))
    soft_pause = min(max_gap, 0.38)
    clause_buf: List[TranscriptWord] = []

    def flush_clause() -> None:
        nonlocal clause_buf
        if not clause_buf:
            return
        pending = clause_buf
        clause_buf = []
        while pending:
            w_total = sum(visual_width(x.word) for x in pending)
            if w_total <= max_w:
                emit(pending)
                break
            cut = _find_best_split_index(pending, max_w)
            emit(pending[:cut])
            pending = pending[cut:]

    for w in corrected:
        if clause_buf:
            gap = w.start - clause_buf[-1].end
            cur_w = sum(visual_width(x.word) for x in clause_buf)
            prev_txt = clause_buf[-1].word.strip()
            if gap >= max_gap:
                flush_clause()
            elif prev_txt and prev_txt[-1] in _PUNCT_END:
                flush_clause()
            elif gap >= soft_pause and cur_w >= 4.5:
                flush_clause()
            elif prev_txt and prev_txt[-1] in _PUNCT_SOFT and cur_w >= max(4.5, max_w * 0.42):
                flush_clause()
            elif cur_w + visual_width(w.word) > max_w * 1.45:
                flush_clause()
        clause_buf.append(w)
    flush_clause()
    return segments


def split_script_to_lines(
    raw_script: str,
    max_chars: int = 16,
    punctuation_mode: PunctuationMode = "clean",
) -> List[str]:
    """Split a pasted monologue/script into punchy Vlog subtitle lines."""
    lines: List[str] = []
    max_w = float(max(6, max_chars))
    for para in (raw_script or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        para = para.strip()
        if not para:
            continue
        # First split on sentence-ending punctuation
        clauses = [c.strip() for c in re.split(r"(?<=[。！？!?；;…])", para) if c.strip()]
        for clause in clauses:
            if visual_width(clause) <= max_w:
                lines.append(clause)
                continue
            # Then split on soft punctuation
            sub_clauses = [c.strip() for c in re.split(r"(?<=[，,、：:])", clause) if c.strip()]
            buf = ""
            for sc in sub_clauses:
                if buf and visual_width(buf + sc) > max_w:
                    lines.append(buf)
                    buf = sc
                else:
                    buf += sc
            if buf:
                # Balance remaining long unpunctuated chunk
                rem = buf
                while visual_width(rem) > max_w:
                    # Find balanced cut index
                    target = max_w * 0.85 if visual_width(rem) > max_w * 1.7 else visual_width(rem) / 2.0
                    acc = 0.0
                    cut = len(rem)
                    for idx, ch in enumerate(rem, 1):
                        acc += 0.5 if ord(ch) < 128 else 1.0
                        if acc >= target:
                            cut = idx
                            break
                    cut = max(1, min(len(rem) - 1, cut))
                    lines.append(rem[:cut].strip())
                    rem = rem[cut:].strip()
                if rem:
                    lines.append(rem)

    formatted: List[str] = []
    for line in lines:
        t = line.strip()
        if punctuation_mode == "clean":
            t = t.rstrip("".join(_TRAILING_SOFT_PUNCT)).strip()
            t = re.sub(r"[，,、；;]+", " ", t).strip()
        elif punctuation_mode == "none":
            t = re.sub(r"[，,。！？!?、；;：:…]+", " ", t).strip()
        t = re.sub(r"\s+", " ", t).strip()
        if t:
            formatted.append(t)
    return formatted


def _expand_words_to_chars(words: Sequence[TranscriptWord]) -> List[Tuple[str, float, float]]:
    """Expand word tokens into normalized per-character (char, start, end) units for DP alignment."""
    chars: List[Tuple[str, float, float]] = []
    for w in words:
        if w.deleted or w.end <= w.start:
            continue
        norm = normalize_for_alignment(w.word)
        if not norm:
            continue
        dt = (w.end - w.start) / len(norm)
        for i, ch in enumerate(norm):
            chars.append((ch, w.start + i * dt, w.start + (i + 1) * dt))
    return chars


def _banded_align(seq_a: str, seq_b: str) -> List[Optional[int]]:
    """Semi-global DP alignment mapping each index in seq_a to its best index in seq_b (or None).

    Allows free prefix/suffix skipping in seq_b (e.g., extra audio chatter before/after script)
    and tolerates homophone ASR errors via gentle substitution penalty.
    """
    m, n = len(seq_a), len(seq_b)
    if m == 0 or n == 0:
        return [None] * m

    match_score = 3.0
    mismatch_pen = -0.85
    del_a_pen = -1.25   # char in script not matched in ASR
    del_b_pen = -0.55   # extra char in ASR not in script

    # Band around proportional diagonal for O(M * band) speed even on long Vlogs
    band = max(80, abs(m - n) + 80)
    use_band = m * n > 250_000

    neg_inf = -1e15
    # Backpointer codes: 1=diag (match/sub), 2=up (gap in b), 3=left (gap in a)
    dp_prev = [0.0] * (n + 1)  # Free leading gaps in seq_b (semi-global)
    ptrs: List[Dict[int, int]] = []

    for i in range(1, m + 1):
        ch_a = seq_a[i - 1]
        if use_band:
            center = int(round(i * n / m))
            j_lo = max(1, center - band)
            j_hi = min(n, center + band)
        else:
            j_lo, j_hi = 1, n
        dp_cur = [neg_inf] * (n + 1)
        dp_cur[0] = dp_prev[0] + del_a_pen
        row_ptr: Dict[int, int] = {}
        for j in range(j_lo, j_hi + 1):
            diag = dp_prev[j - 1] + (match_score if ch_a == seq_b[j - 1] else mismatch_pen)
            up = dp_prev[j] + del_a_pen
            left = dp_cur[j - 1] + del_b_pen
            if diag >= up and diag >= left:
                dp_cur[j] = diag
                row_ptr[j] = 1
            elif up >= left:
                dp_cur[j] = up
                row_ptr[j] = 2
            else:
                dp_cur[j] = left
                row_ptr[j] = 3
        dp_prev = dp_cur
        ptrs.append(row_ptr)

    # Free trailing gaps in seq_b: pick highest score in last row
    best_j = max(range(n + 1), key=lambda j: dp_prev[j])
    mapping: List[Optional[int]] = [None] * m
    i, j = m, best_j
    while i > 0 and j > 0:
        move = ptrs[i - 1].get(j, 2)
        if move == 1:
            mapping[i - 1] = j - 1
            i -= 1
            j -= 1
        elif move == 2:
            i -= 1
        else:
            j -= 1
    return mapping


def _tokenize_line_with_timing(text: str, start: float, end: float, char_times: Optional[List[Optional[Tuple[float, float]]]] = None) -> List[TranscriptWord]:
    """Attach per-character/word timing to a line so karaoke highlighting stays smooth."""
    tokens = re.findall(r"[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[\u3400-\u9fff]|[^\s]", text)
    if not tokens:
        return []
    span = max(0.06, end - start)
    if char_times:
        # Map each token to any aligned character bounds, interpolating gaps smoothly
        norm_idx = 0
        raw_bounds: List[Optional[Tuple[float, float]]] = []
        for tok in tokens:
            norm = normalize_for_alignment(tok)
            if not norm:
                raw_bounds.append(None)
                continue
            hits = [char_times[k] for k in range(norm_idx, min(len(char_times), norm_idx + len(norm))) if char_times[k] is not None]
            norm_idx += len(norm)
            if hits:
                raw_bounds.append((hits[0][0], hits[-1][1]))
            else:
                raw_bounds.append(None)
        # Fill missing bounds proportionally between known neighbors; attach punctuation to preceding word
        words: List[TranscriptWord] = []
        cursor = start
        for idx, tok in enumerate(tokens):
            if len(tok) == 1 and tok in _PUNCT_ALL and words:
                words[-1] = words[-1].model_copy(update={"word": words[-1].word + tok})
                continue
            b = raw_bounds[idx]
            if b is not None:
                ws = max(cursor, min(end, b[0]))
                we = max(ws + 0.01, min(end, b[1]))
            else:
                # Look ahead to next known spoken bound
                nxt_idx = next((k for k in range(idx + 1, len(tokens)) if raw_bounds[k] is not None), len(tokens))
                nxt_t = raw_bounds[nxt_idx][0] if nxt_idx < len(tokens) and raw_bounds[nxt_idx] else end
                remaining_spoken = sum(1 for k in range(idx, nxt_idx) if not (len(tokens[k]) == 1 and tokens[k] in _PUNCT_ALL))
                step = max(0.01, (max(cursor, nxt_t) - cursor) / max(1, remaining_spoken))
                ws = cursor
                we = min(end, ws + step)
            cursor = we
            words.append(TranscriptWord(word=tok, start=round(ws, 3), end=round(max(ws + 0.01, we), 3)))
        if words and end > words[-1].end and raw_bounds[-1] is None:
            words[-1] = words[-1].model_copy(update={"end": round(max(words[-1].start + 0.01, end), 3)})
        return words

    # Uniform fallback
    total_w = sum(max(0.5, visual_width(t)) for t in tokens)
    cur = start
    words = []
    for i, tok in enumerate(tokens):
        dt = span * (max(0.5, visual_width(tok)) / total_w)
        nxt = end if i == len(tokens) - 1 else cur + dt
        words.append(TranscriptWord(word=tok, start=round(cur, 3), end=round(max(cur + 0.01, nxt), 3)))
        cur = nxt
    return words


def align_text_to_reference_words(
    text: str,
    ref_words: Sequence[TranscriptWord],
    seg_start: float,
    seg_end: float,
) -> List[TranscriptWord]:
    """Align clean LLM-ASR text onto acoustic char timestamps (e.g. from fast CTC/SenseVoice)."""
    clean = (text or "").strip()
    if not clean:
        return []
    ref_chars = _expand_words_to_chars(ref_words)
    norm_text = normalize_for_alignment(clean)
    if not ref_chars or not norm_text:
        return _tokenize_line_with_timing(clean, seg_start, seg_end)
    seq_b = "".join(c[0] for c in ref_chars)
    mapping = _banded_align(norm_text, seq_b)
    char_times: List[Optional[Tuple[float, float]]] = [
        (ref_chars[j][1], ref_chars[j][2]) if j is not None else None for j in mapping
    ]
    matched_times = [t for t in char_times if t is not None]
    trailing_unmatched = 0
    for t in reversed(char_times):
        if t is None:
            trailing_unmatched += 1
        else:
            break
    leading_unmatched = 0
    for t in char_times:
        if t is None:
            leading_unmatched += 1
        else:
            break

    a_start = max(seg_start, matched_times[0][0] - leading_unmatched * 0.22) if matched_times else seg_start
    if matched_times:
        tail_room = max(matched_times[-1][1], min(seg_end, matched_times[-1][1] + trailing_unmatched * 0.28))
        a_end = min(seg_end, tail_room) if trailing_unmatched > 0 else min(seg_end, matched_times[-1][1])
    else:
        a_end = seg_end
    if a_end <= a_start + 0.05:
        a_start, a_end = seg_start, seg_end
    return _tokenize_line_with_timing(clean, a_start, a_end, char_times)


def align_script_lines_to_words(
    lines: Sequence[str],
    timed_words: Sequence[TranscriptWord],
    total_duration: float = 0.0,
) -> Dict[str, object]:
    """Align prepared script lines onto timed ASR words (剪映同款「文稿匹配」).

    Returns matched lines with start/end/words/confidence/origin and overall stats.
    """
    clean_lines = [ln.strip() for ln in lines if ln and ln.strip()]
    if not clean_lines:
        return {"items": [], "matched_count": 0, "total_count": 0, "match_ratio": 0.0}

    asr_chars = _expand_words_to_chars(timed_words)
    if not asr_chars:
        return {"items": [], "matched_count": 0, "total_count": len(clean_lines), "match_ratio": 0.0}

    # Build concatenated normalized script + per-line index spans
    line_spans: List[Tuple[int, int]] = []
    script_norm_parts: List[str] = []
    cursor = 0
    for ln in clean_lines:
        norm = normalize_for_alignment(ln)
        line_spans.append((cursor, cursor + len(norm)))
        script_norm_parts.append(norm)
        cursor += len(norm)

    seq_a = "".join(script_norm_parts)
    seq_b = "".join(c[0] for c in asr_chars)
    mapping = _banded_align(seq_a, seq_b)

    raw_items: List[Dict[str, object]] = []
    matched_count = 0
    for ln, (lo, hi) in zip(clean_lines, line_spans):
        sub_map = mapping[lo:hi]
        # Prefer exact matches as anchors, fall back to substituted chars if nearby
        exact_js = [sub_map[k] for k in range(len(sub_map)) if sub_map[k] is not None and seq_a[lo + k] == seq_b[sub_map[k]]]
        all_js = [j for j in sub_map if j is not None]
        exact_ratio = len(exact_js) / max(1, hi - lo)
        # Accept match when at least one exact anchor or strong overlap exists
        chosen = exact_js if exact_js else (all_js if len(all_js) >= max(2, (hi - lo) // 2) else [])
        if chosen and (exact_ratio >= 0.25 or len(exact_js) >= 2):
            # Reject extreme outliers caused by a stray match far away
            js_sorted = sorted(all_js)
            first_j = js_sorted[0]
            last_j = js_sorted[-1]
            # Clamp abnormally stretched spans (> 1.5s/char + 4s) to exact anchors
            t0 = asr_chars[first_j][1]
            t1 = asr_chars[last_j][2]
            max_span = max(3.5, (hi - lo) * 1.1)
            if t1 - t0 > max_span and exact_js:
                t0 = asr_chars[exact_js[0]][1]
                t1 = asr_chars[exact_js[-1]][2]
            char_times = [(asr_chars[j][1], asr_chars[j][2]) if j is not None else None for j in sub_map]
            matched_count += 1
            raw_items.append({
                "text": ln,
                "start": round(t0, 3),
                "end": round(max(t0 + 0.15, t1), 3),
                "confidence": round(min(1.0, exact_ratio), 2),
                "origin": "matched",
                "char_times": char_times,
            })
        else:
            raw_items.append({
                "text": ln,
                "start": None,
                "end": None,
                "confidence": 0.0,
                "origin": "interpolated",
                "char_times": None,
            })

    # Interpolate any unmatched lines smoothly between surrounding matched anchors
    min_t = asr_chars[0][1]
    max_t = max(total_duration, asr_chars[-1][2])
    idx = 0
    while idx < len(raw_items):
        if raw_items[idx]["start"] is not None:
            idx += 1
            continue
        run_start = idx
        while idx < len(raw_items) and raw_items[idx]["start"] is None:
            idx += 1
        run_end = idx
        left_t = raw_items[run_start - 1]["end"] if run_start > 0 else min_t
        right_t = raw_items[run_end]["start"] if run_end < len(raw_items) else max_t
        if right_t <= left_t + 0.15 * (run_end - run_start):
            right_t = left_t + max(1.0, 0.25 * sum(max(2, len(str(raw_items[k]["text"]))) for k in range(run_start, run_end)))
        weights = [max(2.0, visual_width(str(raw_items[k]["text"]))) for k in range(run_start, run_end)]
        w_sum = sum(weights)
        cur = float(left_t)
        span = float(right_t) - cur
        for offset, k in enumerate(range(run_start, run_end)):
            dt = span * (weights[offset] / w_sum)
            nxt = float(right_t) if k == run_end - 1 else cur + dt
            raw_items[k]["start"] = round(cur, 3)
            raw_items[k]["end"] = round(max(cur + 0.15, nxt), 3)
            cur = nxt

    # Enforce strict monotonicity and attach word timings
    final_items: List[Dict[str, object]] = []
    prev_end = 0.0
    for item in raw_items:
        s = max(prev_end, float(item["start"]))
        e = max(s + 0.15, float(item["end"]))
        prev_end = e
        words = _tokenize_line_with_timing(str(item["text"]), s, e, item["char_times"])
        final_items.append({
            "text": item["text"],
            "start": round(s, 3),
            "end": round(e, 3),
            "confidence": item["confidence"],
            "origin": item["origin"],
            "words": [w.model_dump() for w in words],
        })

    return {
        "items": final_items,
        "matched_count": matched_count,
        "total_count": len(final_items),
        "match_ratio": round(matched_count / max(1, len(final_items)), 3),
    }
