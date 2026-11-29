export function isOriginAllowed(origin, allowedOrigins) {
  return !origin || allowedOrigins.includes(origin)
}

export function createCorsOrigin(allowedOrigins) {
  return (origin, callback) => {
    if (isOriginAllowed(origin, allowedOrigins)) {
      callback(null, true)
      return
    }

    const error = new Error('Origin is not allowed by CORS')
    error.code = 'CORS_ORIGIN_DENIED'
    callback(error)
  }
}
