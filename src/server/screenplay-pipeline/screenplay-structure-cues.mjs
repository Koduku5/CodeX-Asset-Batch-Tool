// Restores the explicit grammar cues of the former short-drama compiler.
// These are source declarations, never identity, visibility or eligibility verdicts.
const timeToken = '清晨|早晨|上午|中午|午后|下午|傍晚|黄昏|深夜|凌晨|黎明|白天|夜晚|日|夜|昼|晚|早|晨';
const spaceToken = '内景|外景|室内|室外|内|外';
const spaceValue = value => /^(内景|室内|内)$/u.test(value) ? 'interior' : 'exterior';
const prefix = new RegExp(`^(?:(${timeToken})\\s*[/／·、 ]*\\s*(${spaceToken})|(${spaceToken})\\s*[/／·、 ]*\\s*(${timeToken}))(?:\\s*[:：]?\\s*)(.*)$`, 'u');
const notScene = /^(?:字幕|屏幕字|画面字|系统|提示|音效|声音|SFX|BGM|OS|VO|转场|闪回|回忆|蒙太奇|特效|后期|备注|旁白)/iu;

export function parseStructuredSceneHeading(raw) {
  const heading = raw.trim().replace(/^#{1,6}\s+/u, '');
  const body = heading.replace(/^场景\s*[:：]\s*/u, '')
    .replace(/^(?:第\s*[0-9０-９零〇一二两三四五六七八九十百]+\s*场|场景\s*[0-9０-９零〇一二两三四五六七八九十百]+)\s*/u, '')
    .replace(/^[0-9０-９]+\s*[-－—]\s*[0-9０-９]+\s*/u, '').replace(/^[【\[]|[】\]]$/gu, '').trim();
  if (!body || notScene.test(body)) return null;
  const matched = prefix.exec(body);
  if (matched) return { location: matched[5].trim() || null, time: matched[1] ?? matched[4],
    interiorExterior: spaceValue(matched[2] ?? matched[3]) };
  let time = null, interiorExterior = null;
  const location = body.split(/\s*[-—－]\s*|[，,]/u).map(part => part.trim()).filter(part => {
    if (new RegExp(`^(?:${timeToken})$`, 'u').test(part)) { time = part; return false; }
    if (new RegExp(`^(?:${spaceToken})$`, 'u').test(part)) { interiorExterior = spaceValue(part); return false; }
    return Boolean(part);
  }).join(' - ');
  if (/^[【\[]/u.test(heading) && !time && !interiorExterior
    && (location.length > 48 || /[：:，,；;！？!?]/u.test(location)
      || !/(?:室|间|厅|房|屋|铺|店|院|馆|场|台|门口|门外|门内|楼|巷|街|路|桥|码头|渡口|仓库|车站|机场|花园|走廊|树林|营地|宫|殿)$/u.test(location))) return null;
  return { location: location || null, time, interiorExterior };
}

export function compileEpisodeStructure(episode, normalizedText) {
  const bytes = Buffer.from(normalizedText, 'utf8');
  return { version: 1, authority: 'source_cues_only', scenes: episode.scenes.map(scene => {
    const cues = [];
    let startByte = scene.sourceSpan.startByte;
    const text = bytes.subarray(startByte, scene.sourceSpan.endByte).toString('utf8');
    const headingLine = scene.originalLabel.split('\n').at(-1);
    const heading = scene.labelSpan?.startByte === episode.labelSpan?.startByte ? null : parseStructuredSceneHeading(headingLine);
    for (const raw of text.split('\n')) {
      const endByte = startByte + Buffer.byteLength(raw, 'utf8');
      const evidence = { sceneIndex: scene.sceneIndex, text: raw, sourceSpan: { startByte, endByte } };
      const cast = /^(?:人物|出场人物|角色)\s*[:：]\s*(.+)$/u.exec(raw.trim());
      if (cast) for (const name of cast[1].split(/[、，,；;\s]+/u).filter(Boolean)) {
        cues.push({ cueId: `cast-${scene.sceneIndex}-${startByte}-${cues.length}`, name, kind: 'declared_cast', evidence });
      }
      startByte = endByte + 1;
    }
    return { sceneIndex: scene.sceneIndex, originalLabel: scene.originalLabel,
      location: heading?.location ?? null, time: heading?.time ?? null, interiorExterior: heading?.interiorExterior ?? null, cues };
  }) };
}
