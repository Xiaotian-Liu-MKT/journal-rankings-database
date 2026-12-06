"""Build a self-contained GitHub Pages snapshot from the canonical SQLite DB."""
import gzip
import hashlib
import json
from collections import defaultdict
from pathlib import Path

from . import ROOT, DEFAULT_DB
from .build import dumps
from .acronyms import title_acronyms
from .query import connect, decode, meta
from .special_issues import DEFAULT_SPECIAL_ISSUES


def write_gzip(path, obj):
    data = dumps(obj).encode("utf-8")
    path.write_bytes(gzip.compress(data, compresslevel=9, mtime=0))


def export_site(database=DEFAULT_DB, destination=None):
    output = Path(destination or ROOT / "site")
    assets = output / "assets"
    details_dir = assets / "details"
    details_dir.mkdir(parents=True, exist_ok=True)
    con = connect(database)
    try:
        metadata = meta(con)
        aliases = defaultdict(list)
        normalized = defaultdict(set)
        acronyms = defaultdict(set)
        for row in con.execute("SELECT * FROM aliases ORDER BY title"):
            aliases[row["journal_id"]].append(row["title"])
            normalized[row["journal_id"]].add(row["normalized_title"])
            acronyms[row["journal_id"]].update(title_acronyms(row["title"]))
        entities = {}
        columns, rows = None, []
        for row in con.execute("SELECT * FROM catalogue ORDER BY title COLLATE NOCASE,journal_id"):
            obj = decode(row)
            jid = obj["journal_id"]
            obj["normalized_aliases"] = sorted(normalized[jid])
            obj["search_acronyms"] = sorted(acronyms[jid])
            if columns is None:
                columns = list(obj)
            rows.append([obj[k] for k in columns])
            entities[jid] = {k: v for k, v in obj.items() if k not in ("search_text", "normalized_aliases", "search_acronyms")}
        write_gzip(assets / "catalogue.json.gz", rows)
        shards = {f"{i:02x}": {} for i in range(256)}
        for jid, journal in entities.items():
            shards[jid[2:4]][jid] = {"journal": journal, "aliases": aliases[jid], "observations": []}
        for row in con.execute("""SELECT o.journal_id,s.system,s.edition,s.metric_year,
              o.source_id,s.filename source_file,o.source_sheet,o.source_row,o.title,
              o.match_method,o.metrics,o.raw,o.quality_flags
              FROM observations o JOIN sources s USING(source_id)
              ORDER BY s.system,s.metric_year DESC,o.source_row"""):
            obs = dict(row)
            jid = obs.pop("journal_id")
            for key in ("metrics", "raw", "quality_flags"):
                obs[key] = json.loads(obs[key])
            shards[jid[2:4]][jid]["observations"].append(obs)
        for shard, content in shards.items():
            write_gzip(details_dir / f"{shard}.json.gz", content)
        catalogue_hash = hashlib.sha256((assets / "catalogue.json.gz").read_bytes()).hexdigest()[:12]
        special_issues_bytes = DEFAULT_SPECIAL_ISSUES.read_bytes()
        (assets / "special-issues.json").write_bytes(special_issues_bytes)
        special_issues_hash = hashlib.sha256(special_issues_bytes).hexdigest()[:12]
        metadata.update({"columns": columns, "catalogue": "catalogue.json.gz", "catalogue_sha256": catalogue_hash, "special_issues": "special-issues.json", "special_issues_sha256": special_issues_hash, "detail_base": "details/", "detail_encoding": "gzip", "snapshot_version": 1})
        (assets / "manifest.json").write_text(dumps(metadata), encoding="utf-8")
        html = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
        html = html.replace("<head>", "<head>\n  <script>window.JOURNAL_STATIC=true;</script>", 1)
        # Keep one UI source for local API mode and static-hosted mode.
        if '<script src="static-client.js"></script>' not in html:
            html = html.replace("  <script>\n  (()=>", '  <script src="static-client.js"></script>\n  <script>\n  (()=>', 1)
        html = html.replace("LOCAL EDITION", "WEB EDITION")
        web_assets = ("i18n.js", "title-search.js", "static-client.js", "metric-info.js", "journal-title.js", "app.js", "help-popover.js", "help.css", "detail.css", "multi-select.js", "multi-select.css", "special-issues.js", "special-issues.css", "compare.js", "compare.css","brand/panda-throne.png", "brand/panda-emperor.png")
        for filename in web_assets:
            version = hashlib.sha256((ROOT / "web" / filename).read_bytes()).hexdigest()[:12]
            html = html.replace(f'src="{filename}"', f'src="{filename}?v={version}"')
            html = html.replace(f'href="{filename}"', f'href="{filename}?v={version}"')
        (output / "index.html").write_text(html, encoding="utf-8")
        for filename in web_assets:
            asset_path = output / filename
            asset_path.parent.mkdir(parents=True, exist_ok=True)
            asset_path.write_bytes((ROOT / "web" / filename).read_bytes())
        (output / ".nojekyll").write_text("", encoding="utf-8")
        guide = """# 期刊索引室静态数据接口

网页在 GitHub Pages 完全由浏览器运行，无独立搜索服务器。
所有数据保持源文件的版次含义，不代表已独立核验的最新官方数据。

- `assets/manifest.json`：字段顺序、来源、数据版本、统计。
- `assets/catalogue.json.gz`：gzip JSON 二维数组，按 manifest.columns 映射为对象。
- `assets/details/{前两位ID}.json.gz`：完整详情分片。ID 为 j_abc... 时分片为 ab。
- 浏览器界面提供多选组合查询与 CSV 下载；同字段所选值为 OR，不同字段为 AND，空选不限制。评级、分区、索引、出版类型和两级学科均可多选。静态站不提供 /api/journals HTTP 服务。
- 支持刊名首字母缩写（如 ejm），忽略大小写及连接词；缩写重名时保留全部候选。search_acronyms 为派生检索值，不是官方别名。
- manifest.taxonomy 提供统一学科节点；概览 taxonomy_paths 包含大类、细分类与 direct/broader 来源证据。网页按 broad_area/subcategory 筛选，subjects 仅作旧版辅助标签。映射以ASJC为骨架，由本项目归并AJG、ABDC FoR、SJR与JCR/WoS，不是官方跨体系对照表；不由宽类猜细类。

Python 读取当前站点数据（BASE 替换为该页面所在目录的 HTTPS 地址）：

```python
import gzip, json
from urllib.request import urlopen
BASE = 'https://xiaotian-liu-mkt.github.io/journal-rankings-database/'
manifest = json.load(urlopen(BASE + 'assets/manifest.json'))
payload = gzip.decompress(urlopen(BASE + 'assets/' + manifest['catalogue']).read())
records = [dict(zip(manifest['columns'], row)) for row in json.loads(payload)]
print([r for r in records if r['abdc']=='A*' and r['utd24']])
jid = next(r['journal_id'] for r in records if r['title']=='JOURNAL OF CONSUMER RESEARCH')
detail_url = BASE + 'assets/details/' + jid[2:4] + '.json.gz'
detail = json.loads(gzip.decompress(urlopen(detail_url).read()))[jid]
print(detail['observations'])
```

保留空值、0、False 的差别。JCR 学科分区见同一 categories 对象，不能将最佳分区归给所有学科。
`wos_indexes` 为 SCIE/SSCI/AHCI/ESCI 四份未标年份名录的匹配数组；`languages` 为出版语言。
四份名录的 edition 为 undated、metric_year 为 null，与 JCR 指标年份分开。空数组仅表示未匹配本地名录。
`total_docs` 为 SJR 2025 源表 Total Docs. (2025)，即 2025 年全部文献数（含社论、勘误等非研究条目）；`total_docs_3y`、`citable_docs_3y` 为近三年全部与可引文献数。SJR 未收录时为 null，不是 0。
"""
        (output / "AI_QUERY.md").write_text(guide, encoding="utf-8")
        total = sum(p.stat().st_size for p in output.rglob("*") if p.is_file())
        print(dumps({"site": str(output), "entities": len(rows), "detail_shards": len(shards), "bytes": total, "initial_catalogue_bytes": (assets / "catalogue.json.gz").stat().st_size}))
    finally:
        con.close()


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="导出 GitHub Pages 静态查询站点")
    parser.add_argument("--db", default=str(DEFAULT_DB))
    parser.add_argument("--output", default=str(ROOT / "site"))
    args = parser.parse_args()
    export_site(args.db, args.output)
