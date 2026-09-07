import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from openpyxl import Workbook, load_workbook
from engine.scripts.pipeline.season_migration import deliver


class SeasonProductionAuthorityTests(unittest.TestCase):
    def test_delivery_only_changes_id_cells_and_retains_source_workbook(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / '人工表.xlsx'
            book = Workbook()
            sheet = book.active
            sheet.title = '角色'
            sheet.append(['人物资产表'])
            sheet.append(['资产ID', '资产名称', '制作说明'])
            sheet.append(['CHR-001-S00', '林舟（常服）', 'CHR-001-S00'])
            sheet.append(['', '', '=1+2'])
            book.save(source)
            book.close()
            before = source.read_bytes()
            plan = {'planHash': 'a' * 64, 'seasonNumber': 1,
                    'assets': [{'from': 'CHR-001-S00', 'to': 'CHR-001-S01'}],
                    'workbooks': ['人工表.xlsx'], 'snapshots': [{'path': '人工表.xlsx', 'sha256': hashlib.sha256(before).hexdigest()}]}
            result = deliver(root, {'plan': plan, 'formal': {'assets': []}})
            self.assertEqual(source.read_bytes(), before)
            delivery = result['deliveries'][0]
            migrated = load_workbook(root / delivery['path'])
            self.assertEqual(migrated['角色']['A3'].value, 'CHR-001-S01')
            self.assertEqual(migrated['角色']['B3'].value, '林舟（常服）')
            self.assertEqual(migrated['角色']['C3'].value, 'CHR-001-S00')
            self.assertEqual(migrated['角色']['C4'].value, '=1+2')
            migrated.close()
            self.assertEqual(deliver(root, {'plan': plan, 'formal': {'assets': []}}), result)
            self.assertNotEqual(delivery['sourceSha256'], delivery['sha256'])
            self.assertFalse((root / 'cache/screenplay/累计记录').exists())

    def test_missing_source_delivery_uses_current_production(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            request = {'plan': {'planHash': 'b' * 64, 'seasonNumber': 1, 'assets': [], 'workbooks': [], 'snapshots': []},
                       'formal': {'assets': [{'assetId': 'CHAR-001-EP1-S01', 'category': 'characters',
                                            'assetName': '林舟（常服）', 'productionNotes': '人工黑色常服', 'scriptSetting': ''}]}}
            result = deliver(root, request)
            self.assertIsNone(result['deliveries'][0]['sourceSha256'])
            book = load_workbook(root / result['deliveries'][0]['path'])
            self.assertEqual(book['角色']['C2'].value, '人工黑色常服')
            book.close()


if __name__ == '__main__':
    unittest.main()
