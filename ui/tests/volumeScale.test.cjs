// Run: node --test ui/tests/volumeScale.test.cjs
/* global __dirname */
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('../node_modules/typescript')

const source = ts.transpileModule(
  readFileSync(join(__dirname, '../src/renderer/utils/volumeScale.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }
).outputText
const scale = {}
vm.runInNewContext(source, { exports: scale })

test('slider puts 100% in the middle and 500% at the end', () => {
  assert.equal(scale.sliderToGain(0), 0)
  assert.equal(scale.sliderToGain(0.25), 0.5)
  assert.equal(scale.sliderToGain(0.5), 1)
  assert.equal(scale.sliderToGain(0.75), 3)
  assert.equal(scale.sliderToGain(1), 5)
  assert.equal(scale.formatGainPercent(scale.sliderToGain(0.75)), '300%')
  assert.equal(scale.formatGainPercent(scale.sliderToGain(1)), '500%')
})

test('slider positions round-trip and snap onto 100%', () => {
  for (const gain of [0, 0.05, 0.25, 0.7, 1, 1.5, 2, 3, 4.2, 5]) {
    assert.equal(scale.sliderToGain(scale.gainToSlider(gain)), gain)
  }
  assert.equal(scale.sliderToGain(0.4925), 1)
  assert.equal(scale.sliderToGain(0.5075), 1)
})

test('out-of-range and invalid values are clamped', () => {
  assert.equal(scale.gainToSlider(9), 1)
  assert.equal(scale.gainToSlider(-1), 0)
  assert.equal(scale.gainToSlider(Number.NaN), 0)
  assert.equal(scale.sliderToGain(2), 5)
  assert.equal(scale.formatGainPercent(7), '500%')
})
