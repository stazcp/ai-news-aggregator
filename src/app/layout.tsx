import type { Metadata, Viewport } from 'next'
import { Barlow, Barlow_Condensed, Chakra_Petch, Saira_Stencil_One } from 'next/font/google'
import { Analytics } from '@vercel/analytics/next'
import './globals.css'
import QueryProvider from '@/components/QueryProvider'
import { isProjectPaused } from '@/lib/config/projectState'
import { THEME_SCRIPT } from '@/lib/themes'

const barlow = Barlow({
  variable: '--font-barlow',
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
})
// Headlines, a typeface a theme. Only the default's is fetched ahead; a browser
// gets another when a reader picks that theme.
const chakra = Chakra_Petch({
  variable: '--font-chakra',
  subsets: ['latin'],
  weight: '700',
})
const stencil = Saira_Stencil_One({
  variable: '--font-stencil',
  subsets: ['latin'],
  weight: '400',
  preload: false,
})
const condensed = Barlow_Condensed({
  variable: '--font-condensed',
  subsets: ['latin'],
  weight: '700',
  preload: false,
})
const fonts = [barlow, chakra, stencil, condensed].map((font) => font.variable).join(' ')

export const metadata: Metadata = {
  title: 'AI News Aggregator',
  description: 'Each story once, built from every outlet that reported it.',
}

export const viewport: Viewport = {
  themeColor: '#050b08',
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    // The script sets data-theme before React compares the two
    <html lang="en" className={fonts} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        <QueryProvider>{children}</QueryProvider>
        {!isProjectPaused() && <Analytics />}
      </body>
    </html>
  )
}
