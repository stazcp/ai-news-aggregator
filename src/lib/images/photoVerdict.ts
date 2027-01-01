/**
 * What is wrong with a picture:
 * - small: too few pixels to fill a phone's width
 * - blurry: a small picture blown up, or out of focus everywhere
 * - logo: a name or mark on a plain background
 */
export type PhotoVerdict = 'ok' | 'small' | 'blurry' | 'logo'

/** Narrower than this, a picture looks soft once it fills a tile. */
/** Narrower is an icon or a tracking pixel, never shown. */
export const ICON_WIDTH = 120
export const SMALL_WIDTH = 480

/** Where the ingest job leaves its verdicts, by picture address, for the site to read. */
export const PHOTO_VERDICTS_KEY = 'photo-verdicts'
