"""Read-only assertions for the approved Studio model/effort contract."""
import base64
import hashlib
import hmac
import json
import time
import urllib.error
import urllib.request

CODEX = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra']
CLAUDE = ['claude-opus-5-5', 'claude-fable-5-2']
SPEEDS = ['standard', 'fast', 'ultrafast']
EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
KIMI = ['moonshot/kimi-k3.1-pro', 'moonshot/kimi-k3.1-pro-highspeed']
GEMINI = [f"vx/gemini-4-{family}-{level}" for family in ("carbon", "hydrogen", "neon")
          for level in (("low", "medium", "high") if family == "carbon" else ("low", "medium", "high", "xhigh"))]
LITHOS_KIMI = 'lithosai/kimi-k3.1-pro-ultra'


def request(port, data_dir, path, payload=None, admin=False, headers=None):
    headers = {'Content-Type': 'application/json', **(headers or {})}
    if admin:
        def enc(value): return base64.urlsafe_b64encode(value).rstrip(b'=')
        body = enc(b'{"alg":"HS256","typ":"JWT"}') + b'.' + enc(json.dumps({
            'authenticated': True, 'iat': int(time.time()), 'exp': int(time.time()) + 120,
        }).encode())
        signature = enc(hmac.new((data_dir / 'jwt-secret').read_text().strip().encode(), body, hashlib.sha256).digest())
        headers['Cookie'] = 'auth_token=' + (body + b'.' + signature).decode()
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}',
        data=None if payload is None else json.dumps(payload).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


def catalog_contract(content, anthropic=False, pooled=False, kimi=False, lithos=False, claude_fast=False, gemini=False):
    models = json.loads(content)['data']
    expected = (CLAUDE if anthropic else
        [f'{"" if pooled else "cx/"}{model}@{speed}' for model in CODEX for speed in SPEEDS
         if not (model == 'gpt-6.3-astra' and speed == 'ultrafast')] + [f'cc/{model}' for model in CLAUDE])
    if claude_fast:
        expected = expected + [f'{"" if anthropic else "cc/"}{model}@fast' for model in CLAUDE]
    if gemini and not anthropic: expected += GEMINI
    if kimi and not anthropic: expected += KIMI
    if lithos and not anthropic: expected.append(LITHOS_KIMI)
    local = [model for model in models if model['id'] == 'local/deepseek-v4.1-flash-native']
    if local and not anthropic:
        if len(local) != 1 or local[0].get('context_length') != 65536:
            raise RuntimeError('Local DeepSeek catalog metadata is invalid')
        efforts = local[0].get('capabilities', {}).get('effort', {})
        if not all(efforts.get(level, {}).get('supported') for level in ['none', 'low', 'high', 'max']):
            raise RuntimeError('Local DeepSeek thinking metadata is incomplete')
        expected += ['local/deepseek-v4.1-flash-native']
    if sorted(model['id'] for model in models) != sorted(expected):
        raise RuntimeError('Model catalog no longer matches the approved Studio choices')
    for model in models:
        if model['id'] == LITHOS_KIMI:
            caps = model.get('capabilities', {})
            effort = caps.get('effort', {})
            if (model.get('context_length') != 1048576 or not caps.get('vision') or not caps.get('tools')
                    or not all(effort.get(level, {}).get('supported') for level in ['low', 'high', 'max'])):
                raise RuntimeError('LithosAI Kimi catalog metadata is incomplete')
        if model['id'].split('/')[-1].split('@')[0] in CLAUDE:
            if model['id'].endswith('@fast') and (not model.get('display_name', '').endswith(' Fast')
                    or model.get('studio_controls', {}).get('speed') != 'fast'):
                raise RuntimeError('Claude Fast picker entry has incomplete speed metadata')
            effort = model.get('capabilities', {}).get('effort', {})
            if not all(effort.get(level, {}).get('supported') for level in EFFORTS):
                raise RuntimeError('Claude effort metadata is incomplete')


def live_contract(status, catalog, baseline=None, validate_catalog=True):
    # An activation preflight may inspect the previous release before the new
    # model contract is live. Keep that read-only check compatible with the
    # previous catalog while enforcing the current contract after activation.
    if validate_catalog:
        claude_fast = status.get('claudeFastConfigured', False)
        catalog_contract(catalog, pooled=status.get('openaiPool', {}).get('enabled', False),
                         kimi=bool(status.get('kimiModels')), lithos=bool(status.get('lithosModels')), claude_fast=claude_fast,
                         gemini=bool(status.get('geminiModels')))
        expected = [f'cx/{model}' for model in CODEX] + [f'cc/{model}' for model in CLAUDE]
        choices = status['choices']
        if sorted(row['id'] for row in choices) != sorted(expected):
            raise RuntimeError('Studio control choices changed')
        for row in choices:
            if row['efforts'] != EFFORTS or 'standard' not in row['speeds']:
                raise RuntimeError('Studio speed/effort controls are incomplete')
            if row['id'] == 'cx/gpt-6.3-astra' and (row['speeds'] != ['standard','fast'] or not row.get('persistent')):
                raise RuntimeError('Astra speed or Persistent support changed')
            if row['id'].startswith('cc/') and row['speeds'] != (['standard','fast'] if claude_fast else ['standard']):
                raise RuntimeError('Claude picker does not match the configured Fast account policy')
        fast_accounts = {a['id'] for a in status['accounts'] if a['provider'] == 'claude' and 'fast' in a.get('speeds', [])}
        selections = status.get('claudeExtraUsageAccounts')
        if selections is None:
            if len(fast_accounts) > int(claude_fast):
                raise RuntimeError('Legacy Claude Fast account eligibility changed')
        else:
            allowed = {a['id'] for a in selections if a['selected'] and a['active'] and claude_fast}
            if fast_accounts != allowed:
                raise RuntimeError('Claude Fast account eligibility differs from the selected active accounts')
    pool = status.get('openaiPool', {})
    accounts = sorted((row['id'], row['provider']) for row in status.get('connectionIdentities', status['accounts'] + pool.get('accounts', [])))
    if baseline is not None and accounts != baseline:
        raise RuntimeError('Connected account identities changed during activation')
    if baseline is not None and any(provider == 'openai' for _, provider in baseline) and not pool.get('enabled'):
        raise RuntimeError('OpenAI API-first pool was disabled during activation')
    return accounts
