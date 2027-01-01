'use client'

import Link from 'next/link'
import { useRef } from 'react'
import { Skeleton } from '@/components/ui'
import type { FrontPage } from '@/lib/homepage/frontPage'
import { Header, TopicNav } from './Header'
import PhotoView from './PhotoView'
import StoryPanel from './StoryPanel'
import { useFrontPage } from './useFrontPage'

const buttonClass = 'min-h-11 cursor-pointer rounded-md bg-hot px-5 font-bold text-background'

function Loading({ notReady }: { notReady: boolean }) {
  return (
    <div className="gutter space-y-4 py-8" role="status">
      <p className={notReady ? 'pb-2' : 'sr-only'}>
        {notReady ? 'The news is not ready yet. Trying again…' : 'Loading the news'}
      </p>
      <Skeleton className="h-96 w-full" />
      <div className="grid gap-6 md:grid-cols-2">
        {[1, 2, 3, 4].map((n) => (
          <Skeleton key={n} className="h-72 w-full" />
        ))}
      </div>
    </div>
  )
}

function Message({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="gutter py-16">
      <h2 className="display text-3xl">{title}</h2>
      <div className="mt-3 max-w-[60ch]">{children}</div>
    </div>
  )
}

/**
 * The frame around the page's look (PhotoView): header, notices, the open story
 * and the footer. What there is to show comes from useFrontPage; how it looks
 * is up to PhotoView.
 */
export default function FrontPageClient({ initial }: { initial?: FrontPage }) {
  const front = useFrontPage(initial)
  const { page, stories, topic } = front
  const mainRef = useRef<HTMLElement>(null)

  return (
    <>
      <Header page={page} topic={topic} />
      {page && (
        <TopicNav
          topics={page.topics.map((t) => t.name)}
          active={topic}
          onSelect={front.selectTopic}
        />
      )}

      {front.hasNewStories && (
        <div
          role="status"
          className="pointer-events-none sticky top-13 z-20 flex h-0 justify-center"
        >
          <button
            type="button"
            onClick={() => {
              front.showNewStories()
              mainRef.current?.focus({ preventScroll: true })
              window.scrollTo({ top: 0 })
            }}
            className={`${buttonClass} pointer-events-auto mt-2 h-11 shadow-lg`}
          >
            Show new stories
          </button>
        </div>
      )}

      <main ref={mainRef} tabIndex={-1} className="outline-none">
        {front.storyGone && (
          <p role="status" className="gutter py-3">
            That story is no longer on the front page. Here is the latest news.
          </p>
        )}
        {front.failed ? (
          <Message title="The news could not be loaded">
            <p>Check your connection, then try again.</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className={`${buttonClass} mt-4`}
            >
              Try again
            </button>
          </Message>
        ) : !page ? (
          <Loading notReady={front.notReady} />
        ) : stories.length === 0 ? (
          <Message title="No stories yet">
            <p>New stories are added every few hours.</p>
          </Message>
        ) : (
          <PhotoView
            // A new topic starts the view afresh
            key={topic}
            topic={topic}
            stories={stories}
            digest={front.digest}
            chosenId={front.chosenId}
            chooseStory={front.chooseStory}
            openStory={front.openStory}
          />
        )}
      </main>

      <footer className="gutter mt-12 pb-10 text-sm text-muted-foreground">
        <p className="max-w-[75ch] border-t pt-6">
          Software groups the stories, writes the summaries and picks which headlines to compare. It
          makes mistakes. Every summary links to the original reports, so you can check it. The page
          covers the last two days and is updated every few hours.
        </p>
        <p className="mt-3">
          <Link
            href="/channels"
            className="inline-flex min-h-11 items-center underline underline-offset-2 hover:text-foreground"
          >
            YouTube channels
          </Link>
        </p>
      </footer>

      <StoryPanel
        story={front.openedStory}
        related={front.relatedStories}
        onOpen={front.openStory}
        onClose={front.closeStory}
      />
    </>
  )
}
