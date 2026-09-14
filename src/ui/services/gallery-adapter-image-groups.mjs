export const IMAGE_GROUP_ID = /^grp-[a-f0-9]{64}$/u;

export const createGalleryImageGroupValidators = ({
  exactKeys, projectId, responseId, boundedText, count, enumValue, fail, imageIdPattern,
  assetTypes, validateVersion
}) => {
  const validateGroupVersion = (value, label, purpose, requireRich = false) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || !Object.hasOwn(value, 'groupId') || !Object.hasOwn(value, 'assetId')) {
      fail('INVALID_RESPONSE', `${label}字段无效`);
    }
    const legacyKeys = [
      'imageId', 'groupId', 'assetId', 'parentImageId', 'createdAt', 'reviewStatus',
      ...(Object.hasOwn(value, 'sourceImageId') ? ['sourceImageId'] : [])
    ];
    const legacy = exactKeys(value, legacyKeys);
    if (legacy && requireRich) fail('INVALID_RESPONSE', `${label}缺少当前版本元数据`);
    const version = legacy ? {
      imageId: responseId(value.imageId, `${label}.imageId`, imageIdPattern),
      ...(value.sourceImageId === undefined ? {} : {
        sourceImageId: responseId(value.sourceImageId, `${label}.sourceImageId`, imageIdPattern)
      }),
      parentImageId: value.parentImageId === null
        ? null
        : responseId(value.parentImageId, `${label}.parentImageId`, imageIdPattern),
      createdAt: boundedText(value.createdAt, `${label}.createdAt`, { max: 64 }),
      backend: 'other',
      originKind: 'other',
      sourceName: null,
      importId: null,
      storageAssetId: null,
      storageAssetType: null,
      binding: null,
      promptSource: 'unavailable',
      promptAvailable: false,
      promptPreview: null,
      revisionInstruction: null,
      reviewStatus: enumValue(value.reviewStatus, new Set(['current', 'pending', 'history']), `${label}.reviewStatus`),
      width: null,
      height: null,
      integrityStatus: 'available',
      lineageStatus: value.parentImageId === null ? 'root' : 'ok',
      outputPurpose: purpose,
      derivationPresetId: null,
      derivationPresetVersion: null,
      derivationTitle: null
    } : validateVersion(Object.fromEntries(
      Object.entries(value).filter(([key]) => !['groupId', 'assetId'].includes(key))
    ), label);
    if (!Number.isFinite(Date.parse(version.createdAt)) || version.outputPurpose !== purpose) {
      fail('INVALID_RESPONSE', `${label}用途或时间无效`);
    }
    return Object.freeze({
      ...version,
      groupId: responseId(value.groupId, `${label}.groupId`, IMAGE_GROUP_ID),
      assetId: boundedText(value.assetId, `${label}.assetId`, { max: 128 })
    });
  };

  const validateGroupSummary = (value, label, requireRich = false) => {
    const groupType = value?.groupType;
    const purpose = boundedText(value?.purpose, `${label}.purpose`, { max: 64 });
    if (!exactKeys(value, [
      'groupId', 'groupType', 'purpose', 'assetId', 'assetName', 'assetType',
      'currentVersionId', 'currentVersion', 'versionCount', 'historyVersionCount'
    ]) || !['primary', 'derived'].includes(groupType)
      || (groupType === 'primary') !== (purpose === 'primary')) {
      fail('INVALID_RESPONSE', `${label}字段无效`);
    }
    const groupId = responseId(value.groupId, `${label}.groupId`, IMAGE_GROUP_ID);
    const assetId = boundedText(value.assetId, `${label}.assetId`, { max: 128 });
    const currentVersionId = responseId(
      value.currentVersionId, `${label}.currentVersionId`, imageIdPattern
    );
    const currentVersion = validateGroupVersion(
      value.currentVersion, `${label}.currentVersion`, purpose, requireRich
    );
    const versionCount = count(value.versionCount, `${label}.versionCount`);
    const historyVersionCount = count(value.historyVersionCount, `${label}.historyVersionCount`);
    if (currentVersion.groupId !== groupId || currentVersion.assetId !== assetId
      || currentVersion.imageId !== currentVersionId || currentVersion.reviewStatus !== 'current'
      || versionCount < 1 || historyVersionCount !== versionCount - 1) {
      fail('INVALID_RESPONSE', `${label}当前版本或历史计数无效`);
    }
    return Object.freeze({
      groupId,
      groupType,
      purpose,
      assetId,
      assetName: boundedText(value.assetName, `${label}.assetName`, { max: 512 }),
      assetType: enumValue(value.assetType, assetTypes, `${label}.assetType`),
      currentVersionId,
      currentVersion,
      versionCount,
      historyVersionCount
    });
  };

  const validateImageGroupList = (value) => {
    if (!exactKeys(value, ['version', 'projectId', 'assetId', 'groups'])
      || ![1, 2, 3].includes(value.version) || !Array.isArray(value.groups)) {
      fail('INVALID_RESPONSE', '图片组列表响应无效');
    }
    const assetId = boundedText(value.assetId, 'assetId', { max: 128 });
    const groups = value.groups.map((group, index) => (
      validateGroupSummary(group, `图片组 ${index + 1}`, value.version === 3)
    ));
    if ((value.version === 1 ? groups.filter((group) => group.groupType === 'primary').length !== 1 : groups.filter((group) => group.groupType === 'primary').length > 1)
      || groups.some((group) => group.assetId !== assetId)
      || new Set(groups.map((group) => group.groupId)).size !== groups.length
      || value.version === 1 && new Set(groups.map((group) => group.purpose)).size !== groups.length) {
      fail('INVALID_RESPONSE', '视觉资产主图组数量或身份无效');
    }
    return Object.freeze({
      version: value.version,
      projectId: projectId(value.projectId),
      assetId,
      groups: Object.freeze(groups)
    });
  };

  const validateImageGroupDetail = (value) => {
    const groupType = value?.groupType;
    const purpose = boundedText(value?.purpose, 'purpose', { max: 64 });
    if (!exactKeys(value, [
      'version', 'projectId', 'groupId', 'groupType', 'purpose', 'assetId',
      'assetName', 'assetType', 'currentVersionId', 'currentVersion', 'historyVersions'
    ]) || ![1, 2, 3].includes(value.version) || !['primary', 'derived'].includes(groupType)
      || (groupType === 'primary') !== (purpose === 'primary')
      || !Array.isArray(value.historyVersions)) {
      fail('INVALID_RESPONSE', '图片组详情响应无效');
    }
    const groupId = responseId(value.groupId, 'groupId', IMAGE_GROUP_ID);
    const assetId = boundedText(value.assetId, 'assetId', { max: 128 });
    const currentVersionId = responseId(value.currentVersionId, 'currentVersionId', imageIdPattern);
    const currentVersion = validateGroupVersion(
      value.currentVersion, 'currentVersion', purpose, value.version === 3
    );
    const historyVersions = value.historyVersions.map((version, index) => (
      validateGroupVersion(version, `historyVersions[${index}]`, purpose, value.version === 3)
    ));
    const versions = [currentVersion, ...historyVersions];
    if (currentVersion.imageId !== currentVersionId || currentVersion.reviewStatus !== 'current'
      || versions.some((version) => version.groupId !== groupId || version.assetId !== assetId)
      || historyVersions.some((version) => version.reviewStatus === 'current')
      || new Set(versions.map((version) => version.imageId)).size !== versions.length) {
      fail('INVALID_RESPONSE', '图片组详情的当前版本或历史版本无效');
    }
    return Object.freeze({
      version: value.version,
      projectId: projectId(value.projectId),
      groupId,
      groupType,
      purpose,
      assetId,
      assetName: boundedText(value.assetName, 'assetName', { max: 512 }),
      assetType: enumValue(value.assetType, assetTypes, 'assetType'),
      currentVersionId,
      currentVersion,
      historyVersions: Object.freeze(historyVersions)
    });
  };

  const validateImageGroupCurrentVersion = (value) => {
    const purpose = boundedText(value?.purpose, 'purpose', { max: 64 });
    if (!exactKeys(value, [
      'version', 'projectId', 'groupId', 'purpose', 'currentVersionId', 'currentVersion'
    ]) || ![1, 2, 3].includes(value.version)) {
      fail('INVALID_RESPONSE', '图片组当前版本响应无效');
    }
    const groupId = responseId(value.groupId, 'groupId', IMAGE_GROUP_ID);
    const currentVersionId = responseId(value.currentVersionId, 'currentVersionId', imageIdPattern);
    const currentVersion = validateGroupVersion(
      value.currentVersion, 'currentVersion', purpose, value.version === 3
    );
    if (currentVersion.groupId !== groupId || currentVersion.imageId !== currentVersionId
      || currentVersion.reviewStatus !== 'current') {
      fail('INVALID_RESPONSE', '图片组当前版本指针无效');
    }
    return Object.freeze({
      version: value.version,
      projectId: projectId(value.projectId),
      groupId,
      purpose,
      currentVersionId,
      currentVersion
    });
  };

  const validateImageGroupHistoryPage = (value) => {
    const purpose = boundedText(value?.purpose, 'purpose', { max: 64 });
    if (!exactKeys(value, [
      'version', 'projectId', 'groupId', 'purpose', 'generation', 'versions', 'page'
    ]) || value.version !== 1 || !Array.isArray(value.versions)
      || !exactKeys(value.page, ['offset', 'limit', 'total', 'nextOffset'])) {
      fail('INVALID_RESPONSE', '图片组历史分页响应无效');
    }
    const groupId = responseId(value.groupId, 'groupId', IMAGE_GROUP_ID);
    const versions = value.versions.map((version, index) => (
      validateGroupVersion(version, `versions[${index}]`, purpose, true)
    ));
    const offset = count(value.page.offset, 'page.offset');
    const limit = count(value.page.limit, 'page.limit');
    const total = count(value.page.total, 'page.total');
    const nextOffset = value.page.nextOffset === null
      ? null
      : count(value.page.nextOffset, 'page.nextOffset');
    const consumed = offset + versions.length;
    if (limit < 1 || limit > 100 || versions.length > limit || consumed > total
      || versions.some((version) => version.groupId !== groupId || version.reviewStatus === 'current')
      || new Set(versions.map((version) => version.imageId)).size !== versions.length
      || nextOffset !== (consumed < total ? consumed : null)) {
      fail('INVALID_RESPONSE', '图片组历史分页边界或版本身份无效');
    }
    return Object.freeze({
      version: 1,
      projectId: projectId(value.projectId),
      groupId,
      purpose,
      generation: responseId(value.generation, 'generation', /^[a-f0-9]{64}$/u),
      versions: Object.freeze(versions),
      page: Object.freeze({ offset, limit, total, nextOffset })
    });
  };

  return Object.freeze({
    validateImageGroupList,
    validateImageGroupDetail,
    validateImageGroupCurrentVersion,
    validateImageGroupHistoryPage
  });
};
