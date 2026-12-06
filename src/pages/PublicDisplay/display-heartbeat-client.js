import { apiRequest } from '../../services/api'

const credentialStorageKey = 'queuemate-public-display-heartbeat'

function isCredential(value) {
  return value
    && typeof value.displayId === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value.displayId)
    && typeof value.token === 'string'
    && /^[A-Za-z0-9_-]{43}$/.test(value.token)
}

function readCredential() {
  const saved = localStorage.getItem(credentialStorageKey)
  if (!saved) return null

  let credential
  try {
    credential = JSON.parse(saved)
  } catch {
    localStorage.removeItem(credentialStorageKey)
    return null
  }

  if (!isCredential(credential)) {
    localStorage.removeItem(credentialStorageKey)
    return null
  }
  return credential
}

async function createCredential() {
  const credential = await apiRequest('/public/display-heartbeats', {
    method: 'POST',
  })
  if (!isCredential(credential)) {
    throw new Error('The backend returned an invalid display heartbeat credential.')
  }
  localStorage.setItem(credentialStorageKey, JSON.stringify(credential))
  return credential
}

async function getOrCreateCredential() {
  return readCredential() ?? createCredential()
}

export async function sendDisplayHeartbeat() {
  let credential = await getOrCreateCredential()
  const send = () => apiRequest(
    `/public/display-heartbeats/${credential.displayId}/heartbeat`,
    {
      method: 'POST',
      body: { token: credential.token },
    },
  )

  try {
    return await send()
  } catch (error) {
    if (error.status !== 401) throw error
    localStorage.removeItem(credentialStorageKey)
    credential = await createCredential()
    return send()
  }
}
