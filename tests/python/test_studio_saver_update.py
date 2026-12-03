import importlib.util
import io
import json
import pathlib
import tempfile
import unittest
from unittest import mock

source = pathlib.Path(__file__).resolve().parents[2]/"scripts/studio-saver-update.py"
spec = importlib.util.spec_from_file_location("saver_update",source)
u = importlib.util.module_from_spec(spec)
spec.loader.exec_module(u)


class SaverUpdates(unittest.TestCase):
    def setUp(self):
        self.directory=tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root=pathlib.Path(self.directory.name).resolve()
        self.addCleanup(mock.patch.stopall)
        mock.patch.object(u,"ROOT",self.root).start()
        mock.patch.object(u,"release",side_effect=lambda tool:{"tag":"v2.0.0","sha":"b"*40,"assets":[]}).start()
        self.manifest={"versions":{k:"v2.0.0" for k in u.REPOS}}
        mock.patch.object(u,"fingerprint",return_value=("b"*64,self.manifest)).start()
        old=self.root/"releases"/("a"*64)
        old.mkdir(parents=True)
        (old/"manifest.json").write_text(json.dumps({"versions":{k:"v1.0.0" for k in u.REPOS}}))
        u.change_current(old.name)
        self.old=old

    def test_failed_candidate_retains_every_incumbent(self):
        with mock.patch.object(u,"install_files",side_effect=ValueError("fixture quality failure")):
            with self.assertRaises(ValueError):
                u.update()
        self.assertEqual((self.root/"current").resolve(),self.old)
        self.assertEqual(json.loads((self.root/"status.json").read_text())["phase"],"held")

    def test_post_promotion_health_failure_restores_prior_release(self):
        new=self.root/"releases"/("b"*64)
        new.mkdir()
        (new/"quality.json").write_text("{}")
        (self.root/"service-managed").touch()
        with mock.patch.object(u,"service_health",side_effect=[None,ValueError("bad health")]):
            with self.assertRaises(ValueError):
                u.update()
        self.assertEqual((self.root/"current").resolve(),self.old)

    def test_current_release_skips_install_and_model_trials(self):
        mock.patch.object(u,"fingerprint",return_value=(self.old.name,self.manifest)).start()
        with mock.patch.object(u,"install_files") as install:
            u.update()
        install.assert_not_called()

    def test_health_rejects_an_old_bundle_with_the_same_headroom_version(self):
        response=io.BytesIO(b'{"mode":"verified-lossless-v1","version":"2.0.0"}')
        response.headers={"X-9Router-Saver-Service":"managed","X-9Router-Saver-Release":self.old.name}
        with mock.patch.object(u,"urlopen",return_value=response), self.assertRaisesRegex(ValueError,"different token saver release"):
            u.service_health("",self.manifest)
