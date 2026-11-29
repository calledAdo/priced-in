import { readFile } from 'node:fs/promises'
import type { MarketResolution } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import {
  extractResolution,
  mapResolutionStatus,
  type GammaResolutionMarket,
} from './resolution.js'

interface FixtureMarket extends GammaResolutionMarket {
  id: string
}

const expectedById: Readonly<Record<string, Pick<MarketResolution, 'decidedBy' | 'status'>>> = {
  '7023983': { decidedBy: 'official U.S. govt attribution', status: 'disputed' },
  '906974': { decidedBy: 'FOMC decision (federalreserve.gov)', status: 'resolved' },
  '1822773': { decidedBy: 'Chainlink price feed', status: 'resolved' },
  '500980': { decidedBy: 'market rules (see Polymarket)', status: 'resolved' },
  '252836': { decidedBy: 'certified official results', status: 'resolved' },
  '519436': { decidedBy: 'certified official results', status: 'resolved' },
}

const expectedRuleFragmentById: Readonly<Record<string, string>> = {
  '7023983': 'officially attributes',
  '906974': 'resolution source',
  '1822773': 'Chainlink',
  '500980': 'LA Clippers win',
  '252836': 'official information from Taiwan',
  '519436': 'official information from Academy Awards',
}

const fixtureIds = Object.keys(expectedById)

describe('extractResolution', () => {
  it('extracts bounded provenance from every captured Gamma fixture', async () => {
    const fixtures = await Promise.all(
      fixtureIds.map(async (id) =>
        JSON.parse(
          await readFile(new URL(`./resolution-${id}.fixture.json`, import.meta.url), 'utf8'),
        ) as FixtureMarket,
      ),
    )

    expect(fixtures).toHaveLength(6)
    for (const fixture of fixtures) {
      const resolution = extractResolution(fixture)
      expect(resolution, fixture.id).toMatchObject(expectedById[fixture.id]!)
      expect(resolution?.rule.length, fixture.id).toBeLessThanOrEqual(200)
      expect(resolution?.rule, fixture.id).toContain(expectedRuleFragmentById[fixture.id])
      expect(resolution?.decidedBy.length, fixture.id).toBeLessThanOrEqual(40)
      expect(resolution?.url, fixture.id).toBe(
        `https://polymarket.com/market/${fixture.slug as string}`,
      )
    }
  })

  it('uses the explicit source URL host when no known decider pattern matches', () => {
    expect(
      extractResolution({
        id: '42',
        resolutionSource: 'https://www.example.com/results',
        closed: false,
      }),
    ).toEqual({
      decidedBy: 'example.com',
      rule: 'Resolution source: https://www.example.com/results.',
      status: 'open',
      url: 'https://gamma-api.polymarket.com/markets/42',
    })
  })
})

describe('mapResolutionStatus', () => {
  it.each([
    ['proposed', false, 'proposed'],
    ['disputed', false, 'disputed'],
    ['challenged', false, 'disputed'],
    ['resolved', false, 'resolved'],
    [undefined, false, 'open'],
    ['unknown', false, 'open'],
    [undefined, true, 'resolved'],
    ['unknown', true, 'resolved'],
  ] as const)('maps %s with closed=%s to %s', (input, closed, expected) => {
    expect(mapResolutionStatus(input, closed)).toBe(expected)
  })
})

describe('decider precision', () => {
  it('does not treat a bare Fed mention as an FOMC rate decision', () => {
    const resolution = extractResolution({
      id: '1',
      description: 'This market will resolve to "Yes" if the Fed Chair leaves office by June 30. The resolution source will be official information from the U.S. government.',
    })
    expect(resolution?.decidedBy).not.toBe('FOMC decision (federalreserve.gov)')
  })
})
