import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadPresets } from './presets.js'

describe('loadPresets', () => {
  it('returns live presets when the replay directory is missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pricedin-presets-'))
    const presets = await loadPresets(join(root, 'missing'))
    expect(presets.map((preset) => preset.presetId)).toEqual(['open', 'fed', 'btc', 'match'])
  })

  it('discovers valid replay metadata', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pricedin-presets-'))
    await mkdir(join(root, 'demo'))
    await writeFile(join(root, 'demo', 'meta.json'), JSON.stringify({ label: 'Demo clip' }))

    await expect(loadPresets(root)).resolves.toContainEqual({
      presetId: 'demo',
      label: 'Demo clip',
      mode: 'replay',
    })
  })
})
