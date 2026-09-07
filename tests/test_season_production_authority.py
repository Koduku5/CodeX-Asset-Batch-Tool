import json
from pathlib import Path
import tempfile
import unittest

from engine.scripts.pipeline.season_migration import migrate


class SeasonProductionAuthorityTests(unittest.TestCase):
    def test_migration_uses_current_catalog_and_only_supplements_identity_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cache = root / 'cache/screenplay'
            cumulative = cache / '累计记录'
            cumulative.mkdir(parents=True)
            current = {'assetId': 'CHAR-001-EP1', 'assetName': '林舟（常服）',
                       'category': 'characters', 'scriptSetting': '',
                       'productionNotes': '已采用的黑色常服'}
            old = {**current, 'assetName': '旧名称', 'scriptSetting': '早期描述',
                   'productionNotes': '旧青色常服', 'entityId': 'person-1',
                   'unrelatedDraftField': '不应成为生产输入'}
            (cache / '正式资产.json').write_text(json.dumps({'assets': [current]}), encoding='utf-8')
            (cumulative / '角色记录.json').write_text(json.dumps([
                old, {**old, 'assetId': 'CHAR-099-EP1', 'entityId': 'removed-person'}
            ]), encoding='utf-8')
            result = migrate(root, {'enabled': True, 'seriesId': 'series-fixture', 'seasonNumber': 1})
            self.assertEqual(result['assetCount'], 1)
            usage = json.loads((cache / 'series-usage.json').read_text(encoding='utf-8'))
            self.assertEqual(len(usage['assets']), 1)
            asset = usage['assets'][0]
            self.assertEqual(asset['assetName'], '林舟（常服）')
            self.assertEqual(asset['productionNotes'], '已采用的黑色常服')
            self.assertEqual(asset['scriptSetting'], '')
            self.assertEqual(asset['internalEntityId'], 'person-1')


if __name__ == '__main__':
    unittest.main()
