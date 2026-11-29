export function normalizeApiBaseUrl(value, { production = false } = {}) {
  const configuredUrl = value?.trim().replace(/\/+$/, '') || '/api/v1'
  if (configuredUrl === '/api/v1') return configuredUrl

  let url
  try {
    url = new URL(configuredUrl)
  } catch {
    throw new Error('VITE_API_BASE_URL must be an absolute backend URL ending in /api/v1.')
  }

  if (
    !['http:', 'https:'].includes(url.protocol)
    || url.username
    || url.password
    || url.search
    || url.hash
    || url.pathname !== '/api/v1'
  ) {
    throw new Error('VITE_API_BASE_URL must be a backend origin ending in /api/v1.')
  }

  if (production && url.protocol !== 'https:') {
    throw new Error('VITE_API_BASE_URL must use HTTPS in production.')
  }

  return `${url.origin}/api/v1`
}

export function getApiOrigin(apiBaseUrl, pageOrigin) {
  return new URL(apiBaseUrl, pageOrigin).origin
}
