import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const featurePath = new URL('../src/ui/features/', import.meta.url)

async function readSource(relativePath) {
  return readFile(new URL(relativePath, featurePath), 'utf8')
}

function selectTriggers(source) {
  return [...source.matchAll(/<SelectTrigger\b([^>]*)>/gu)].map((match) => match[1])
}

test('Prompt Studio and Generation select triggers expose stable accessible names', async () => {
  const expectedLabelsByFile = new Map([
    ['generation/backends/api-generation-workspace.tsx', ['目标项目', '生图模型', '画面比例', '图片尺寸']],
    ['generation/backends/generation-backend-selector.tsx', ['出图后端']],
    ['generation/configuration/builtin-generation-workspace.tsx', ['参考图方式']],
    ['generation/controls/generation-toolbar.tsx', ['制作风格', '内置 ImageGen 出图窗口', '出图限制数量']],
    ['prompt-studio/routes/route-classification-workspace.tsx', ['制作风格', '资产类型', '参考图方式', '模拟判断结果']],
    ['prompt-studio/routes/route-module-settings.tsx', ['多个分支都合适时']],
    ['prompt-studio/templates/template-studio.tsx', []],
    ['prompt-studio/validation/validation-studio.tsx', ['制作风格', '资产类型', '参考图方式']],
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
  const source = await readSource('prompt-studio/routes/route-operations-workspace.tsx')
  const triggers = selectTriggers(source)

  assert.equal(triggers.length, 2)
  assert.match(source, /aria-label=\{`第 \$\{index \+ 1\} 条修改方式`\}/u)
  assert.match(source, /aria-label=\{`第 \$\{index \+ 1\} 条目标字段`\}/u)
  for (const attributes of triggers) {
    assert.match(attributes, /\baria-label=/u, 'route-operations-workspace.tsx has an unnamed SelectTrigger')
  }
})

test('template cascade trigger and its three levels expose stable accessible semantics', async () => {
  const source = await readSource('prompt-studio/templates/template-cascade-selector.tsx')

  assert.match(source, /aria-label=\{`选择基础提示词组合，当前/u)
  assert.match(source, /role="menu"/u)
  assert.match(source, /role="menuitemradio"/u)
  assert.match(source, /aria-checked=\{selected\}/u)
  assert.match(source, /风格[\s\S]*类型[\s\S]*参考方式/u)
})

test('route scope cascade exposes its trigger, three groups and checked state', async () => {
  const source = await readSource('prompt-studio/routes/route-scope-cascade-selector.tsx')

  assert.match(source, /aria-label=\{`选择路由适用范围，当前共选择/u)
  assert.match(source, /role="dialog"/u)
  assert.match(source, /role="group"/u)
  assert.match(source, /role="checkbox"/u)
  assert.match(source, /aria-checked=\{selected\}/u)
  assert.match(source, /风格[\s\S]*资产类型[\s\S]*参考图方式/u)
})
