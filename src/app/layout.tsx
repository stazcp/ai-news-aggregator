import type { Metadata, Viewport } from 'next'
import { Barlow_Condensed, IBM_Plex_Mono } from 'next/font/google'
import { Analytics } from '@vercel/analytics/next'
import './globals.css'
import QueryProvider from '@/components/QueryProvider'
import { isProjectPaused } from '@/lib/config/projectState'

const condensed = Barlow_Condensed({
  variable: '--font-condensed',
  subsets: ['latin'],
  weight: ['500', '600', '700'],
})
// Instrument readouts only
const mono = IBM_Plex_Mono({ variable: '--font-plex', subsets: ['latin'], weight: ['500', '600'] })

export const metadata: Metadata = {
  title: 'AI News Aggregator',
  description: 'Each story once, built from every outlet that reported it.',
}

export const viewport: Viewport = {
  themeColor: '#0c0d0e',
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${condensed.variable} ${mono.variable}`}>
      <body>
        <QueryProvider>{children}</QueryProvider>
        {!isProjectPaused() && <Analytics />}
      </body>
    </html>
  )
}
