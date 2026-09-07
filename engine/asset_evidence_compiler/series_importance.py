"""Combine importance only when reviewed forms publish as one visual."""
from copy import deepcopy
from .narrative_importance import LEVELS, _hash


def merge_published_importance(values):
    records = [value for value in values if value]
    if not records:
        return None
    result = deepcopy(min(records, key=lambda r: LEVELS.index(r['level'])
                          if r.get('level') in LEVELS else len(LEVELS)))
    for field in ('tags', 'evidenceLocations'):
        result[field] = list(dict.fromkeys(item for row in records for item in row.get(field, [])))
    for field in ('reason', 'focus'):
        result[field] = '\n'.join(dict.fromkeys(row.get(field, '') for row in records if row.get(field)))[:4000]
    if len(records) > 1:
        result['assessmentId'] = _hash(records)
        result['stale'] = any(row.get('stale') for row in records)
        if any(row.get('status') != 'assessed' for row in records):
            result['status'] = 'needs_review'
    return result
