'use client'

import { ExternalLink, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { FrontPageReport, FrontPageStory } from '@/lib/homepage/frontPage'
import Coverage, { plural } from './Coverage'
import StoryImage from './StoryImage'
import { TimeAgo } from './time'
import type { OpenStory } from './StoryCard'

const OUTLETS_SHOWN = 8

/** Reports by outlet, in order of each outlet's newest report. */
function groupByOutlet(reports: FrontPageReport[]): [string, FrontPageReport[]][] {
  const groups = new Map<string, FrontPageReport[]>()
  for (const report of reports) {
    const group = groups.get(report.outlet)
    if (group) group.push(report)
    else groups.set(report.outlet, [report])
  }
  return [...groups]
}

function StoryBody({
  story,
  related,
  onOpen,
}: {
  story: FrontPageStory
  related: FrontPageStory[]
  onOpen: OpenStory
}) {
  const [showAll, setShowAll] = useState(false)
  const listRef = useRef<HTMLUListElement>(null)
  // The button that was pressed is gone, so carry on at the first outlet it added
  useEffect(() => {
    if (showAll) listRef.current?.children[OUTLETS_SHOWN]?.querySelector('a')?.focus()
  }, [showAll])
  const groups = useMemo(() => groupByOutlet(story.reports), [story.reports])
  const shown = showAll ? groups : groups.slice(0, OUTLETS_SHOWN)
  const summary = story.summary || story.short
  return (
    <div className="px-5 pb-12 sm:px-8">
      <p className="text-sm text-muted-foreground">
        <span className="font-semibold text-foreground">{story.topic}</span>
        <span aria-hidden> · </span>
        Latest report <TimeAgo iso={story.updatedAt} />
      </p>
      <h2 id="story-title" tabIndex={-1} className="outline-none mt-1.5 text-3xl font-bold leading-[1.1] tracking-tight text-balance sm:text-4xl">
        {story.title}
      </h2>
      <Coverage story={story} className="mt-4" />
      {summary ? (
        <>
          <p className="mt-5 max-w-[65ch] font-serif text-lg leading-[1.65]">{summary}</p>
          <p className="mt-3 text-sm text-muted-foreground">
            Written by AI from the reports below. It can be wrong, so check the sources.
          </p>
        </>
      ) : (
        <p className="mt-5 text-muted-foreground">
          No summary yet. Here is what each outlet reported.
        </p>
      )}
      <StoryImage
        images={story.images}
        sizes="(min-width: 768px) 700px, 100vw"
        priority
        credit
        className="mt-7"
      />

      <section aria-labelledby="story-reports" className="mt-9">
        <h3 id="story-reports" className="text-xl font-bold tracking-tight">
          {plural(story.reports.length, 'report')} from {plural(story.outletCount, 'outlet')}
        </h3>
        <ul ref={listRef} className="mt-3">
          {shown.map(([outlet, reports]) => (
            <li key={outlet} className="grid gap-x-6 gap-y-1 border-t py-3.5 sm:grid-cols-[10rem_1fr]">
              <p className="font-semibold">{outlet}</p>
              <ul className="space-y-2.5">
                {reports.map((report) => (
                  <li key={report.url}>
                    <a
                      href={report.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline-offset-2 hover:underline"
                    >
                      {report.title}
                      <ExternalLink className="ml-1.5 inline size-3.5 align-[-0.1em] text-muted-foreground" aria-hidden />
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                    <p className="text-sm text-muted-foreground">
                      {report.video && 'Video · '}
                      <TimeAgo iso={report.at} />
                    </p>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        {groups.length > shown.length && (
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="mt-2 min-h-11 w-full cursor-pointer rounded-md border border-input font-semibold hover:bg-muted"
          >
            Show {plural(groups.length - shown.length, 'more outlet')}
          </button>
        )}
      </section>

      {related.length > 0 && (
        <section aria-labelledby="story-related" className="mt-9">
          <h3 id="story-related" className="text-xl font-bold tracking-tight">
            Related stories
          </h3>
          <ul className="mt-3">
            {related.map((other) => (
              <li key={other.id} className="border-t">
                <button
                  type="button"
                  onClick={() => onOpen(other.id)}
                  className="w-full cursor-pointer py-3.5 text-left hover:underline"
                >
                  <span className="font-semibold">{other.title}</span>
                  <span className="block text-sm text-muted-foreground">
                    {plural(other.outletCount, 'outlet')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

/** A story over the front page. Everything in it came with the page: no request. */
export default function StoryPanel({
  story,
  related,
  onOpen,
  onClose,
}: {
  story: FrontPageStory | null
  related: FrontPageStory[]
  onOpen: OpenStory
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const pressedBackdrop = useRef(false)
  const storyId = story?.id

  // showModal traps focus, closes on Escape, and close() returns focus to the
  // headline it was opened from.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (!storyId) {
      if (dialog.open) dialog.close()
      return
    }
    if (!dialog.open) dialog.showModal()
    // A related story replaced this one and took the pressed button with it
    else dialog.querySelector<HTMLElement>('#story-title')?.focus()
    dialog.scrollTop = 0
    document.documentElement.style.overflow = 'hidden'
    return () => {
      document.documentElement.style.overflow = ''
    }
  }, [storyId])

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="story-title"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      // Only a press that began on the backdrop: not a text selection dragged out
      onPointerDown={(event) => {
        pressedBackdrop.current = event.target === event.currentTarget
      }}
      onClick={(event) => {
        if (pressedBackdrop.current && event.target === event.currentTarget) onClose()
      }}
      className="story-panel fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-none w-full max-w-3xl overflow-y-auto overscroll-contain bg-background text-foreground"
    >
      {story && (
        <div className="min-h-full">
          <div className="sticky top-0 z-10 flex justify-end bg-background px-3 py-2 sm:px-6">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-md px-3 font-semibold hover:bg-muted"
            >
              <X className="size-5" aria-hidden />
              Close
            </button>
          </div>
          <StoryBody key={story.id} story={story} related={related} onOpen={onOpen} />
        </div>
      )}
    </dialog>
  )
}
