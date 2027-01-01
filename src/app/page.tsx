import { PHASE_PRODUCTION_BUILD } from 'next/constants'
import FrontPageClient from '@/components/FrontPage/FrontPageClient'
import { getHomepageSnapshot } from '@/lib/homepage/dbHomepage'
import { toFrontPage, type FrontPage } from '@/lib/homepage/frontPage'
import { isProjectPaused } from '@/lib/config/projectState'

// Served prebuilt from the edge and rebuilt in the background at most this
// often, so no reader waits for the database. Keep it free of searchParams,
// headers and cookies: any of them makes every request dynamic again.
export const revalidate = 300

export default async function Home() {
  if (isProjectPaused()) {
    return (
      <main className="min-h-screen bg-stone-950 text-stone-100">
        <div className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-6 py-20">
          <p className="mb-4 text-sm uppercase tracking-[0.3em] text-stone-400">Project Paused</p>
          <h1 className="text-4xl font-semibold tracking-tight text-white sm:text-5xl">
            AI News Aggregator is offline.
          </h1>
          <p className="mt-6 max-w-2xl text-base leading-7 text-stone-300 sm:text-lg">
            The live refresh pipeline, AI summaries, and production traffic paths have been
            disabled to stop ongoing infrastructure and model spend.
          </p>
          <div className="mt-10 rounded-2xl border border-stone-800 bg-stone-900/70 p-6">
            <p className="text-sm text-stone-200">
              If this project comes back later, it should be restarted intentionally with fresh
              credentials, an explicit budget, and new schedules.
            </p>
          </div>
        </div>
      </main>
    )
  }

  return <FrontPageClient initial={await loadFrontPage()} />
}

/**
 * The front page's data; undefined makes the browser fetch /api/homepage.
 *
 * This runs while the page is prebuilt, not while a reader waits. A refresh that
 * finds no stories, or only a fallback copy, throws: that keeps the previous
 * page, which is at least as good. A deployment's build has no previous page,
 * so there it ships whatever it has, down to the loading state.
 */
async function loadFrontPage(): Promise<FrontPage | undefined> {
  const building = process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD
  try {
    const { data, degraded } = await getHomepageSnapshot()
    if (!building && (!data || degraded)) {
      throw new Error(`Front page not refreshed: ${data ? 'only a fallback copy' : 'no stories'}`)
    }
    return data ? toFrontPage(data) : undefined
  } catch (error) {
    if (!building) throw error
    console.error('❌ Build: homepage read failed, the browser will load it:', error)
    return undefined
  }
}

export async function generateMetadata() {
  if (isProjectPaused()) {
    return {
      title: 'AI News Aggregator - Offline',
      description: 'This project is paused and no longer serving live AI-generated news updates.',
    }
  }

  return {
    title: 'AI News Aggregator: each story once, from every outlet',
    description:
      'The news without the repeats. Reports of the same event are combined into one short summary, with a link to every outlet that covered it.',
  }
}
