/** Selects TOON syntax. TOONL has a separate record grammar. */
export type ToonProfile = 'canonical' | 'reddb'

export function resolveProfile(profile: unknown = 'reddb'): ToonProfile {
  if (profile === 'canonical' || profile === 'reddb') return profile
  throw new TypeError('Invalid profile. Expected canonical or reddb')
}
