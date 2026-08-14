"""Deterministic world-fact retrieval for one formal visual asset."""

from __future__ import annotations

import hashlib
import re
import unicodedata
from collections import defaultdict
from typing import Iterable


WORLD_CONTEXT_VERSION = 1
MAX_RELEVANT_FACTS = 8
MAX_POSTING_SIZE = 40
MIN_RELEVANCE_SCORE = 24

ENUM_GROUPS = {
    "cold_environment": ("冻土", "严寒", "寒冷", "极寒", "低温", "零下", "冰雪", "暴雪", "失温", "霜冻"),
    "hot_environment": ("炎热", "高温", "酷热", "烈日", "干旱", "沙漠", "热浪", "中暑"),
    "water_environment": ("海洋", "海域", "水下", "河流", "湖泊", "沼泽", "潮汐", "洪水"),
    "ecology": ("生态", "森林", "荒原", "植被", "野兽", "怪物", "丧尸", "变异", "污染"),
    "shelter": ("庇护所", "营地", "基地", "堡垒", "避难所", "安全区", "壁炉"),
    "resource": ("资源", "矿物", "食物", "水源", "能源", "材料", "补给", "采集", "开采"),
    "technology": ("科技", "机械", "系统", "设备", "装置", "能源", "网络", "人工智能"),
    "magic": ("魔法", "法术", "灵力", "灵气", "符文", "咒术", "神力", "异能"),
    "faction_order": ("组织", "阵营", "宗门", "军队", "阶层", "制度", "禁令", "统治", "权限"),
    "material_craft": ("织物", "皮革", "金属", "木材", "石材", "玻璃", "陶瓷", "合金", "工艺"),
}

REGEX_GROUPS = {
    "temperature": re.compile(r"(?:零下|负\s*\d+|低温|严寒|极寒|寒冷|冻土|冰雪|失温)"),
    "heat": re.compile(r"(?:高温|炎热|酷热|烈日|热浪|中暑|干旱)"),
    "weather": re.compile(r"(?:暴雪|暴雨|风暴|台风|雷暴|沙尘|极端天气|潮汐|洪水)"),
    "resource_limit": re.compile(r"(?:资源|补给|材料|能源|食物|水源).{0,12}(?:稀缺|丰富|有限|短缺|供给|开采|采集)"),
    "environmental_hazard": re.compile(r"(?:怪物|丧尸|变异|污染|辐射|毒素|失温|中暑|腐蚀|侵蚀)"),
    "technology_rule": re.compile(r"(?:系统|科技|机械|设备|装置|能源|网络).{0,12}(?:限制|权限|失效|驱动|运行|供能|控制)"),
    "stage_boundary": re.compile(r"(?:此前|之后|初期|后期|阶段|转变|升级前|升级后|失效前|失效后)"),
}

TOKEN_RE = re.compile(r"[a-z][a-z0-9_-]{1,}|\d+(?:\.\d+)?|[\u3400-\u9fff]{2,}", re.IGNORECASE)
STOP_TOKENS = {
    "一个", "一种", "以及", "其中", "目前", "当前", "主要", "可以", "能够", "需要", "通过",
    "进行", "形成", "具有", "使用", "存在", "相关", "明确", "信息", "剧本", "设定", "规则",
    "成员", "区域", "环境", "世界", "其他", "长期", "整体", "不同", "相对", "稳定", "条件",
}


def _compact(value: object) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).casefold()
    return re.sub(r"[\s\W_]+", "", text, flags=re.UNICODE)


def _tokens(value: object) -> set[str]:
    text = unicodedata.normalize("NFKC", str(value or "")).casefold()
    result: set[str] = set()
    for match in TOKEN_RE.finditer(text):
        token = match.group(0)
        if re.fullmatch(r"[\u3400-\u9fff]+", token):
            for width in (2, 3, 4):
                result.update(token[index:index + width] for index in range(len(token) - width + 1))
        else:
            result.add(token)
    return {token for token in result if token not in STOP_TOKENS}


def _feature_groups(text: str) -> tuple[set[str], set[str]]:
    compact = _compact(text)
    enums = {
        group for group, terms in ENUM_GROUPS.items()
        if any(_compact(term) in compact for term in terms)
    }
    regexes = {group for group, pattern in REGEX_GROUPS.items() if pattern.search(text)}
    return enums, regexes


def _asset_corpus(asset: dict[str, object]) -> tuple[str, list[str]]:
    exact_fields = [str(asset.get("assetName", "")), *map(str, asset.get("aliases", []))]
    faction = str(asset.get("faction", ""))
    if faction:
        exact_fields.extend(part.strip() for part in re.split(r"[｜（）()]", faction) if part.strip())
    corpus = "\n".join([
        *exact_fields,
        str(asset.get("scriptSetting", "")),
    ])
    return corpus, exact_fields


def _fact_id(item: str, content: str) -> str:
    digest = hashlib.sha256(f"{item}\0{content}".encode("utf-8")).hexdigest()[:16]
    return f"WF-{digest}"


def _already_covered(
    content: str,
    fact_tokens: set[str],
    asset_compact: str,
    global_compact: str,
    supplied_tokens: set[str],
) -> bool:
    compact = _compact(content)
    if compact and (compact in asset_compact or compact in global_compact):
        return True
    if len(fact_tokens) < 6:
        return False
    return len(fact_tokens & supplied_tokens) / len(fact_tokens) >= 0.92


def _prepare_index(world_records: Iterable[dict[str, str]]) -> dict[str, object]:
    records = [dict(record) for record in world_records]
    features = []
    postings: dict[str, list[int]] = defaultdict(list)
    enum_postings: dict[str, list[int]] = defaultdict(list)
    regex_postings: dict[str, list[int]] = defaultdict(list)
    for index, record in enumerate(records):
        item, content = record["item"], record["content"]
        text = f"{item}\n{content}"
        anchor = item.split("｜", 1)[0].strip()
        tokens = _tokens(text)
        enums, regexes = _feature_groups(text)
        features.append({
            "index": index, "record": record, "text": text,
            "compact": _compact(text), "anchor": anchor, "anchorCompact": _compact(anchor),
            "tokens": tokens, "contentTokens": _tokens(content),
            "enums": enums, "regexes": regexes,
        })
        for token in tokens:
            postings[token].append(index)
        for group in enums:
            enum_postings[group].append(index)
        for group in regexes:
            regex_postings[group].append(index)
    return {
        "records": records, "features": features, "postings": postings,
        "enumPostings": enum_postings, "regexPostings": regex_postings,
    }


def _context_from_index(
    asset: dict[str, object], index_data: dict[str, object], global_frame: str,
) -> dict[str, object]:
    records = index_data["records"]
    features = index_data["features"]
    postings = index_data["postings"]
    enum_postings = index_data["enumPostings"]
    regex_postings = index_data["regexPostings"]
    asset_text, exact_fields = _asset_corpus(asset)
    asset_compact, asset_tokens = _compact(asset_text), _tokens(asset_text)
    global_compact = _compact(global_frame)
    supplied_tokens = asset_tokens | _tokens(global_frame)
    asset_enums, asset_regexes = _feature_groups(asset_text)
    candidate_indexes: set[int] = set()
    anchor_hits: set[int] = set()
    for feature in features:
        anchor = feature["anchorCompact"]
        if len(anchor) >= 2 and anchor in asset_compact:
            anchor_hits.add(feature["index"])
            candidate_indexes.add(feature["index"])
    for token in asset_tokens:
        posting = postings.get(token, [])
        if 0 < len(posting) <= MAX_POSTING_SIZE:
            candidate_indexes.update(posting)
    for group in asset_enums:
        posting = enum_postings.get(group, [])
        if 0 < len(posting) <= MAX_POSTING_SIZE:
            candidate_indexes.update(posting)
    for group in asset_regexes:
        posting = regex_postings.get(group, [])
        if 0 < len(posting) <= MAX_POSTING_SIZE:
            candidate_indexes.update(posting)

    ranked = []
    duplicate_count = 0
    for index in sorted(candidate_indexes):
        feature = features[index]
        score, reasons, channel_count = 0, [], 0
        if index in anchor_hits:
            score += 100
            reasons.append(f"anchor_exact:{feature['anchor']}")
            channel_count += 1
        exact_matches = [
            value for value in exact_fields
            if len(_compact(value)) >= 2 and _compact(value) in feature["compact"]
        ]
        if exact_matches:
            score += 50
            reasons.append(f"field_exact:{exact_matches[0]}")
            channel_count += 1
        shared_tokens = [
            token for token in asset_tokens & feature["tokens"]
            if 0 < len(postings[token]) <= MAX_POSTING_SIZE
        ]
        shared_tokens.sort(key=lambda token: (len(postings[token]), -len(token), token))
        if shared_tokens:
            token_score = min(36, sum(
                6 + min(4, len(token)) + (4 if len(postings[token]) == 1 else 0)
                for token in shared_tokens[:5]
            ))
            score += token_score
            reasons.append(f"normalized_overlap:{'/'.join(shared_tokens[:3])}")
            channel_count += 1
        enum_hits = sorted(asset_enums & feature["enums"])
        if enum_hits:
            score += min(24, 12 * len(enum_hits))
            reasons.extend(f"enum:{group}" for group in enum_hits[:2])
            channel_count += 1
        regex_hits = sorted(asset_regexes & feature["regexes"])
        if regex_hits:
            score += min(16, 8 * len(regex_hits))
            reasons.extend(f"regex:{group}" for group in regex_hits[:2])
            channel_count += 1
        if score < MIN_RELEVANCE_SCORE or (index not in anchor_hits and not exact_matches and channel_count < 2):
            continue
        record = feature["record"]
        if _already_covered(
            record["content"], feature["contentTokens"], asset_compact,
            global_compact, supplied_tokens,
        ):
            duplicate_count += 1
            continue
        ranked.append({
            "factId": _fact_id(record["item"], record["content"]),
            "item": record["item"],
            "content": record["content"],
            "containsStageBoundary": "stage_boundary" in feature["regexes"],
            "relevanceScore": score,
            "matchedBy": reasons[:6],
            "_index": index,
        })
    ranked.sort(key=lambda value: (-value["relevanceScore"], value["_index"], value["factId"]))
    matched_count = len(ranked)
    selected = [{key: value for key, value in fact.items() if key != "_index"}
                for fact in ranked[:MAX_RELEVANT_FACTS]]
    return {
        "version": WORLD_CONTEXT_VERSION,
        "assetId": asset["assetId"],
        "scope": {
            "category": asset["category"],
            "firstRequiredEpisode": asset["firstRequiredEpisode"],
            "firstRequiredOrder": asset["firstRequiredOrder"],
        },
        "globalFrame": global_frame,
        "relevantWorldFacts": selected,
        "retrievalSummary": {
            "sourceFactCount": len(records),
            "matchedFactCount": matched_count,
            "selectedFactCount": len(selected),
            "omittedAsDuplicate": duplicate_count,
            "truncated": matched_count > len(selected),
        },
    }


def build_world_context(
    asset: dict[str, object],
    world_records: Iterable[dict[str, str]],
    global_frame: str,
) -> dict[str, object]:
    """Return a bounded, auditable context package without model judgment."""
    return _context_from_index(asset, _prepare_index(world_records), global_frame)


def attach_world_contexts(
    assets: Iterable[dict[str, object]],
    world_records: Iterable[dict[str, str]],
    global_frame: str,
) -> list[dict[str, object]]:
    index_data = _prepare_index(world_records)
    return [
        {**asset, "worldContext": _context_from_index(asset, index_data, global_frame)}
        for asset in assets
    ]
