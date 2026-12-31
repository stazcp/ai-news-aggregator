import type { Metadata, Viewport } from 'next'
import { Schibsted_Grotesk, Source_Serif_4 } from 'next/font/google'
import { Analytics } from '@vercel/analytics/next'
import './globals.css'
import QueryProvider from '@/components/QueryProvider'
import { isProjectPaused } from '@/lib/config/projectState'

const schibsted = Schibsted_Grotesk({ variable: '--font-schibsted', subsets: ['latin'] })
const sourceSerif = Source_Serif_4({ variable: '--font-source-serif', subsets: ['latin'] })

export const metadata: Metadata = {
  title: 'AI News Aggregator',
  description: 'Each story once, built from every outlet that reported it.',
}

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fcfcfb' },
    { media: '(prefers-color-scheme: dark)', color: '#121417' },
  ],
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${schibsted.variable} ${sourceSerif.variable}`}>
      <body>
        <QueryProvider>{children}</QueryProvider>
        {!isProjectPaused() && <Analytics />}
      </body>
    </html>
  )
}
