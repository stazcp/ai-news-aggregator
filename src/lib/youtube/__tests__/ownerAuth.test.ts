import { checkOwner, getOwnerConfig, getOwnerEmails } from '../ownerAuth'

describe('lib/youtube/ownerAuth', () => {
  const original = process.env.YOUTUBE_OWNER_EMAILS

  afterEach(() => {
    if (original === undefined) delete process.env.YOUTUBE_OWNER_EMAILS
    else process.env.YOUTUBE_OWNER_EMAILS = original
  })

  describe('getOwnerEmails', () => {
    it('splits on commas, trims, lowercases and drops empties', () => {
      process.env.YOUTUBE_OWNER_EMAILS = '  A@Example.com ,, b@example.COM , '
      expect(getOwnerEmails()).toEqual(['a@example.com', 'b@example.com'])
    })

    it('drops non-ASCII and malformed configured entries', () => {
      process.env.YOUTUBE_OWNER_EMAILS = '\u212Aim@example.com, not-an-email, ok@example.com'
      expect(getOwnerEmails()).toEqual(['ok@example.com'])
    })

    it('fails closed when every configured entry is rejected', () => {
      process.env.YOUTUBE_OWNER_EMAILS = 'jos\u00e9@example.com'
      expect(getOwnerEmails()).toEqual([])
      // Set but with no usable entry: a distinct reason, not "set the variable"
      expect(checkOwner({ email: 'jos\u00e9@example.com', emailVerified: true })).toBe(
        'owner_list_invalid'
      )
    })

    it('strips surrounding quotes from entries and from the whole value', () => {
      process.env.YOUTUBE_OWNER_EMAILS = `"a@example.com", 'b@example.com'`
      expect(getOwnerEmails()).toEqual(['a@example.com', 'b@example.com'])
      process.env.YOUTUBE_OWNER_EMAILS = '"a@example.com, b@example.com"'
      expect(getOwnerEmails()).toEqual(['a@example.com', 'b@example.com'])
    })

    it('counts refused entries', () => {
      process.env.YOUTUBE_OWNER_EMAILS = 'nope, ok@example.com, , "jos\u00e9@example.com"'
      expect(getOwnerConfig()).toEqual({ owners: ['ok@example.com'], rejected: 2 })
    })

    it('returns [] when unset or blank', () => {
      delete process.env.YOUTUBE_OWNER_EMAILS
      expect(getOwnerEmails()).toEqual([])
      process.env.YOUTUBE_OWNER_EMAILS = '   '
      expect(getOwnerEmails()).toEqual([])
    })
  })

  describe('checkOwner', () => {
    const owners = ['owner@example.com']

    it('allows a verified owner email, ignoring case and whitespace', () => {
      expect(checkOwner({ email: ' Owner@EXAMPLE.com ', emailVerified: true }, owners)).toBe(
        'allowed'
      )
    })

    it('refuses a verified email that is not listed', () => {
      expect(checkOwner({ email: 'other@example.com', emailVerified: true }, owners)).toBe(
        'not_owner'
      )
    })

    it('refuses a listed email that is not verified', () => {
      expect(checkOwner({ email: 'owner@example.com', emailVerified: false }, owners)).toBe(
        'email_unverified'
      )
    })

    it('refuses a token without an email', () => {
      expect(checkOwner({ email: null, emailVerified: false }, owners)).toBe('email_missing')
    })

    it('fails closed when no owner is configured', () => {
      expect(checkOwner({ email: 'owner@example.com', emailVerified: true }, [])).toBe(
        'no_owner_configured'
      )
      delete process.env.YOUTUBE_OWNER_EMAILS
      expect(checkOwner({ email: 'owner@example.com', emailVerified: true })).toBe(
        'no_owner_configured'
      )
    })

    it('refuses non-ASCII addresses rather than case-folding them', () => {
      // U+212A KELVIN SIGN and U+0130 dotted capital I both lowercase to ASCII letters
      expect(checkOwner({ email: '\u212Aim@example.com', emailVerified: true }, ['kim@example.com'])).toBe(
        'not_owner'
      )
      expect(checkOwner({ email: '\u0130an@example.com', emailVerified: true }, ['ian@example.com'])).toBe(
        'not_owner'
      )
      expect(checkOwner({ email: 'jos\u00e9@example.com', emailVerified: true }, owners)).toBe(
        'not_owner'
      )
    })

    it('does not match on a substring or a different domain', () => {
      expect(checkOwner({ email: 'owner@example.com.evil', emailVerified: true }, owners)).toBe(
        'not_owner'
      )
      expect(checkOwner({ email: 'xowner@example.com', emailVerified: true }, owners)).toBe(
        'not_owner'
      )
    })
  })
})
