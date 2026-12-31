import type { Metadata, Viewport } from 'next'
import { Archivo, Geist } from 'next/font/google'
import { Analytics } from '@vercel/analytics/next'
import './globals.css'
import QueryProvider from '@/components/QueryProvider'
import { isProjectPaused } from '@/lib/config/projectState'

const geist = Geist({ variable: '--font-geist', subsets: ['latin'] })
// Headlines: wide and heavy, which is what the width axis is for
const archivo = Archivo({ variable: '--font-archivo', subsets: ['latin'], axes: ['wdth'] })

export const metadata: Metadata = {
  title: 'AI News Aggregator',
  description: 'Each story once, built from every outlet that reported it.',
}

export const viewport: Viewport = {
  themeColor: '#0f1419',
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${geist.variable} ${archivo.variable}`}>
      <body>
        <QueryProvider>{children}</QueryProvider>
        {!isProjectPaused() && <Analytics />}
      </body>
    </html>
  )
}
