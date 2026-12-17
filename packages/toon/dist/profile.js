export function resolveProfile(profile = 'reddb') {
    if (profile === 'canonical' || profile === 'reddb')
        return profile;
    throw new TypeError('Invalid profile. Expected canonical or reddb');
}
