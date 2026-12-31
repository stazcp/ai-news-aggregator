import { plural } from '@/lib/utils'
import BubblesView from './BubblesView'
import HeadlinesView from './HeadlinesView'
import type { FrontPageView } from './types'

/** The front page's looks. The first is the default; adding one here adds it to the switch. */
export const VIEWS: [FrontPageView, ...FrontPageView[]] = [
  {
    id: 'headlines',
    label: 'Headlines',
    title: ['Same story,', 'different headlines'],
    intro: (page) =>
      `We group ${plural(page.reportCount, 'report')} from ${plural(page.outletCount, 'outlet')} into ${plural(page.stories.length, 'story', 'stories')}, so you can see what happened and how each outlet told it.`,
    Component: HeadlinesView,
  },
  {
    id: 'bubbles',
    label: 'Bubbles',
    title: ['Bigger bubble,', 'bigger story'],
    intro: () => 'Each bubble is one story. The bigger it is, the more outlets are covering it.',
    Component: BubblesView,
  },
]
