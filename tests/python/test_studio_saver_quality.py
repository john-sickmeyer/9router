import importlib.util
import pathlib
import unittest

source = pathlib.Path(__file__).resolve().parents[2] / "scripts/studio_saver_quality.py"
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
        self.assertFalse(q.check_code({**answer,"predicate":"status in (429,503) and attempts < 3 and not locked"},503))
        self.assertFalse(q.check_code({**answer,"tests":answer["tests"][:1]},503))
        self.assertFalse(q.check_code({**answer,"predicate":"arbitrary_call()"},503))

    def test_independent_money_and_price_boundaries(self):
        cases=q.tasks(0)
        self.assertEqual(cases["finance"][2],{"rows":5,"total":"99.46","invoice_ids":["A","B","C","C","E"],"total_eur":None})
        quotes=cases["pricing"][2]
        self.assertEqual([(r["qty"],r["unit"],r["total"]) for r in quotes],
                         [(9,"12.50","115.31"),(10,"10.25","105.06"),(49,"10.25","514.81"),(50,"8.75","448.44")])
