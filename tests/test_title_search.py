import json
import shutil
import subprocess
import tempfile
import unittest
from collections import defaultdict
from pathlib import Path

from journaldb import ROOT, DEFAULT_DB
from journaldb.acronyms import title_acronyms
from journaldb.query import connect, search
from journaldb.title_search import TitleIndex, stem

QUERIES = [
    "marketing journal", "Journal of Marketing", "economical", "economics review", "journal of economic",
    "econ", "markting journal", "psycology and marketing", "finanical economics", "consumr research",
    "managment science", "tourism managemnt", "hospitalty", "food quality", "ejm", "E.J.M.", "jcps",
    "the accounting review", "management & accounting", "économie", "revue", "zzzzzzzzzzzz", "of the",
]

NODE_RUNNER = r"""
const fs = require('fs');
const search = require(process.argv[2]);
const input = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const index = search.build(input.records);
const out = {};
for (const query of input.queries) {
  const prepared = index.prepare(query);
  const hits = input.records.filter(r => index.hit(r.journal_id, prepared)).map(r => [index.rank(r.journal_id, prepared), r.journal_id]);
  hits.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  out[query] = { hits, corrections: prepared.corrections };
}
process.stdout.write(JSON.stringify(out));
"""


class TitleSearchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.con = connect()

    @classmethod
    def tearDownClass(cls):
        cls.con.close()

    def titles(self, query, **params):
        return [row["title"].casefold() for row in search(self.con, q=query, limit=500, **params)["results"]]

    def test_stems_join_word_forms(self):
        for group in (("economics", "economical", "economic", "economy", "economies"),
                      ("marketing", "market", "markets"), ("management", "manager", "managerial"),
                      ("journal", "journals"), ("studies", "study"), ("science", "sciences")):
            self.assertEqual(len({stem(word) for word in group}), 1, group)
        self.assertNotEqual(stem("economics"), stem("econometrics"))

    def test_title_only_matching(self):
        results = search(self.con, q="marketing journal", limit=500)["results"]
        titles = [row["title"].casefold() for row in results]
        self.assertIn("journal of marketing", titles)
        # Subject labels no longer pull in journals whose titles lack the words.
        self.assertNotIn("baltic journal of management", titles)
        for row in results:
            aliases = " ".join(r[0] for r in self.con.execute("SELECT normalized_title FROM aliases WHERE journal_id=?", (row["journal_id"],)))
            self.assertIn("market", aliases, row["title"])

    def test_word_forms_and_relevance_order(self):
        self.assertGreater(search(self.con, q="economical")["total"], 0)
        self.assertEqual(self.titles("Journal of Marketing")[0], "journal of marketing")
        top = self.titles("marketing journal")[:5]
        self.assertTrue(all(title.startswith("marketing journal") or "marketing journal" in title or title == "journal of marketing" or title.endswith("marketing journal") for title in top[:2]))

    def test_title_sort_with_query_is_tiered_then_alphabetical(self):
        from journaldb import DEFAULT_DB
        from journaldb.title_search import index_for
        index = index_for(DEFAULT_DB)
        prepared = index.prepare("academy")
        rows = search(self.con, q="academy", limit=500)["results"]
        keys = [(index.rank(row["journal_id"], prepared), row["title"].casefold()) for row in rows]
        self.assertEqual(keys, sorted(keys))

    def test_typo_correction(self):
        result = search(self.con, q="markting journal", limit=5)
        self.assertEqual(result["corrections"], [{"from": "markting", "to": "marketing"}])
        self.assertEqual(result["results"], search(self.con, q="marketing journal", limit=5)["results"])
        self.assertEqual(search(self.con, q="finanical economics")["corrections"], [{"from": "finanical", "to": "financial"}])
        for query in ("jcps", "ejm", "economical", "Journal of Marketing", "0950-3293"):
            self.assertNotIn("corrections", search(self.con, q=query), query)

    def test_static_matches_server(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node is not installed")
        aliases, acronyms = defaultdict(set), defaultdict(set)
        rows = self.con.execute("SELECT journal_id, title, normalized_title FROM aliases").fetchall()
        for row in rows:
            aliases[row["journal_id"]].add(row["normalized_title"])
            acronyms[row["journal_id"]].update(title_acronyms(row["title"]))
        records = [{"journal_id": row["journal_id"], "title": row["title"], "normalized_aliases": sorted(aliases[row["journal_id"]]),
                    "search_acronyms": sorted(acronyms[row["journal_id"]])}
                   for row in self.con.execute("SELECT journal_id, title FROM catalogue")]
        index = TitleIndex((row["journal_id"], row["title"]) for row in rows)
        expected = {}
        for query in QUERIES:
            prepared = index.prepare(query)
            hits = sorted([index.rank(record["journal_id"], prepared), record["journal_id"]]
                          for record in records if index.hit(record["journal_id"], prepared))
            expected[query] = {"hits": hits, "corrections": prepared.corrections}
        with tempfile.TemporaryDirectory() as tmp:
            data, runner = Path(tmp) / "input.json", Path(tmp) / "runner.cjs"
            data.write_text(json.dumps({"records": records, "queries": QUERIES}), encoding="utf-8")
            runner.write_text(NODE_RUNNER, encoding="utf-8")
            output = subprocess.run([node, str(runner), str(ROOT / "web" / "title-search.js"), str(data)],
                                    capture_output=True, text=True, encoding="utf-8", check=True).stdout
        actual = json.loads(output)
        for query in QUERIES:
            self.assertEqual(actual[query]["corrections"], expected[query]["corrections"], query)
            self.assertEqual(actual[query]["hits"], expected[query]["hits"], query)


if __name__ == "__main__":
    unittest.main()
