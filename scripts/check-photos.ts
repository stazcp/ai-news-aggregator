import './load-env'
import { getDurableData, setDurableData } from '@/lib/cache'
import { getHomepageDataFromDb } from '@/lib/homepage/dbHomepage'
import { photoCandidates } from '@/lib/homepage/photos'
import { measurePhoto } from '@/lib/images/measurePhoto'
import { PHOTO_VERDICTS_KEY, type PhotoVerdict } from '@/lib/images/photoVerdict'

// Looks at the front page's pictures and stores which are small, blurry or a
// logo. Free: downloads and arithmetic, no AI. A picture is measured once; one
// that can't be fetched gets no verdict, and the page treats it as good.

const PER_STORY = 8
const AT_ONCE = 8
const TIMEOUT_MS = 10_000
/** Under the workflow step's limit, so what was measured is always stored. */
const STOP_AFTER_MS = 4 * 60_000
const MAX_BYTES = 15_000_000

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url, {
    headers: { accept: 'image/avif,image/webp,image/*' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > MAX_BYTES) throw new Error('too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function main() {
  const homepage = await getHomepageDataFromDb()
  if (!homepage) return console.log('no stories, nothing to check')
  const urls = new Set(
    homepage.storyClusters.flatMap((cluster) =>
      photoCandidates(cluster)
        .slice(0, PER_STORY)
        .map(({ url }) => url)
    )
  )
  const before = ((await getDurableData(PHOTO_VERDICTS_KEY)) ?? {}) as Record<string, PhotoVerdict>
  // Only pictures still on the page are kept, so the list can't grow
  const verdicts = Object.fromEntries(Object.entries(before).filter(([url]) => urls.has(url)))
  const queue = [...urls].filter((url) => !(url in verdicts))
  const toCheck = queue.length
  const stopAt = Date.now() + STOP_AFTER_MS
  let failed = 0
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let url = queue.pop(); url && Date.now() < stopAt; url = queue.pop()) {
        try {
          verdicts[url] = await measurePhoto(await download(url))
        } catch {
          failed++
        }
      }
    })
  )
  await setDurableData(PHOTO_VERDICTS_KEY, verdicts)

  const counts = new Map<string, number>()
  for (const verdict of Object.values(verdicts)) counts.set(verdict, (counts.get(verdict) ?? 0) + 1)
  const tally = [...counts].map(([verdict, n]) => `${n} ${verdict}`).join(', ')
  console.log(`photos: ${toCheck} new, ${failed} could not be fetched; on the page now: ${tally}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
