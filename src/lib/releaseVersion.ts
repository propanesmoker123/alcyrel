/** One identity for a tag, an updater version and its notification. Build metadata is not precedence. */
export function releaseVersion(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 256) return null
  const tag = raw.trim().replace(/^v/i, '')
  const match = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(tag)
  if (!match || match[2]?.split('.').some(x => /^0\d+$/.test(x))) return null
  return match[1]
}

function comparePart(a: string, b: string): number {
  if (a === b) return 0
  const an = /^\d+$/.test(a)
  const bn = /^\d+$/.test(b)
  if (an !== bn) return an ? -1 : 1
  if (an && a.length !== b.length) return a.length < b.length ? -1 : 1
  return a < b ? -1 : 1
}

export function compareSemver(a: string, b: string): number {
  const left = releaseVersion(a)
  const right = releaseVersion(b)
  if (!left || !right) return Number.NaN
  if (left === right) return 0
  const [coreA, preA] = left.split(/-(.*)/)
  const [coreB, preB] = right.split(/-(.*)/)
  const x = coreA.split('.')
  const y = coreB.split('.')
  for (let i = 0; i < 3; i++) {
    const order = comparePart(x[i], y[i])
    if (order) return order
  }
  if (!preA || !preB) return preA ? -1 : 1
  const pa = preA.split('.')
  const pb = preB.split('.')
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const order = comparePart(pa[i], pb[i])
    if (order) return order
  }
  return pa.length < pb.length ? -1 : 1
}
