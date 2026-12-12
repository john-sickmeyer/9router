import copy
import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / 'scripts'))
from studio_health import CODEX, CLAUDE, SPEEDS, EFFORTS, catalog_contract, live_contract


class HealthTest(unittest.TestCase):
    def setUp(self):
        effort = {level: {'supported': True} for level in EFFORTS}
        self.models = [{'id': f'cx/{model}@{speed}'} for model in CODEX for speed in SPEEDS
                       if (model,speed) != ("gpt-6.3-astra","ultrafast")]
        self.models += [{'id': f'cc/{model}', 'capabilities': {'effort': copy.deepcopy(effort)}} for model in CLAUDE]
        self.state = {'choices': [
            {'id': f'{prefix}/{model}', 'efforts': EFFORTS, 'speeds': ['standard','fast'] if model == 'gpt-6.3-astra' else ['standard'], 'persistent': model == 'gpt-6.3-astra'}
            for prefix, models in [('cx', CODEX), ('cc', CLAUDE)] for model in models],
            'accounts': [{'id': 'codex-account', 'provider': 'codex'}, {'id': 'claude-account', 'provider': 'claude'}]}

    def check(self, baseline=None):
        return live_contract(self.state, json.dumps({'data': self.models}), baseline)

    def test_valid_contract_accepts_temporarily_stale_speed_eligibility(self):
        self.assertEqual(len(self.check()), 2)

    def test_removed_or_duplicate_alias_is_rejected(self):
        self.models[-1] = self.models[0]
        with self.assertRaisesRegex(RuntimeError, 'catalog'): self.check()

    def test_lost_astra_persistent_is_rejected(self):
        next(row for row in self.state['choices'] if row['id']=='cx/gpt-6.3-astra')['persistent'] = False
        with self.assertRaisesRegex(RuntimeError, 'Persistent'): self.check()

    def test_lost_claude_effort_is_rejected(self):
        self.models[-1]['capabilities']['effort']['max']['supported'] = False
        with self.assertRaisesRegex(RuntimeError, 'effort'): self.check()

    def test_accidentally_enabled_claude_fast_is_rejected(self):
        self.state['choices'][-1]['speeds'].append('fast')
        with self.assertRaisesRegex(RuntimeError, 'Fast account policy'): self.check()

    def test_multiple_fast_accounts_match_the_active_selection(self):
        self.state['claudeFastConfigured'] = True
        for choice in self.state['choices']:
            if choice['id'].startswith('cc/'):
                choice['speeds'].append('fast')
        for row in list(self.models):
            if row['id'].startswith('cc/'):
                self.models.append({**row, 'id': row['id'] + '@fast', 'display_name': 'Claude Fast',
                                    'studio_controls': {'speed': 'fast'}})
        fast_ids = ['claude-account', 'second-account']
        self.state['accounts'][1]['speeds'] = ['fast']
        self.state['accounts'].append({'id': fast_ids[1], 'provider': 'claude', 'speeds': ['fast']})
        self.state['claudeExtraUsageAccounts'] = [{'id': i, 'selected': True, 'active': True} for i in fast_ids]
        self.check()
        self.state['claudeExtraUsageAccounts'][1]['selected'] = False
        with self.assertRaisesRegex(RuntimeError, 'selected active accounts'): self.check()

    def test_lost_account_is_rejected(self):
        baseline = self.check()
        self.state['accounts'].pop()
        with self.assertRaisesRegex(RuntimeError, 'identities'): self.check(baseline)

    def test_api_identity_and_pool_policy_survive_updates(self):
        self.state['openaiPool'] = {'enabled': True, 'accounts': [{'id': 'api-account', 'provider': 'openai'}]}
        for model in self.models:
            if model['id'].startswith('cx/'): model['id'] = model['id'][3:]
        baseline = self.check()
        self.assertEqual(len(baseline), 3)
        self.state['openaiPool']['accounts'][0]['id'] = 'different-api-account'
        with self.assertRaisesRegex(RuntimeError, 'identities'): self.check(baseline)
        self.state['openaiPool']['accounts'][0]['id'] = 'api-account'
        self.state['openaiPool']['enabled'] = False
        for model in self.models:
            if model['id'].startswith('gpt-'): model['id'] = 'cx/' + model['id']
        with self.assertRaisesRegex(RuntimeError, 'disabled'): self.check(baseline)

    def test_preserves_kimi_catalog_and_all_account_identities(self):
        self.state['kimiModels'] = ['moonshot/kimi-k3.1-pro', 'moonshot/kimi-k3.1-pro-highspeed']
        self.models += [{'id': model} for model in self.state['kimiModels']]
        self.state['connectionIdentities'] = self.state['accounts'] + [{'id': 'kimi-account', 'provider': 'moonshot'}]
        baseline = self.check()
        self.assertEqual(len(baseline), 3)
        self.models.pop()
        with self.assertRaisesRegex(RuntimeError, 'catalog'): self.check(baseline)

    def test_lithos_account_requires_its_own_model_and_efforts(self):
        self.state['lithosModels'] = ['lithosai/kimi-k3.1-pro-ultra']
        with self.assertRaisesRegex(RuntimeError, 'catalog'): self.check()
        self.models.append({'id': self.state['lithosModels'][0], 'context_length': 1048576,
            'capabilities': {'vision': True, 'tools': True, 'effort': {level: {'supported': True} for level in ['low', 'high', 'max']}}})
        self.assertEqual(len(self.check()), 2)
        del self.models[-1]['capabilities']['effort']['max']
        with self.assertRaisesRegex(RuntimeError, 'LithosAI'): self.check()


if __name__ == '__main__': unittest.main()
