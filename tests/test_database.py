import csv
import json
import sqlite3
import unittest
from pathlib import Path

from journaldb import ROOT, DEFAULT_DB, DEFAULT_SOURCE_DIR
from journaldb.build import issn, norm
from journaldb.query import connect, detail, filters, meta, search
from journaldb.acronyms import acronym_key, title_acronyms
from journaldb.classifications import current_taxonomy_paths, load_taxonomy, taxonomy_definition


class DatabaseTests(unittest.TestCase):
    def setUp(self):
        self.con = connect()

    def tearDown(self):
        self.con.close()

    def test_unified_taxonomy_path_algorithm(self):
        data = {"nodes": [
            {"id": "area-business", "parent_id": None, "label_en": "Business", "label_zh": "商业"},
            {"id": "asjc-marketing", "parent_id": "area-business", "label_en": "Marketing", "label_zh": "市场营销"},
            {"id": "ajg-marketing", "parent_id": "area-business", "label_en": "Marketing (AJG)", "label_zh": "市场营销（AJG）", "refines": ["asjc-marketing"]},
            {"id": "wos-business", "parent_id": "area-business", "label_en": "Business", "label_zh": "商业"}],
            "mappings": {"SJR": {"Marketing": ["asjc-marketing"]}, "AJG": {"MKT": ["ajg-marketing"]}, "ABDC": {"3506": ["ajg-marketing"]}, "WOS": {"BUSINESS": ["area-business"]}}}
        data["_nodes"] = {node["id"]: node for node in data["nodes"]}
        data["_normalized_mappings"] = {system: {" ".join(raw.casefold().split()): ids for raw, ids in mapping.items()}
                                        for system, mapping in data["mappings"].items()}
        paths = current_taxonomy_paths({"SJR": [{"areas": ["Business"], "categories": ["Marketing (Q1)"]}],
                                        "AJG": [{"field": "MKT"}], "ABDC": [{"field": "3506"}]}, {}, data)
        self.assertEqual(paths, [{"broad_id": "area-business", "subcategory_id": "ajg-marketing", "evidence": [
            {"system": "AJG", "edition": "2024", "field": "field", "value": "MKT", "relation": "direct"},
            {"system": "ABDC", "edition": "2025", "field": "field", "value": "3506", "relation": "direct"},
            {"system": "SJR", "edition": "2025", "field": "category", "value": "Marketing", "relation": "broader"},
            {"system": "SJR", "edition": "2025", "field": "area", "value": "Business", "relation": "broader"}]}])
        paths = current_taxonomy_paths({"JCR": [{"categories": [{"category": "BUSINESS"}]}]}, {}, data)
        self.assertIsNone(paths[0]["subcategory_id"])
        self.assertEqual(paths[0]["evidence"][0]["system"], "JCR")

    def test_unified_taxonomy_keeps_broad_evidence_for_each_finer_branch(self):
        data = {"nodes": [
            {"id": "area", "parent_id": None, "label_en": "Area", "label_zh": "领域"},
            {"id": "broad", "parent_id": "area", "label_en": "Broad", "label_zh": "宽泛"},
            {"id": "fine-a", "parent_id": "area", "label_en": "Fine A", "label_zh": "细分 A", "refines": ["broad"]},
            {"id": "fine-b", "parent_id": "area", "label_en": "Fine B", "label_zh": "细分 B", "refines": ["broad"]}],
            "mappings": {"SJR": {"Broad": ["broad"]}, "AJG": {"A": ["fine-a"], "B": ["fine-b"]}, "WOS": {}}}
        data["_nodes"] = {node["id"]: node for node in data["nodes"]}
        data["_normalized_mappings"] = {system: {" ".join(raw.casefold().split()): ids for raw, ids in mapping.items()}
                                        for system, mapping in data["mappings"].items()}
        paths = current_taxonomy_paths({"SJR": [{"areas": [], "categories": ["Broad (Q1)"]}],
                                        "AJG": [{"field": "A"}, {"field": "B"}]}, {}, data)
        self.assertEqual({path["subcategory_id"] for path in paths}, {"fine-a", "fine-b"})
        for path in paths:
            self.assertIn({"system": "SJR", "edition": "2025", "field": "category", "value": "Broad", "relation": "broader"}, path["evidence"])

    def test_unified_taxonomy_filters_after_rebuild(self):
        # The checked-in working database may predate the taxonomy schema;
        # this becomes an integration assertion immediately after a rebuild.
        if not (ROOT / "journaldb" / "taxonomy_data.json").is_file() or "taxonomy_paths" not in {r[1] for r in self.con.execute("PRAGMA table_info(catalogue)")}:
            self.skipTest("requires rebuilt taxonomy catalogue")
        taxonomy = load_taxonomy()
        marketing = taxonomy["mappings"].get("AJG", {}).get("MKT", [])
        self.assertTrue(marketing)
        leaf = marketing[0]
        broad = taxonomy["_nodes"][leaf]["parent_id"]
        results = search(self.con, broad_area=broad, subcategory=leaf, limit=500)
        self.assertGreater(results["total"], 0)
        for record in results["results"]:
            self.assertTrue(any(path["broad_id"] == broad and path["subcategory_id"] == leaf for path in record["taxonomy_paths"]))
        with self.assertRaises(ValueError):
            search(self.con, broad_area=leaf)
        with self.assertRaises(ValueError):
            search(self.con, subcategory="missing-node")
        wrong_broad = next(node["id"] for node in taxonomy["nodes"] if node.get("parent_id") is None and node["id"] != broad)
        with self.assertRaises(ValueError):
            search(self.con, broad_area=wrong_broad, subcategory=leaf)

    def test_acronym_search_and_ambiguity(self):
        expected = {"ejm": "EUROPEAN JOURNAL OF MARKETING",
                    "jcr": "JOURNAL OF CONSUMER RESEARCH",
                    "jmr": "JOURNAL OF MARKETING RESEARCH",
                    "jm": "JOURNAL OF MARKETING"}
        for query, title in expected.items():
            rows = search(self.con, q=query, limit=500)["results"]
            self.assertIn(title, {row["title"] for row in rows})
            # Every initials match precedes ordinary substring hits.
            matches = {row[0] for row in self.con.execute(
                "SELECT DISTINCT journal_id FROM aliases WHERE matches_acronym(title, ?)", (query,))}
            positions = [i for i, row in enumerate(rows) if row["journal_id"] in matches]
            self.assertEqual(positions, list(range(len(matches))))
        base = search(self.con, q="ejm", limit=500)
        self.assertGreater(len(base["results"]), 1)  # Do not collapse initials collisions.
        for query in ("EJM", "E.J.M.", "e j m", " E-J-M "):
            self.assertEqual(search(self.con, q=query, limit=500), base)
        filtered = search(self.con, q="ejm", abdc="A*", limit=500)
        self.assertIn("EUROPEAN JOURNAL OF MARKETING", {row["title"] for row in filtered["results"]})
        self.assertTrue(all(row["abdc"] == "A*" for row in filtered["results"]))

    def test_initials_are_derived_from_titles_only(self):
        self.assertEqual(set(title_acronyms("The Journal of Marketing")), {"jm", "tjom"})
        self.assertEqual(set(title_acronyms("The Accounting Review")), {"ar", "tar"})
        self.assertEqual(set(title_acronyms("European Journal of Marketing")), {"ejm", "ejom"})
        self.assertEqual(title_acronyms("Nature"), ())
        for query in ("j", "1234-5678", "%_%", "' OR 1=1 --"):
            self.assertEqual(acronym_key(query), "")
        self.assertEqual(search(self.con, q="zzzzzzzzzzzz")["total"], 0)

    def test_source_record_conservation(self):
        for source in self.con.execute("SELECT * FROM sources"):
            actual = self.con.execute("SELECT count(*) FROM observations WHERE source_id=?", (source["source_id"],)).fetchone()[0]
            self.assertEqual(source["row_count"], actual, source["source_id"])
        self.assertEqual(self.con.execute("SELECT sum(row_count) FROM sources").fetchone()[0], self.con.execute("SELECT count(*) FROM observations").fetchone()[0])
        for filename, delimiter in (("2025 Journal Impact Factor.txt", ","), ("scimagojr 2025.csv", ";"), ("FT50.txt", ","), ("UTD24.txt", ",")):
            with (DEFAULT_SOURCE_DIR / filename).open(encoding="utf-8-sig", newline="") as f:
                expected = len(list(csv.reader(f, delimiter=delimiter))) - 1
            actual = self.con.execute("SELECT sum(row_count) FROM sources WHERE filename=?", (filename,)).fetchone()[0]
            self.assertEqual(expected, actual)
        for filename in ("SCIE.csv", "SSCI.csv", "AHCI.csv", "ESCI.csv"):
            with (DEFAULT_SOURCE_DIR / filename).open(encoding="utf-8-sig", newline="") as f:
                expected = len(list(csv.reader(f))) - 1
            source = self.con.execute("SELECT * FROM sources WHERE filename=?", (filename,)).fetchone()
            self.assertIsNotNone(source)
            self.assertEqual((source["system"], source["edition"], source["metric_year"], source["row_count"]),
                             (Path(filename).stem, "undated", None, expected))
        self.assertEqual(self.con.execute("SELECT count(*) FROM sources WHERE duplicate_of IS NOT NULL").fetchone()[0], 1)

    def test_integrity_and_read_only(self):
        self.assertEqual(self.con.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertFalse(self.con.execute("PRAGMA foreign_key_check").fetchall())
        with self.assertRaises(sqlite3.OperationalError):
            self.con.execute("DELETE FROM metadata")

    def test_issn_check_digit_and_normalization(self):
        self.assertEqual(issn(" 00935301\t"), "0093-5301")
        self.assertEqual(issn("2445-4192\u200e"), "2445-4192")
        self.assertIsNone(issn("0093-5302"))
        self.assertIsNone(issn("N/A"))
        self.assertEqual(norm("The Accounting, Auditing & Accountability Journal"), norm("Accounting Auditing and Accountability Journal"))

    def test_exact_title_first_and_issn(self):
        result = search(self.con, q="Journal of Consumer Research")
        journal = result["results"][0]
        self.assertEqual(norm(journal["title"]), "journal of consumer research")
        ids = {r["journal_id"] for r in search(self.con, q="00935301")["results"]}
        self.assertIn(journal["journal_id"], ids)
        self.assertEqual((journal["abdc"], journal["ajg"], journal["ft50"], journal["utd24"]), ("A*", "4*", True, True))

    def test_current_abdc_never_backfills(self):
        wrong = self.con.execute("""SELECT count(*) FROM catalogue c WHERE c.abdc IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM observations o JOIN sources s USING(source_id)
          WHERE o.journal_id=c.journal_id AND s.system='ABDC' AND s.edition='2025'
            AND json_extract(o.metrics,'$.rating')=c.abdc)""").fetchone()[0]
        self.assertEqual(wrong, 0)
        old_only = self.con.execute("""SELECT count(*) FROM catalogue c WHERE c.abdc IS NULL
          AND EXISTS(SELECT 1 FROM observations o JOIN sources s USING(source_id)
          WHERE o.journal_id=c.journal_id AND s.system='ABDC' AND s.metric_year<2025)""").fetchone()[0]
        self.assertGreater(old_only, 0)

    def test_membership_and_combinations(self):
        stats = meta(self.con)["stats"]
        self.assertEqual((stats["ft50"], stats["utd24"]), (50, 24))
        results = search(self.con, abdc="A*", ajg="4*", utd24="1", ft50="1")
        self.assertGreater(results["total"], 10)
        for item in results["results"]:
            self.assertEqual((item["abdc"], item["ajg"], item["ft50"], item["utd24"]), ("A*", "4*", True, True))

    def test_multi_value_filters_use_union_with_cross_field_intersection(self):
        """Repeated/list/CSV choices are OR per field and AND across fields."""
        def ids(**params):
            where, values = filters(params)
            return {row[0] for row in self.con.execute("SELECT c.journal_id FROM catalogue c" + where, values)}

        a_star = ids(abdc="A*")
        a = ids(abdc="A")
        self.assertEqual(ids(abdc=["A*", "A"]), a_star | a)
        self.assertEqual(ids(abdc=" A*, A ,A* "), a_star | a)
        q1 = ids(jcr_quartile="Q1")
        q2 = ids(jcr_quartile="Q2")
        self.assertEqual(ids(jcr_quartile=("Q1", "Q2")), q1 | q2)
        scie = ids(wos_index="SCIE")
        ssci = ids(wos_index="SSCI")
        self.assertEqual(ids(wos_index=["SCIE", "SSCI"]), scie | ssci)
        self.assertEqual(ids(abdc=["A*", "A"], ajg=["4*", "4"]),
                         (a_star | a) & (ids(ajg="4*") | ids(ajg="4")))
        # An empty explicit selection is intentionally unrestricted, so NULLs
        # remain in scope unlike choosing every real grade.
        self.assertEqual(ids(abdc=[]), ids())
        self.assertLess(len(ids(abdc=["A*", "A", "B", "C"])), len(ids()))
        for invalid in ({"abdc": ["A*", "D"]}, {"wos_index": "SCIE,JCR"},
                        {"jcr_quartile": ["Q1", "Q5"]}):
            with self.assertRaises(ValueError):
                filters(invalid)

    def test_multi_taxonomy_filters_keep_root_and_leaf_on_same_path(self):
        taxonomy = load_taxonomy()
        roots = [node["id"] for node in taxonomy["nodes"] if node.get("parent_id") is None]
        leaves = [node for node in taxonomy["nodes"] if node.get("parent_id")]
        self.assertTrue(roots and leaves)
        leaf = leaves[0]
        parent = leaf["parent_id"]
        result = search(self.con, broad_area=[parent], subcategory=[leaf["id"]], limit=500)
        for record in result["results"]:
            self.assertTrue(any(path["broad_id"] == parent and path["subcategory_id"] == leaf["id"]
                                for path in record["taxonomy_paths"]))
        other_root = next(root for root in roots if root != parent)
        with self.assertRaises(ValueError):
            search(self.con, broad_area=[other_root], subcategory=[leaf["id"]])
        # A leaf can still be queried directly by the API/CLI contract.
        direct = search(self.con, subcategory=leaf["id"], limit=500)
        for record in direct["results"]:
            self.assertTrue(any(path["subcategory_id"] == leaf["id"] for path in record["taxonomy_paths"]))

    def test_jcr_all_categories_and_sjr_decimal(self):
        journal = search(self.con, q="CA-A CANCER JOURNAL FOR CLINICIANS")["results"][0]
        self.assertEqual(journal["sjr"], 104.065)
        self.assertEqual(journal["impact_factor"], 685.2)
        journal = search(self.con, q="World Psychiatry")["results"][0]
        original = detail(self.con, journal["journal_id"])
        jcr = next(r for r in original["observations"] if r["system"] == "JCR")
        self.assertTrue(jcr["metrics"]["categories"][0]["rank"])
        multi = self.con.execute("SELECT journal_id FROM observations JOIN sources USING(source_id) WHERE system='JCR' AND json_array_length(metrics,'$.categories')>1 LIMIT 1").fetchone()[0]
        self.assertTrue(any(len(o["metrics"].get("categories", [])) > 1 for o in detail(self.con, multi)["observations"] if o["system"] == "JCR"))

    def test_wos_indexes_preserve_rows_and_support_filtering(self):
        stats = meta(self.con)["stats"]
        self.assertEqual(set(stats["wos_index_counts"]), {"SCIE", "SSCI", "AHCI", "ESCI"})
        self.assertTrue(all(count > 0 for count in stats["wos_index_counts"].values()))
        overlap = self.con.execute("SELECT journal_id FROM catalogue WHERE json_array_length(wos_indexes) > 1 LIMIT 1").fetchone()
        self.assertIsNotNone(overlap)
        journal = detail(self.con, overlap["journal_id"])
        self.assertGreater(len(journal["journal"]["wos_indexes"]), 1)
        self.assertIsInstance(journal["journal"]["languages"], list)
        for index in journal["journal"]["wos_indexes"]:
            filtered = search(self.con, q=journal["journal"]["title"], wos_index=index, limit=500)
            self.assertIn(journal["journal"]["journal_id"], {row["journal_id"] for row in filtered["results"]})
        wos = next(row for row in journal["observations"] if row["system"] in {"SCIE", "SSCI", "AHCI", "ESCI"})
        self.assertEqual(wos["edition"], "undated")
        self.assertIsNone(wos["metric_year"])
        self.assertEqual(wos["system"], wos["metrics"]["index"])
        self.assertIn("Publisher name", wos["raw"])
        self.assertEqual(wos["metrics"]["publisher"], wos["raw"]["Publisher name"].strip())
        self.assertIsInstance(wos["metrics"]["languages"], list)
        self.assertIsInstance(wos["metrics"]["categories"], list)
        supplied_issns = {issn(wos["raw"][key]) for key in ("ISSN", "eISSN")} - {None}
        self.assertTrue(supplied_issns & set(journal["journal"]["issns"]))

    def test_types_pagination_and_numeric_filters(self):
        page1 = search(self.con, source_type="journal", min_if="5", sort="impact_factor", order="desc", limit=5)
        page2 = search(self.con, source_type="journal", min_if="5", sort="impact_factor", order="desc", limit=5, offset=5)
        self.assertFalse({r["journal_id"] for r in page1["results"]} & {r["journal_id"] for r in page2["results"]})
        self.assertTrue(all(r["impact_factor"] >= 5 and r["source_type"] == "journal" for r in page1["results"]))
        self.assertGreater(search(self.con, source_type="book series")["total"], 0)

    def test_sjr_document_counts_filters_and_id_list(self):
        jm = search(self.con, q="0022-2429")["results"][0]
        sjr = [o for o in detail(self.con, jm["journal_id"])["observations"] if o["system"] == "SJR"][0]
        self.assertEqual(jm["total_docs"], int(sjr["raw"]["Total Docs. (2025)"]))
        self.assertEqual(jm["total_docs_3y"], int(sjr["raw"]["Total Docs. (3years)"]))
        self.assertEqual(jm["citable_docs_3y"], int(sjr["raw"]["Citable Docs. (3years)"]))
        ranged = search(self.con, min_docs="100", max_docs="200", sort="total_docs", order="desc", limit=50)
        self.assertGreater(ranged["total"], 0)
        values = [r["total_docs"] for r in ranged["results"]]
        self.assertTrue(all(100 <= value <= 200 for value in values))
        self.assertEqual(values, sorted(values, reverse=True))
        ids = [r["journal_id"] for r in ranged["results"][:3]]
        self.assertEqual({r["journal_id"] for r in search(self.con, id=ids)["results"]}, set(ids))
        for params in ({"min_docs": "NaN"}, {"max_docs": "-1"}, {"id": [f"x{n}" for n in range(101)]}):
            with self.assertRaises(ValueError):
                search(self.con, **params)

    def test_all_sort_fields_rank_values_and_keep_missing_last(self):
        """Every public sort has an explicit value contract in both directions."""
        ranks = {
            "abdc": {"A*": 1, "A": 2, "B": 3, "C": 4},
            "ajg": {"4*": 1, "4": 2, "3": 3, "2": 4, "1": 5},
            "jcr_quartile": {"Q1": 1, "Q2": 2, "Q3": 3, "Q4": 4},
            "cas_zone": {1: 1, 2: 2, 3: 3, 4: 4},
        }
        labels = {node["id"]: node.get("label_en", "") for node in taxonomy_definition()["nodes"]}

        def value(row, field):
            if field in ranks:
                return ranks[field].get(row[field])
            if field == "lists":
                return int(row["ft50"]) + int(row["utd24"])
            if field == "wos_indexes":
                return "\x1f".join(sorted(row[field], key=str.casefold)) or None
            if field == "subcategory":
                leaves = {labels.get(path.get("subcategory_id"), "") for path in row["taxonomy_paths"]}
                return "\x1f".join(sorted(leaves - {""}, key=str.casefold)) or None
            if field == "title":
                return row[field].casefold()
            return row[field]

        fields = ("title", "abdc", "ajg", "wos_indexes", "lists", "impact_factor",
                  "jcr_quartile", "sjr", "cas_zone", "subcategory")
        # This bounded query contains real values and nulls for all nullable
        # fields, allowing the whole result set to be checked rather than just a page.
        for field in fields:
            for order in ("asc", "desc"):
                # With a query, the title sort is by relevance tier first (test_title_search).
                params = {"ft50": 1} if field == "title" else {"q": "academy"}
                rows = search(self.con, sort=field, order=order, limit=500, **params)["results"]
                keys = [value(row, field) for row in rows]
                first_missing = next((index for index, key in enumerate(keys) if key is None), len(keys))
                self.assertTrue(all(key is not None for key in keys[:first_missing]), (field, order))
                self.assertTrue(all(key is None for key in keys[first_missing:]), (field, order))
                present = keys[:first_missing]
                # SQLite sorts the text composites with NOCASE.
                expected = sorted(present, key=lambda key: key.casefold() if isinstance(key, str) else key, reverse=order == "desc")
                self.assertEqual(present, expected, (field, order))

        page1 = search(self.con, q="academy", sort="abdc", limit=10, offset=0)["results"]
        page2 = search(self.con, q="academy", sort="abdc", limit=10, offset=10)["results"]
        self.assertFalse({row["journal_id"] for row in page1} & {row["journal_id"] for row in page2})

    def test_query_validation_and_literal_safety(self):
        for params in ({"sort": "title; DROP TABLE journals"}, {"sort": "unknown"}, {"order": "sideways"}, {"limit": 0}, {"offset": -1}, {"min_if": "NaN"}, {"abdc": "D"}, {"wos_index": "JCR"}):
            with self.assertRaises(ValueError):
                search(self.con, **params)
        search(self.con, q="' OR 1=1 --")
        self.assertEqual(search(self.con, q="%_%")["total"], 0)
        self.assertIsNone(detail(self.con, "no-such-id"))

    def test_bridged_identity_and_raw_preservation(self):
        matches = search(self.con, q="0951-3574")
        self.assertEqual(matches["total"], 1)
        original = detail(self.con, matches["results"][0]["journal_id"])
        systems = {r["system"] for r in original["observations"]}
        self.assertTrue({"JCR", "SJR", "ABDC", "AJG"} <= systems)
        sjr = next(r for r in original["observations"] if r["system"] == "SJR")
        self.assertIn("Publisher__2", sjr["raw"])

    def test_exports_have_same_entities_and_nulls(self):
        with (DEFAULT_DB.parent / "journals.csv").open(encoding="utf-8-sig", newline="") as f:
            count_csv = sum(1 for _ in csv.DictReader(f))
        with (DEFAULT_DB.parent / "journals.jsonl").open(encoding="utf-8") as f:
            rows = [json.loads(line) for line in f]
        self.assertEqual(count_csv, meta(self.con)["stats"]["journals"])
        self.assertEqual(len(rows), count_csv)
        self.assertIsInstance(rows[0]["issns"], list)
        self.assertTrue(any(r["impact_factor"] is None for r in rows))


if __name__ == "__main__":
    unittest.main()
