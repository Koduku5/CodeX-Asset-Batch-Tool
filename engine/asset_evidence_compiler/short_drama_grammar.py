"""New-engine grammar for common Chinese short-drama screenplay formats.

The compiler in this module only describes source structure.  It never decides
identity, asset eligibility or whether a visual state deserves a separate form.
Every classifier is therefore lossless: callers keep the original source text
and treat the returned labels as routing hints rather than exclusion filters.
"""

from __future__ import annotations

import re
from typing import Any


TRIANGLE_DIRECTION_RE = re.compile(r"^\s*(?P<marker>[△▲])\s*(?P<text>.*)$", re.S)
SCENE_CARD_NUMBER_RE = re.compile(r"^\s*(?P<number>\d{1,4})\s*[：:]\s*$")
SCENE_CARD_HEADING_RE = re.compile(r"^\s*场景\s*[：:]\s*(?P<body>.+?)\s*$")
NUMERIC_SCENE_RE = re.compile(
    r"^\s*(?P<episode>\d{1,4})\s*[-—－]\s*(?P<scene>\d{1,4})"
    r"(?:\s+|[：:]\s*)(?P<body>.+?)\s*$"
)
BRACKET_SCENE_RE = re.compile(r"^\s*[【\[]\s*(?P<body>.+?)\s*[】\]]\s*$")

_TIME_TOKEN = (
    r"清晨|早晨|晨|上午|中午|午后|下午|傍晚|黄昏|深夜|凌晨|黎明|"
    r"白天|夜晚|日|夜|晚"
)
_SPACE_TOKEN = r"内景|外景|室内|室外|内|外"
COMPACT_NUMERIC_SCENE_RE = re.compile(
    rf"^\s*(?P<episode>\d{{1,4}})\s*[-—－]\s*(?P<scene>\d{{1,4}})"
    rf"(?P<body>(?:{_TIME_TOKEN}|{_SPACE_TOKEN}).+?)\s*$"
)
_TIME_RE = re.compile(rf"^(?:{_TIME_TOKEN})$")
_SPACE_RE = re.compile(rf"^(?:{_SPACE_TOKEN})$")
_SLUG_PREFIX_RE = re.compile(
    rf"^\s*(?:(?P<time>{_TIME_TOKEN})\s*[/／]?\s*(?P<space>{_SPACE_TOKEN})|"
    rf"(?P<space_first>{_SPACE_TOKEN})\s*[/／]?\s*(?P<time_second>{_TIME_TOKEN}))"
    rf"(?:\s+|[：:]\s*)?(?P<location>.*?)\s*$"
)
_BRACKET_NON_SCENE_RE = re.compile(
    r"^(?:字幕|屏幕字|画面字|系统(?:提示|音|框)?|提示|音效|声音|SFX|BGM|OS|VO|"
    r"转场|闪回|回忆|蒙太奇|特效|后期|备注|注|旁白)\s*[：:]?",
    re.I,
)
_DECLARED_CAST_RE = re.compile(r"^\s*(?:人物|出场人物|角色)\s*[：:]\s*(?P<cast>.+?)\s*$")

_DIALOGUE_RE = re.compile(r"^\s*(?P<speaker>[^：:\n]{1,40})[：:]\s*(?P<text>.+?)\s*$", re.S)
_SPEAKER_MODE_RE = re.compile(
    r"^(?P<speaker>.*?)\s*[（(]\s*(?P<mode>O\.?S\.?|V\.?O\.?|OS|VO|"
    r"画外|旁白|内心|心声|电话|广播|视频|系统音)\s*[）)]\s*$",
    re.I,
)
_SPEAKER_BARE_MODE_RE = re.compile(
    r"^(?P<speaker>.+?)(?P<mode>O\.?S\.?|V\.?O\.?)$",
    re.I,
)
_SPEAKER_PERFORMANCE_RE = re.compile(
    r"^(?P<speaker>[^（）()]{1,16}?)\s*[（(](?P<cue>.+)[）)]\s*$"
)
_IMPLAUSIBLE_SPEAKER_RE = re.compile(
    r"[，,。！？!?；;、【】\[\]]|(?:屏幕|文字|字幕|镜头|画面|弹出|显示|出现|传来|响起|追问|说道|问道)"
)
_NON_SPEAKER_LABELS = {
    "场景", "人物", "出场人物", "角色", "时间", "地点", "道具", "服装",
    "备注", "注", "画面", "镜头", "字幕", "系统提示", "音效", "特效",
}

_CAMERA_RE = re.compile(
    r"(?:特写|近景|中景|远景|全景|俯拍|航拍|主观镜头|镜头(?:推进|拉远|扫过|切到|切换|"
    r"跟随|对准|定格|一转)|画面(?:切到|切换|定格|拉远|推进)|空镜|分屏)"
)
_SCREEN_MEDIA_RE = re.compile(
    r"(?:屏幕|荧幕|电视|手机(?:界面|屏幕)?|电脑(?:界面|屏幕)?|平板(?:界面|屏幕)?|"
    r"投影|监控(?:画面)?|照片|画像|海报|告示|通缉令|字幕|弹幕|系统(?:界面|面板|提示|弹窗)|"
    r"显示|弹出|浮现|出现文字)"
)
_AUDIO_RE = re.compile(
    r"(?:传来|响起|听见|听到|声音|脚步声|哭声|笑声|喊声|咆哮|吼声|爆炸声|"
    r"电话铃|铃声|震动|广播|旁白|画外音|OS\b|O\.S\.|VO\b|V\.O\.|音效)"
)
_TRANSITION_RE = re.compile(
    r"(?:转场|闪回|回忆|蒙太奇|若干天后|数日后|三天后|一天后|翌日|次日|"
    r"与此同时|画面定格|时间流逝|多年以前|多年前|十年前|梦境|想象中)"
)
_PRODUCTION_NOTE_RE = re.compile(
    r"(?:如果预算允许|视预算|预算允许|后期可|可以后期|可用特效|导演酌情|"
    r"演员可|自由发挥|暂定|可替换|条件允许|制作备注|拍摄备注)"
)
_OBJECT_INTERACTION_RE = re.compile(
    r"(?:拿出|掏出|取出|拿起|捡起|放下|放进|塞进|收进|递给|交给|塞给|抢走|"
    r"抱住|握住|抓住|提着|扛着|背着|戴上|佩戴|摘下|脱下|穿上|换上|披上|"
    r"打开|关上|推开|拉开|拆开|组装|拼装|砸碎|摔碎|撕碎|点燃|熄灭|启动|关闭|"
    r"拔出|插入|抽出|收起|藏起|悬挂|系上|解开)"
)
_APPEARANCE_STATE_RE = re.compile(
    r"(?:换上|换下|穿上|脱下|戴上|摘下|披上|撕下(?:面具|伪装)|露出|显露|"
    r"变成|变为|化为|恢复原貌|现出原形|伤口|血迹|沾血|烧伤|破损|湿透|"
    r"染成|发色|瞳色|长出|断裂|坍塌|燃烧|结冰)"
)
_PERFORMANCE_RE = re.compile(
    r"(?:走(?:入|进|出|向|到|来|去|过|开|近|上|下)|跑(?:入|进|出|向|到|来|去|过)|"
    r"冲(?:入|进|出|向|到|来|去|过|上|下)|扑(?:向|上|倒)|后退|退后|转身|回头|"
    r"抬头|低头|点头|摇头|抬手|伸手|挥手|跪下|坐下|站起|站立|躺下|倒下|起身|"
    r"踢(?:开|向|倒)|打(?:向|倒|开)|看(?:向|着|见)|望(?:向|着)|盯(?:着|住)|瞪(?:着|向)|"
    r"笑(?!声)|哭(?!声)|皱眉|愣住|开口|闭眼|睁眼|咬牙|握拳|颤抖|搀扶|拥抱|亲吻|躲开|闪身)"
)
_BRACKET_UI_RE = re.compile(
    r"(?:系统|提示|警告|通知|通告|规则|等级|状态|姓名|年龄|身高|体重|属性|技能|"
    r"词条|效果|耐久|生命|理智|经验|获得|恭喜|解锁|任务|资源|材料|字幕|Lv\.?\d)",
    re.I,
)
_BARE_LOCATION_RE = re.compile(
    r"(?:室|间|厅|房|屋|铺|店|院|馆|场|台|后台|前台|门口|门外|门内|楼|巷|街|"
    r"路|桥|码头|渡口|仓库|车站|机场|广场|花园|庭院|走廊|山道|树林|营地|牢房|宫|殿)$"
)


def _clean_token(value: str | None) -> str | None:
    if not value:
        return None
    cleaned = value.strip().strip("。.;；，,")
    return cleaned or None


def _canonical_space(value: str | None) -> str | None:
    if value in {"内", "内景", "室内"}:
        return "interior"
    if value in {"外", "外景", "室外"}:
        return "exterior"
    return None


def _is_time_token(value: str) -> bool:
    return bool(
        _TIME_RE.fullmatch(value)
        or (
            len(value) <= 10
            and re.fullmatch(
                r"[\u4e00-\u9fff\d·]{0,8}(?:清晨|早晨|上午|中午|午后|下午|傍晚|黄昏|深夜|凌晨|黎明|夜|日|晨|晚)",
                value,
            )
        )
    )


def _parse_slug_body(body: str) -> tuple[str | None, str | None, str | None]:
    """Return location, time and interior/exterior from a slugline body."""

    normalized = body.strip().strip("。.")
    prefix = _SLUG_PREFIX_RE.match(normalized)
    if prefix:
        time = prefix.group("time") or prefix.group("time_second")
        space = prefix.group("space") or prefix.group("space_first")
        return _clean_token(prefix.group("location")), time, _canonical_space(space)

    parts = [part.strip() for part in re.split(r"\s*[-—－]\s*|[，,]", normalized) if part.strip()]
    location_parts: list[str] = []
    time = None
    interior_exterior = None
    for part in parts:
        token = part.strip().strip("。.")
        if _is_time_token(token):
            time = token
        elif _SPACE_RE.fullmatch(token):
            interior_exterior = _canonical_space(token)
        else:
            location_parts.append(part)
    location = _clean_token(" - ".join(location_parts))
    return location, time, interior_exterior


def is_scene_card_number(text: str) -> int | None:
    match = SCENE_CARD_NUMBER_RE.fullmatch(text)
    return int(match.group("number")) if match else None


def parse_scene_heading(
    text: str,
    *,
    pending_scene_number: int | None = None,
) -> dict[str, Any] | None:
    """Recognize the three scene-heading families used by the target corpus."""

    match = NUMERIC_SCENE_RE.match(text) or COMPACT_NUMERIC_SCENE_RE.match(text)
    if match:
        location, time, interior_exterior = _parse_slug_body(match.group("body"))
        return {
            "profile": "numeric_slugline",
            "heading": text.strip(),
            "declaredEpisode": int(match.group("episode")),
            "declaredScene": int(match.group("scene")),
            "location": location,
            "time": time,
            "interiorExterior": interior_exterior,
        }

    match = SCENE_CARD_HEADING_RE.match(text)
    if match:
        body = match.group("body").strip()
        location, time, interior_exterior = _parse_slug_body(body)
        return {
            "profile": "scene_card",
            "heading": text.strip(),
            "declaredEpisode": None,
            "declaredScene": pending_scene_number,
            "location": location,
            "time": time,
            "interiorExterior": interior_exterior,
        }

    match = BRACKET_SCENE_RE.match(text)
    if not match:
        return None
    body = match.group("body").strip()
    if not body or _BRACKET_NON_SCENE_RE.match(body):
        return None
    location, time, interior_exterior = _parse_slug_body(body)
    if time is None and interior_exterior is None:
        bare = body.rstrip("。.").strip()
        # Brackets are also used heavily for system UI.  A bare bracket is a
        # scene only when it has a compact location shape; prose, stats, rewards,
        # transition labels and colon-led UI remain ordinary evidence blocks.
        if (
            len(bare) > 48
            or re.search(r"[：:，,；;！？!?]", bare)
            or _BRACKET_UI_RE.search(bare)
            or not ("·" in bare or _BARE_LOCATION_RE.search(bare))
        ):
            return None
    return {
        "profile": "bracket_slugline",
        "heading": body,
        "declaredEpisode": None,
        "declaredScene": None,
        "location": location,
        "time": time,
        "interiorExterior": interior_exterior,
    }


def parse_declared_cast(text: str) -> list[str] | None:
    match = _DECLARED_CAST_RE.match(text)
    if not match:
        return None
    values = [
        value.strip()
        for value in re.split(r"[、，,；;\s]+", match.group("cast"))
        if value.strip()
    ]
    return values


def _delivery_mode(value: str) -> str:
    mode = value.replace(".", "").strip().upper()
    if mode in {"OS", "画外", "画外音"}:
        return "off_screen"
    if mode in {"VO", "旁白", "内心", "心声"}:
        return "voice_over"
    if "电话" in mode:
        return "phone"
    if "广播" in mode:
        return "broadcast"
    if "视频" in mode:
        return "recorded_media"
    if "系统" in mode:
        return "system_voice"
    return "in_scene"


def parse_dialogue(text: str) -> dict[str, Any] | None:
    """Parse a dialogue cue without mistaking structural labels for speakers."""

    match = _DIALOGUE_RE.match(text)
    if not match:
        return None
    cue = match.group("speaker").strip()
    if cue in _NON_SPEAKER_LABELS:
        return None
    speaker = cue
    delivery_mode = "in_scene"
    performance_cue = None
    mode_match = _SPEAKER_MODE_RE.match(cue)
    if mode_match:
        speaker = mode_match.group("speaker").strip()
        delivery_mode = _delivery_mode(mode_match.group("mode"))
    else:
        bare_mode = _SPEAKER_BARE_MODE_RE.match(cue)
        if bare_mode:
            speaker = bare_mode.group("speaker").strip()
            delivery_mode = _delivery_mode(bare_mode.group("mode"))
        else:
            performance = _SPEAKER_PERFORMANCE_RE.match(cue)
            if performance:
                speaker = performance.group("speaker").strip()
                performance_cue = performance.group("cue").strip()
                delivery_mode = _delivery_mode(performance_cue)
    if (
        not speaker
        or len(speaker) > 16
        or _IMPLAUSIBLE_SPEAKER_RE.search(speaker)
    ):
        return None
    if cue in {"旁白", "画外音", "心声", "系统音", "广播"}:
        delivery_mode = _delivery_mode(cue)
    raw_dialogue = match.group("text")
    left_trimmed = len(raw_dialogue) - len(raw_dialogue.lstrip())
    dialogue_start = match.start("text") + left_trimmed
    dialogue_text = raw_dialogue.strip()
    return {
        "speaker": speaker,
        "speakerCue": cue,
        "dialogueText": dialogue_text,
        "deliveryMode": delivery_mode,
        "performanceCue": performance_cue,
        "semanticSourceStart": dialogue_start,
        "semanticSourceEnd": dialogue_start + len(dialogue_text),
    }


def _compile_direction_text(
    text: str,
    *,
    marker: str | None,
    default_visibility: str,
    semantic_source_start: int = 0,
) -> dict[str, Any]:
    """Classify a scene action without discarding its exact source spelling.

    Triangle-prefixed stage directions and ordinary prose action lines share the
    same routing vocabulary.  The only intentional difference is the fallback:
    an ordinary line inside a parsed scene is a visual candidate, while an
    unclassified explicit stage directive remains uncertain.
    """

    leading = len(text) - len(text.lstrip())
    direction_text = text.strip()
    source_start = semantic_source_start + leading
    tags: list[str] = []

    def tag(name: str, pattern: re.Pattern[str]) -> None:
        if pattern.search(direction_text):
            tags.append(name)

    tag("camera_direction", _CAMERA_RE)
    tag("screen_media", _SCREEN_MEDIA_RE)
    tag("audio_direction", _AUDIO_RE)
    tag("transition_temporal", _TRANSITION_RE)
    tag("production_note", _PRODUCTION_NOTE_RE)
    tag("object_interaction", _OBJECT_INTERACTION_RE)
    tag("appearance_state", _APPEARANCE_STATE_RE)
    tag("performance_action", _PERFORMANCE_RE)

    embedded_dialogue = parse_dialogue(direction_text)
    if embedded_dialogue and embedded_dialogue["deliveryMode"] != "in_scene":
        if "audio_direction" not in tags:
            tags.append("audio_direction")

    has_direct = any(
        value in tags
        for value in ("performance_action", "object_interaction", "appearance_state")
    )
    has_audio = "audio_direction" in tags
    has_media = "screen_media" in tags
    has_structural = "transition_temporal" in tags or "camera_direction" in tags
    has_conditional = "production_note" in tags

    if has_conditional:
        visibility = "conditional" if not (has_direct or has_audio or has_media) else "mixed"
    elif sum((has_direct, has_audio, has_media)) > 1:
        visibility = "mixed"
    elif has_audio:
        visibility = "audio_only"
    elif has_media:
        visibility = "onscreen_media"
    elif has_direct:
        visibility = "direct_visual"
    elif has_structural:
        visibility = "structural"
    else:
        visibility = default_visibility

    return {
        "marker": marker,
        "rawText": f"{marker}{direction_text}" if marker else direction_text,
        "directionText": direction_text,
        "semanticSourceStart": source_start,
        "semanticSourceEnd": source_start + len(direction_text),
        "directionTags": tags,
        "visibilitySemantics": visibility,
        "embeddedDialogue": embedded_dialogue,
        "visualChangeCandidate": "appearance_state" in tags,
        "formSplitDecision": "unresolved" if "appearance_state" in tags else None,
    }


def compile_stage_direction(text: str) -> dict[str, Any] | None:
    """Compile a △/▲ line into non-destructive semantic routing hints."""

    match = TRIANGLE_DIRECTION_RE.match(text)
    if not match:
        return None
    return _compile_direction_text(
        match.group("text"),
        marker=match.group("marker"),
        default_visibility="mixed_or_unknown",
        semantic_source_start=match.start("text"),
    )


def compile_action_line(text: str) -> dict[str, Any]:
    """Compile an ordinary in-scene action line with the stage vocabulary.

    Screenplay action prose is normally intended to describe the image even
    when authors omit △/▲.  Audio, media, structural and conditional patterns
    still override that fallback, so the label is a high-recall routing hint and
    never a production decision.
    """

    return _compile_direction_text(
        text,
        marker=None,
        default_visibility="direct_visual_candidate",
        semantic_source_start=0,
    )


def compile_bracket_annotation(text: str) -> dict[str, Any] | None:
    """Route a non-scene 【...】 block without treating it as a speaker or scene."""

    match = BRACKET_SCENE_RE.match(text)
    if not match or parse_scene_heading(text) is not None:
        return None
    raw_body = match.group("body")
    body_leading = len(raw_body) - len(raw_body.lstrip())
    body = raw_body.strip()
    source_start = match.start("body") + body_leading
    tags = ["bracket_annotation"]
    has_transition = bool(_TRANSITION_RE.search(body) or "插入闪回" in body)
    has_audio = bool(_AUDIO_RE.search(body) or re.match(r"^(?:音效|声音|BGM|SFX)\s*[：:]", body, re.I))
    has_ui = bool(_BRACKET_UI_RE.search(body) or _SCREEN_MEDIA_RE.search(body))
    if has_transition:
        tags.append("transition_temporal")
    if has_audio:
        tags.append("audio_direction")
    if has_ui:
        tags.append("screen_media")
    if sum((has_transition, has_audio, has_ui)) > 1:
        visibility = "mixed"
    elif has_transition:
        visibility = "structural"
    elif has_audio:
        visibility = "audio_only"
    elif has_ui:
        visibility = "onscreen_media"
    else:
        visibility = "mixed_or_unknown"
    return {
        "marker": None,
        "rawText": text.strip(),
        "directionText": body,
        "semanticSourceStart": source_start,
        "semanticSourceEnd": source_start + len(body),
        "directionTags": tags,
        "visibilitySemantics": visibility,
        "embeddedDialogue": None,
        "visualChangeCandidate": False,
        "formSplitDecision": None,
    }
