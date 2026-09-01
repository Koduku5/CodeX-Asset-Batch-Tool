import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const featurePath = new URL('../src/ui/features/', import.meta.url)
const readSource = (relativePath) => readFile(new URL(relativePath, featurePath), 'utf8')

test('dark Prompt Studio cascade controls use the command-surface foreground token', async () => {
  const [templateCascade, routeScopeCascade] = await Promise.all([
    readSource('prompt-studio/templates/template-cascade-selector.tsx'),
    readSource('prompt-studio/routes/route-scope-cascade-selector.tsx'),
  ])

  assert.match(templateCascade, /bg-\[var\(--command-panel-strong\)\][\s\S]*text-\[var\(--command-text\)\]/u)
  assert.match(templateCascade, /role="menu"[\s\S]*text-\[var\(--command-text\)\]/u)
  assert.match(routeScopeCascade, /bg-\[var\(--command-panel-strong\)\][\s\S]*text-\[var\(--command-text\)\]/u)
  assert.match(routeScopeCascade, /role="dialog"[\s\S]*text-\[var\(--command-text\)\]/u)
})
