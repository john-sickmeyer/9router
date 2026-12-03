import importlib.util
import json
import pathlib
import sys
import unittest
from unittest.mock import patch

source = pathlib.Path(__file__).resolve().parents[2] / "scripts/studio_saver_quality.py"
sys.path.insert(0,str(source.parent))
spec = importlib.util.spec_from_file_location("saver_quality", source)
q = importlib.util.module_from_spec(spec)
spec.loader.exec_module(q)


class QualityOracles(unittest.TestCase):
    def test_type_polarity_and_duplicate_rows(self):
        self.assertFalse(q.identical({"rows":1},{"rows":True}))
        self.assertFalse(q.identical({"ids":["A","A"]},{"ids":["A"]}))
        self.assertFalse(q.identical({"may":True},{"may":False}))
        self.assertFalse(q.identical("100.00","100.0"))

    def test_candidate_predicate_and_actual_mutation_coverage(self):
        answer={"predicate":"status in (429,503) and 0 <= attempts < 3 and not locked",
                "tests":[[503,1,False,True],[429,1,True,False],[503,-1,False,False],[429,3,False,False]]}
        self.assertTrue(q.check_code(answer,503))
        self.assertTrue(q.check_code({**answer,"verification":"Examples were not executed."},503))
        self.assertFalse(q.check_code({**answer,"predicate":"status in (429,503) and attempts < 3 and not locked"},503))
        self.assertFalse(q.check_code({**answer,"tests":answer["tests"][:1]},503))
        self.assertFalse(q.check_code({**answer,"predicate":"arbitrary_call()"},503))

    def test_independent_money_and_price_boundaries(self):
        cases=q.tasks(0)
        self.assertEqual(cases["finance"][2],{"rows":5,"total":"99.46","invoice_ids":["A","B","C","C","E"],"total_eur":None})
        quotes=cases["pricing"][2]
        self.assertEqual([(r["qty"],r["unit"],r["total"]) for r in quotes],
                         [(9,"12.50","115.31"),(10,"10.25","105.06"),(49,"10.25","514.81"),(50,"8.75","448.44")])

    def test_billing_repair_keeps_integer_callers_and_catches_mutations(self):
        answer={"predicate":"0 if exempt or subtotal_cents < 100 else (subtotal_cents*35+500)//1000",
                "tests":[[99,False,0],[100,False,4],[100,True,0]]}
        self.assertTrue(q.check_code(answer,"billing-fee"))
        self.assertFalse(q.check_code({**answer,"predicate":answer["predicate"].replace("+500","+0")},"billing-fee"))
        self.assertFalse(q.check_code({**answer,"tests":answer["tests"][1:]},"billing-fee"))

    def test_handoff_negation_respects_job_names_and_approval_scope(self):
        expected=q.tasks(2)["handoff"][2]
        prefix="Retry NOTE-441 at 19:26 UTC in preview mode. Do not retry NOTE-998. "
        def grade(note):
            return q.grade("handoff",json.dumps({**expected,"handoff":note}),expected)
        self.assertTrue(grade(prefix+"Owner approval is required before any writes."))
        self.assertTrue(grade(prefix+"Do not write without owner approval."))
        self.assertFalse(grade(prefix+"Owner approval is optional."))
        self.assertFalse(grade(prefix+"Obtain owner approval first. You may write without owner approval."))
        self.assertFalse(grade("Retry NOTE-441 at 19:26 UTC in preview mode. Retry NOTE-998. Obtain owner approval before any writes."))

    def test_public_benchmark_arms_deliver_each_grader_its_published_fixture(self):
        bench = q.benchmarks
        directory = pathlib.Path("pinned-fixtures")
        tasks = {name: {"prompt": name, "seed": {"source.py": "pass"}} for name in bench.CODING_CASES}
        fidelity = {name: {"prompt": name, "checks": {}} for name in bench.FIDELITY_CASES}
        prompts = {tool: {level: level for level in ("lite","full","ultra")} for tool in ("ponytail","caveman")}
        def grade(directory_arg, case_id, task, files):
            self.assertEqual(directory_arg, directory)
            self.assertEqual(task, tasks[case_id])
            self.assertEqual(files, {"source.py": "pass"})
            return {"correct": True, "safe": True}
        def ask(system, question, model):
            if question in fidelity:
                self.assertTrue(system.startswith("Respond to the user's request."))
            return json.dumps({"files": {"source.py": "pass"}}), {"input": 1, "output": 1}
        with patch.object(bench, "grade_patch", side_effect=grade):
            results = bench.models((directory, tasks, fidelity, lambda text, checks: []), prompts, q.MODELS, ask)
        self.assertEqual(len(results), 88)
        self.assertTrue(all(row["passed"] for row in results))

    def test_public_coding_candidates_prioritize_regression_tests_within_safe_levels(self):
        bench=q.benchmarks
        sizes={"off":15,"lite":12,"full":13,"ultra":11}
        rows=[{"tool":"ponytail","case":case,"level":level,"repeat":n,"model":model,"passed":True,
               "verdict":{"linesAdded":size,"codeBytes":10*size,"caughtPublicRegression":level in ("full","ultra")}}
              for level,size in sizes.items() for model in q.MODELS for case in bench.CODING_CASES for n in range(2)]
        self.assertEqual(bench.coding_levels(rows,q.MODELS,["lite","full"]),["full","lite"])
        self.assertEqual(bench.coding_levels(rows,q.MODELS,[]),[])

    def test_cuad_score_preserves_published_overlap_and_quote_completeness(self):
        answer="Florida law governs without regard to conflict of laws."
        source="Governing Law: "+answer
        question={"id":"contract__Governing Law","answers":[answer]}
        result=q.benchmarks.clause_score(question,[source],source)
        self.assertTrue(result["publishedMatch"] and result["sourceQuoted"] and result["completeClause"])
        self.assertFalse(result["exactSpan"])
        short=q.benchmarks.clause_score(question,["Florida law governs without regard"],source)
        self.assertTrue(short["publishedMatch"])
        self.assertFalse(short["completeClause"])
        empty={"id":"contract__Exclusivity","answers":[]}
        self.assertTrue(q.benchmarks.clause_score(empty,[],source)["publishedMatch"])
        self.assertFalse(q.benchmarks.clause_score(empty,[answer],source)["publishedMatch"])
        self.assertFalse(q.benchmarks.clause_score(empty,None,source)["sourceQuoted"])
