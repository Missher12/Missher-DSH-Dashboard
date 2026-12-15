import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const client = new URL('../src/client/', import.meta.url)
const read = (file: string) => readFileSync(new URL(file, client), 'utf8')

test('dashboard controls stay inline or navigate to a separate view', () => {
  const views = readdirSync(client).filter(name => name.endsWith('.tsx'))
  assert.ok(views.includes('navigation.tsx') && views.includes('usage-stats.tsx'))
  for (const file of views) {
    assert.doesNotMatch(read(file), /<(select|details)\b|role\s*=\s*['"]combobox|aria-haspopup\s*=\s*['"]listbox/i, file)
  }
})

test('dashboard uses flat surfaces and delegates scrolling to the host panel', () => {
  const css = read('style.css').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(css, /gradient\(|backdrop-filter|box-shadow|::-webkit-scrollbar|scrollbar-width/i)
  for (const [, selector, declarations] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/overflow(?:-[xy])?\s*:\s*(?:auto|scroll)\b/i.test(declarations)) {
      assert.match(selector.trim(), /^\[data-global-panel\]:has\(/)
    }
  }
})
