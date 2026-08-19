import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const promptStudioPath = new URL('../src/ui/features/prompt-studio/', import.meta.url)

async function readSource(fileName) {
  return readFile(new URL(fileName, promptStudioPath), 'utf8')
}

function selectTriggers(source) {
  return [...source.matchAll(/<SelectTrigger\b([^>]*)>/gu)].map((match) => match[1])
}

test('Prompt Studio select triggers expose stable accessible names', async () => {
  const expectedLabelsByFile = new Map([
    ['batch-api-workspace.tsx', ['目标项目', '生图模型', '画面比例', '图片尺寸']],
    ['batch-backend-selector.tsx', ['出图后端']],
    ['batch-builtin-workspace.tsx', ['参考图方式']],
    ['batch-studio-toolbar.tsx', ['制作风格', '内置 ImageGen 并发会话', '出图限制数量']],
    ['route-classification-workspace.tsx', ['制作风格', '资产类型', '参考图方式', '模拟判断结果']],
    ['route-module-settings.tsx', ['资产类型', '多个分支都合适时']],
    ['template-studio.tsx', ['制作风格', '资产类型', '参考图方式']],
    ['validation-studio.tsx', ['制作风格', '资产类型', '参考图方式']],
  ])

  for (const [fileName, expectedLabels] of expectedLabelsByFile) {
    const source = await readSource(fileName)
    const triggers = selectTriggers(source)
    assert.equal(triggers.length, expectedLabels.length, `${fileName} SelectTrigger count changed`)
    for (const label of expectedLabels) {
      assert.match(source, new RegExp(`<SelectTrigger\\b[^>]*aria-label="${label}"`, 'u'), `${fileName}: ${label}`)
    }
    for (const attributes of triggers) {
      assert.match(attributes, /\baria-label=/u, `${fileName} has an unnamed SelectTrigger`)
    }
  }
})

test('route operation selects include their row number in the accessible name', async () => {
  const source = await readSource('route-operations-workspace.tsx')
  const triggers = selectTriggers(source)

  assert.equal(triggers.length, 2)
  assert.match(source, /aria-label=\{`第 \$\{index \+ 1\} 条修改方式`\}/u)
  assert.match(source, /aria-label=\{`第 \$\{index \+ 1\} 条目标字段`\}/u)
  for (const attributes of triggers) {
    assert.match(attributes, /\baria-label=/u, 'route-operations-workspace.tsx has an unnamed SelectTrigger')
  }
})
