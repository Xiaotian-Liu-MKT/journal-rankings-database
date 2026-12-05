"""Read-only query layer shared by the CLI and HTTP interface."""
import json
import re
import sqlite3
from pathlib import Path

from . import DEFAULT_DB
from .build import norm
from .acronyms import acronym_key, matches_acronym, search_text
from .classifications import load_taxonomy, taxonomy_definition, taxonomy_metadata


SORT_FIELDS = ("title", "abdc", "ajg", "wos_indexes", "lists", "impact_factor",
               "jcr_quartile", "sjr", "total_docs", "cas_zone", "subcategory")

# These parameters deliberately accept more than one value.  They are shared
# by the Python API, repeated HTTP query parameters, and repeated CLI flags.
MULTI_FILTERS = ("abdc", "ajg", "cas", "jcr_quartile", "sjr_quartile",
                 "wos_index", "source_type", "broad_area", "subcategory", "id")
MAX_ID_FILTER = 100


def _json_list(value):
    """Return a JSON list from a catalogue value, or an empty list when absent."""
    try:
        value = json.loads(value) if isinstance(value, str) else value
    except (TypeError, json.JSONDecodeError):
        return []
    return value if isinstance(value, list) else []


def _wos_sort_key(value):
    indexes = [str(index) for index in _json_list(value) if index]
    return "\x1f".join(sorted(indexes, key=str.casefold)) or None


def _subcategory_sort_key(value, labels):
    """Canonical English leaf-label composite; root-only paths remain missing."""
    leaves = []
    for path in _json_list(value):
        if not isinstance(path, dict):
            continue
        label = labels.get(path.get("subcategory_id"))
        if label:
            leaves.append(label)
    return "\x1f".join(sorted(set(leaves), key=str.casefold)) or None


NOTES = [
    "所有版本与指标来自所提供的本地文件，未联网核验。JCR 年份按源文件 IF(2025) 表头保留。",
    "JCR 概览与筛选使用最佳分区；每个学科的分区和名次见详情。SJR 分区为源文件 SJR Best Quartile。",
    "中科院源文件仅有一个分区、Top、OA，未提供大类/小类或学科，不能据此推断。",
    "ABDC 概览仅取 2025 版，2010/2013/2016/2019/2022 历史版在详情中保留；未在 2025 版出现时不以旧评级填充。",
    "空值表示本地文件未提供或当前值冲突。FT50/UTD24 的 false 仅表示未匹配到本地名单，不代表官方未收录。",
    "SCImago 原始数据包含 journal、book series、conference and proceedings、trade journal，均保留 source_type。",
    "ISSN 优先并校验校验位；刊名只做严格标准化匹配，两个已知且不相交的 ISSN 集合不因同名自动合并。",
    "SCIE、SSCI、AHCI、ESCI 为无年份的本地 Web of Science 名录，独立于 JCR 指标版次；空数组仅表示未匹配本地名单。",
]


def connect(path=DEFAULT_DB):
    path = Path(path).resolve()
    if not path.is_file():
        raise FileNotFoundError(f"数据库不存在：{path}。请先运行 python -m journaldb build")
    con = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    con.create_function("matches_acronym", 2, matches_acronym, deterministic=True)
    # These UDFs only derive sort keys from the immutable catalogue JSON.  They
    # are registered per read-only connection and never update source data.
    labels = {node["id"]: node.get("label_en", "")
              for node in taxonomy_definition().get("nodes", [])}
    con.create_function("sort_wos_indexes", 1, _wos_sort_key, deterministic=True)
    con.create_function("sort_subcategory", 1,
                        lambda value: _subcategory_sort_key(value, labels), deterministic=True)
    return con


def decode(row):
    result = dict(row)
    for key in ("issns", "wos_indexes", "languages", "taxonomy_paths", "subjects", "quality_flags"):
        if key in result:
            result[key] = json.loads(result[key])
    for key in ("ft50", "utd24", "cas_top"):
        if result.get(key) is not None:
            result[key] = bool(result[key])
    return result


def like(value):
    return "%" + value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def multi_values(params, field):
    """Normalize scalar/repeated/CSV filter input without treating blanks as a choice."""
    raw = params.get(field)
    if raw is None:
        return []
    raw_values = raw if isinstance(raw, (list, tuple)) else (raw,)
    result = []
    for raw_value in raw_values:
        for value in str(raw_value).split(","):
            value = value.strip()
            if value and value not in result:
                result.append(value)
    return result


def placeholders(values):
    return ",".join("?" for _ in values)


def filters(params):
    clauses, values = [], []
    q = str(params.get("q", "")).strip()
    if len(q) > 500:
        raise ValueError("查询词最多 500 字符")
    q = search_text(q)
    if q:
        compact = re.sub(r"[\s-]", "", q).upper()
        if re.fullmatch(r"\d{7}[\dX]", compact):
            clauses.append("c.journal_id IN (SELECT journal_id FROM identifiers WHERE issn=?)")
            values.append(compact[:4] + "-" + compact[4:])
        else:
            # Literal substring plus normalized alias matching, never execute user FTS syntax.
            tokens = re.findall(r"\w+", norm(q), flags=re.UNICODE)
            fts = " AND ".join('"' + token.replace('"', '""') + '"*' for token in tokens)
            normalized = norm(q)
            acronym = acronym_key(q)
            clauses.append("(c.search_text LIKE ? ESCAPE '\\'" +
                           (" OR c.journal_id IN (SELECT journal_id FROM aliases WHERE normalized_title LIKE ? ESCAPE '\\')" if normalized else "") +
                           (" OR c.journal_id IN (SELECT journal_id FROM journal_search WHERE journal_search MATCH ?)" if fts else "") +
                           (" OR c.journal_id IN (SELECT journal_id FROM aliases WHERE matches_acronym(title, ?))" if acronym else "") + ")")
            values.append(like(q))
            if normalized:
                values.append(like(normalized))
            if fts:
                values.append(fts)
            if acronym:
                values.append(acronym)
    # Explicit journal_id list (the web compare tray's "selected only" view).
    ids = multi_values(params, "id")
    if ids:
        if len(ids) > MAX_ID_FILTER:
            raise ValueError(f"id 最多 {MAX_ID_FILTER} 个")
        clauses.append(f"c.journal_id IN ({placeholders(ids)})")
        values.extend(ids)
    allowed = {"abdc": ("A*", "A", "B", "C"), "ajg": ("4*", "4", "3", "2", "1"),
               "cas": ("1", "2", "3", "4"), "jcr_quartile": ("Q1", "Q2", "Q3", "Q4"),
               "sjr_quartile": ("Q1", "Q2", "Q3", "Q4"),
               "source_type": ("journal", "book series", "conference and proceedings", "trade journal")}
    for field, choices in allowed.items():
        selected = multi_values(params, field)
        if not selected:
            continue
        if any(value not in choices for value in selected):
            raise ValueError(f"{field} 必须为 {', '.join(choices)}")
        clauses.append("c." + ("cas_zone" if field == "cas" else field) + f" IN ({placeholders(selected)})")
        values.extend(selected)
    for field in ("ft50", "utd24"):
        value = params.get(field)
        if value is None or value == "":
            continue
        value = str(value)
        if value not in ("0", "1"):
            raise ValueError(f"{field} 必须为 0, 1")
        clauses.append("c." + field + "=?")
        values.append(value)
    wos_indexes = multi_values(params, "wos_index")
    if wos_indexes:
        if any(index not in ("SCIE", "SSCI", "AHCI", "ESCI") for index in wos_indexes):
            raise ValueError("wos_index 必须为 SCIE、SSCI、AHCI 或 ESCI")
        clauses.append(f"EXISTS(SELECT 1 FROM json_each(c.wos_indexes) WHERE value IN ({placeholders(wos_indexes)}))")
        values.extend(wos_indexes)
    if params.get("subject"):
        clauses.append("EXISTS(SELECT 1 FROM json_each(c.subjects) WHERE value LIKE ? ESCAPE '\\')")
        values.append(like(str(params["subject"])))
    broad_areas = multi_values(params, "broad_area")
    subcategories = multi_values(params, "subcategory")
    if broad_areas or subcategories:
        taxonomy = load_taxonomy()
        nodes = taxonomy["_nodes"]
        for broad_area in broad_areas:
            if broad_area not in nodes or nodes[broad_area].get("parent_id") is not None:
                raise ValueError("broad_area 必须是已知的一级分类 ID")
        for subcategory in subcategories:
            if subcategory not in nodes or nodes[subcategory].get("parent_id") is None:
                raise ValueError("subcategory 必须是已知的二级分类 ID")
            if broad_areas and nodes[subcategory].get("parent_id") not in broad_areas:
                raise ValueError("subcategory 不属于所选 broad_area")
        clauses.append("EXISTS(SELECT 1 FROM json_each(c.taxonomy_paths) WHERE " +
                       (f"json_extract(value,'$.broad_id') IN ({placeholders(broad_areas)})" if broad_areas else "1") +
                       (f" AND json_extract(value,'$.subcategory_id') IN ({placeholders(subcategories)})" if subcategories else "") + ")")
        values.extend(broad_areas)
        values.extend(subcategories)
    for field, op in (("min_docs", ">="), ("max_docs", "<=")):
        if params.get(field) in (None, ""):
            continue
        try:
            bound = float(params[field])
        except (ValueError, TypeError):
            raise ValueError(f"{field} 必须为非负有限数值") from None
        import math
        if not math.isfinite(bound) or bound < 0:
            raise ValueError(f"{field} 必须为非负有限数值")
        clauses.append(f"c.total_docs{op}?")
        values.append(bound)
    if params.get("min_if") not in (None, ""):
        try:
            minimum = float(params["min_if"])
        except (ValueError, TypeError):
            raise ValueError("min_if 必须为非负有限数值") from None
        import math
        if not math.isfinite(minimum) or minimum < 0:
            raise ValueError("min_if 必须为非负有限数值")
        clauses.append("c.impact_factor>=?")
        values.append(minimum)
    return (" WHERE " + " AND ".join(clauses) if clauses else ""), values


def selection(params):
    where, values = filters(params)
    sort = str(params.get("sort", "title"))
    if sort not in SORT_FIELDS:
        raise ValueError("sort 必须为 " + "、".join(SORT_FIELDS))
    order = str(params.get("order", "asc")).lower()
    if order not in ("asc", "desc"):
        raise ValueError("order 必须为 asc 或 desc")
    priority = ""
    if params.get("q") and sort == "title":
        # A full journal title should be the first result even if all query tokens
        # also occur in other journals' subject labels.
        priority = "NOT EXISTS(SELECT 1 FROM aliases a WHERE a.journal_id=c.journal_id AND a.normalized_title=?),"
        values.append(norm(search_text(params["q"])))
        acronym = acronym_key(params["q"])
        if acronym:
            priority += "NOT EXISTS(SELECT 1 FROM aliases a WHERE a.journal_id=c.journal_id AND matches_acronym(a.title, ?)),"
            values.append(acronym)
    expressions = {
        "title": "c.title COLLATE NOCASE",
        "abdc": "CASE c.abdc WHEN 'A*' THEN 1 WHEN 'A' THEN 2 WHEN 'B' THEN 3 WHEN 'C' THEN 4 END",
        "ajg": "CASE c.ajg WHEN '4*' THEN 1 WHEN '4' THEN 2 WHEN '3' THEN 3 WHEN '2' THEN 4 WHEN '1' THEN 5 END",
        "wos_indexes": "sort_wos_indexes(c.wos_indexes) COLLATE NOCASE",
        "lists": "(c.ft50 + c.utd24)",
        "impact_factor": "c.impact_factor",
        "jcr_quartile": "CASE c.jcr_quartile WHEN 'Q1' THEN 1 WHEN 'Q2' THEN 2 WHEN 'Q3' THEN 3 WHEN 'Q4' THEN 4 END",
        "sjr": "c.sjr",
        "total_docs": "c.total_docs",
        "cas_zone": "CASE c.cas_zone WHEN 1 THEN 1 WHEN 2 THEN 2 WHEN 3 THEN 3 WHEN 4 THEN 4 END",
        "subcategory": "sort_subcategory(c.taxonomy_paths) COLLATE NOCASE",
    }
    expression = expressions[sort]
    # Missing values are always after real values; the stable title/id suffix
    # keeps offset pagination deterministic even when a sort key is shared.
    suffix = "c.journal_id" if sort == "title" else "c.title COLLATE NOCASE ASC,c.journal_id"
    order_sql = f" ORDER BY {priority}({expression}) IS NULL,{expression} {order},{suffix}"
    return where, values, order_sql


def search(con, **params):
    where, values, order_sql = selection(params)
    try:
        limit, offset = int(params.get("limit", 50)), int(params.get("offset", 0))
    except (ValueError, TypeError):
        raise ValueError("limit 和 offset 必须为整数") from None
    if not 1 <= limit <= 500 or offset < 0:
        raise ValueError("limit 范围为 1–500，offset 不得为负")
    _, count_values = filters(params)
    total = con.execute("SELECT count(*) FROM catalogue c" + where, count_values).fetchone()[0]
    rows = con.execute("SELECT c.* FROM catalogue c" + where + order_sql + " LIMIT ? OFFSET ?", values + [limit, offset])
    results = []
    for row in rows:
        obj = decode(row)
        obj.pop("search_text", None)
        results.append(obj)
    return {"results": results, "total": total, "limit": limit, "offset": offset}


def detail(con, journal_id):
    row = con.execute("SELECT * FROM catalogue WHERE journal_id=?", (journal_id,)).fetchone()
    if row is None:
        return None
    journal = decode(row)
    journal.pop("search_text", None)
    observations = []
    for row in con.execute("""SELECT s.system,s.edition,s.metric_year,o.source_id,s.filename source_file,
                            o.source_sheet,o.source_row,o.title,o.match_method,o.metrics,o.raw,o.quality_flags
                            FROM observations o JOIN sources s USING(source_id) WHERE journal_id=?
                            ORDER BY s.system,s.metric_year DESC,o.source_row""", (journal_id,)):
        obj = dict(row)
        for key in ("metrics", "raw", "quality_flags"):
            obj[key] = json.loads(obj[key])
        observations.append(obj)
    return {"journal": journal, "aliases": [r[0] for r in con.execute("SELECT title FROM aliases WHERE journal_id=? ORDER BY title", (journal_id,))], "observations": observations}


def meta(con):
    stats = {"journals": con.execute("SELECT count(*) FROM journals").fetchone()[0],
             "records": con.execute("SELECT count(*) FROM observations").fetchone()[0],
             "sources": con.execute("SELECT count(*) FROM sources WHERE duplicate_of IS NULL").fetchone()[0],
             "files": con.execute("SELECT count(DISTINCT filename) FROM sources").fetchone()[0],
             "ft50": con.execute("SELECT sum(ft50) FROM catalogue").fetchone()[0],
             "utd24": con.execute("SELECT sum(utd24) FROM catalogue").fetchone()[0],
             "wos_index_counts": {index: con.execute("SELECT count(*) FROM catalogue WHERE EXISTS(SELECT 1 FROM json_each(wos_indexes) WHERE value=?)", (index,)).fetchone()[0]
                                  for index in ("SCIE", "SSCI", "AHCI", "ESCI")}}
    return {"stats": stats, "taxonomy": taxonomy_metadata(), "sources": [dict(r) for r in con.execute("SELECT * FROM sources ORDER BY system,metric_year DESC")],
            "notes": NOTES, "built_at": con.execute("SELECT value FROM metadata WHERE key='built_at'").fetchone()[0]}
