import json
from pathlib import Path
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy

from engine.asset_evidence_compiler.series_stage import freeze, apply_publication
from engine.asset_evidence_compiler.series_refresh import refresh_review
from engine.asset_evidence_compiler.series_publication import publish_series_bundle
from engine.asset_evidence_compiler.formal_publisher import FormalPublicationBundle, write_formal_publication


SERIES = 'series-' + 'a' * 36


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False), encoding='utf-8')


def setup(root, season):
    project = root / 'projects' / f's{season}'
    settings = dict(enabled=True, seriesId=SERIES, seasonNumber=season)
    write(project / '.ka/project.json', dict(projectId=f's{season}', seriesAssets=settings))
    return project, settings


def library(root):
    value = dict(version=1, seriesId=SERIES, revision=1, seasons=[], evidence={},
                 entities=[dict(entityId='person', name='小明', category='characters', aliases=[])],
                 visuals=[dict(visualId='dress', entityId='person', sourceProjectId='s1',
                    sourceSeasonNumber=1, sourceAssetId=None, name='小明（礼服）',
                    galleryStyle=dict(description='人工礼服说明', firstFormalBinding=None))])
    write(root / 'series-assets' / SERIES / 'library.json', value)
    return value


def bundle(root, season):
    project, settings = setup(root, season)
    asset_id = f'CHAR-001-EP1-S{season:02d}'
    row = dict(assetId=asset_id, assetName='小明（礼服）', category='characters',
               scriptSetting=asset_id, productionNotes='人工说明', aliases=[])
    usage = dict(settings=settings, assets=[dict(row, sourceAssetId=asset_id,
        historicalEntityId='person', visualId='dress', decision='reuse')])
    value = FormalPublicationBundle(source_sha256='a' * 64, cumulative=dict(characters=[row], creatures=[], extras=[], scenes=[], props=[]),
        world_records={}, episode_results={1: dict(assets={'characters': [deepcopy(row)]})}, aliases={},
        asset_id_history=dict(bindings={'internal': asset_id}, revisions=[dict(old=asset_id)]),
        pending_records=[], series_usage=usage)
    return project, value


class SeriesFreeBindingTests(unittest.TestCase):
    def test_snapshot_contains_free_design_and_keeps_sources_separate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            library(root)
            project, _ = setup(root, 2)
            frozen = freeze(project)
            self.assertIsNone(frozen['visuals'][0]['sourceAssetId'])
            self.assertEqual(frozen['visuals'][0]['galleryStyle']['description'], '人工礼服说明')
            self.assertNotIn('evidence', frozen['visuals'][0]['galleryStyle'])
            self.assertEqual(freeze(setup(root, 1)[0])['visuals'], [])

    def test_concurrent_seasons_get_one_binding_and_never_modify_creation_project(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            library(root)
            first, _ = setup(root, 1)
            original = first / 'original.xlsx'
            original.write_bytes(b'original production spreadsheet')
            projects = [bundle(root, season) for season in (2, 3)]
            with ThreadPoolExecutor(2) as pool:
                list(pool.map(lambda pair: write_formal_publication(*pair), projects))
            data = json.loads((root / 'series-assets' / SERIES / 'library.json').read_text(encoding='utf-8'))
            binding = data['visuals'][0]['galleryStyle']['firstFormalBinding']
            for project, value in projects:
                history = json.loads((project / 'cache/screenplay/累计记录/资产编号沿革.json').read_text(encoding='utf-8'))
                self.assertEqual(history['bindings']['internal'], binding['assetId'])
                records = json.loads((project / 'cache/screenplay/累计记录/角色记录.json').read_text(encoding='utf-8'))
                self.assertEqual(records[0]['scriptSetting'], value.cumulative['characters'][0]['scriptSetting'])
                write_formal_publication(project, value)
            self.assertEqual(data['visuals'][0]['sourceProjectId'], 's1')
            self.assertEqual(original.read_bytes(), b'original production spreadsheet')
            self.assertFalse((first / 'cache').exists())

    def test_interrupted_projection_retries_committed_binding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            library(root)
            project, value = bundle(root, 2)
            def fail(*args):
                raise OSError('injected publication interruption')
            with self.assertRaises(OSError):
                publish_series_bundle(project, value, fail)
            other, other_value = bundle(root, 3)
            write_formal_publication(other, other_value)
            write_formal_publication(project, value)
            intent = json.loads((project / '.ka/state/series/formal-publication.json').read_text(encoding='utf-8'))
            self.assertTrue(intent['complete'])
            self.assertEqual(intent['bundle']['series_usage']['assets'][0]['assetId'], 'CHAR-001-EP1-S02')

    def test_multiple_internal_forms_merge_to_one_free_design(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            library(root)
            project, _ = setup(root, 2)
            snapshot = freeze(project)
            rows, entries, mappings = [], {}, {}
            for index in (1, 2):
                key = f'internal-{index}'
                rows.append(dict(internalAssetId=key, category='characters', firstEpisode=1))
                entries[key] = dict(record=dict(assetId=f'CHAR-00{index}-EP1', assetName='礼服',
                    scriptSetting=f'原文{index}', aliases=[], productionNotes=None,
                    firstRequiredEpisode=1, firstRequiredOrder=index), occurrenceRows=[(1, index)])
                mappings[key] = dict(internalAssetId=key, historicalEntityId='person', visualId='dress', decision='reuse')
            cumulative = dict(characters=[])
            usage = apply_publication(rows, cumulative, entries, dict(snapshot=snapshot, mappings=mappings))
            self.assertEqual(len(usage['assets']), 1)
            self.assertEqual(len(cumulative['characters']), 1)
            self.assertEqual(entries['internal-1']['record']['assetId'], entries['internal-2']['record']['assetId'])

    def test_refresh_only_invalidates_related_comparisons(self):
        old = dict(enabled=True, entities=[dict(entityId='person', name='小明', aliases=[])],
                   visuals=[dict(visualId='dress', entityId='person', name='礼服')])
        previous = dict(snapshot=old, mappings={key: dict(historicalEntityId=entity,
            entityName=name, decision='reuse', reason='原始判断') for key, entity, name in
            [('a', 'person', '小明'), ('b', 'other', '小红')]})
        fresh = deepcopy(old)
        fresh['visuals'][0]['name'] = '黑色礼服'
        updated = refresh_review(previous, fresh)
        self.assertEqual(updated['mappings']['a']['decision'], 'pending')
        self.assertEqual(updated['mappings']['b'], previous['mappings']['b'])
        self.assertEqual(previous['mappings']['a']['reason'], '原始判断')
        fresh = deepcopy(old)
        fresh['visuals'][0]['isDefault'] = True
        self.assertEqual(refresh_review(previous, fresh)['mappings']['a']['decision'], 'pending')
        self.assertEqual(refresh_review(previous, old)['mappings'], previous['mappings'])
