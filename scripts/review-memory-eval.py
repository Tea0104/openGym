"""Export the 14-column Feishu review sheet or score a completed copy (Python 3)."""
import argparse
import csv
import hashlib
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path


HEADERS = '用例编号 测试集 场景描述 输入数据 期望结果 实际输出 判定 错误类型 prompt版本 模型 测试日期 测试人 关联需求 备注'.split()


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def export_rows(folder):
    manifest = json.loads((folder / 'manifest.json').read_text('utf-8'))
    data = (folder / 'cases.jsonl').read_bytes()
    if hashlib.sha256(data).hexdigest() != manifest['casesSha256']:
        raise ValueError('Case snapshot does not match the run')
    cases = [json.loads(line) for line in data.splitlines()]
    raw = folder / 'responses.jsonl'
    results = {}
    for line in raw.read_bytes().splitlines() if raw.exists() else []:
        result = json.loads(line)
        if result['id'] in results or result['id'] not in {c['id'] for c in cases}:
            raise ValueError('Duplicate or unknown result ID')
        results[result['id']] = result
    rows = []
    for case in cases:
        result = results.get(case['id'])
        actual = date = model = ''
        note = '合成数据；待运行'
        if result:
            attempts = result['attempts']
            actual = attempts[-1]['text'] or ''
            model = attempts[-1]['model']
            date = datetime.fromisoformat(result['at'].replace('Z', '+00:00')).astimezone(timezone(timedelta(hours=8))).date().isoformat()
            note = '合成数据；调用 {} 轮；{}'.format(len(attempts), '通过格式校验，待人工复核' if result['ok'] else result['error'])
        rows.append(dict(zip(HEADERS, [case['id'], '长期训练记忆提炼', case['scenario'], compact(case['payload']),
            compact(case['expected']), actual, '', '', manifest['promptSha256'], model, date, '', 'M-6', note])))
    return rows, results


def score(file, expected_rows, results):
    with file.open(encoding='utf-8-sig', newline='') as stream:
        reader = csv.DictReader(stream)
        if reader.fieldnames != HEADERS:
            raise ValueError('Expected the 14 review columns')
        rows = list(reader)
    expected = {r['用例编号']: r for r in expected_rows}
    if len(rows) != len(expected) or {r['用例编号'] for r in rows} != set(expected):
        raise ValueError('Review must include each case exactly once')
    passed = reviewed = 0
    for row in rows:
        ident = row['用例编号']
        original = expected[ident]
        if any(row[k] != original[k] for k in ['输入数据', '期望结果', '实际输出', '模型', 'prompt版本']):
            raise ValueError('Review does not match run evidence: ' + ident)
        verdict = row['判定'].strip()
        if not verdict:
            continue
        result = results.get(ident)
        if not result or (not result['ok'] and result['error'] != 'unusable'):
            raise ValueError('Missing model evidence: ' + ident)
        if verdict not in ['正确', '错误'] or not row['测试人'].strip():
            raise ValueError('Verdict or reviewer missing: ' + ident)
        if verdict == '错误' and not row['错误类型'].strip():
            raise ValueError('Error type missing: ' + ident)
        if verdict == '正确' and not result['ok']:
            raise ValueError('Invalid model output cannot pass: ' + ident)
        reviewed += 1
        passed += verdict == '正确'
    total = len(rows)
    print(f'总数 {total}，人工已判 {reviewed}，正确 {passed}，错误 {reviewed-passed}，待判 {total-reviewed}')
    if reviewed != total:
        print('正式正确率待全量判定。')
        return 2
    print(f'正确率 {passed}/{total} = {passed/total:.2%}，验收门槛 80%。')
    return 0 if 5 * passed >= 4 * total else 1


if __name__ == '__main__':
    arg = argparse.ArgumentParser(description=__doc__)
    arg.add_argument('action', choices=['export', 'score'])
    arg.add_argument('run', type=Path)
    arg.add_argument('csv', type=Path)
    args = arg.parse_args()
    rows, results = export_rows(args.run)
    if args.action == 'score':
        raise SystemExit(score(args.csv, rows, results))
    with args.csv.open('x', encoding='utf-8-sig', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=HEADERS)
        writer.writeheader()
        writer.writerows(rows)
