/** Selects TOON syntax. TOONL has a separate record grammar. */
export type ToonProfile = 'canonical' | 'reddb';
export declare function resolveProfile(profile?: unknown): ToonProfile;
