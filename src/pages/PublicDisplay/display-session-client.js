import { apiRequest } from '../../services/api'

const databaseName = 'queuemate-display-session'
const objectStoreName = 'sessions'
const activeSessionKey = 'active'

function openSessionDatabase() {
  if (!globalThis.indexedDB) {
    throw new Error('This browser cannot securely store the TV display session.')
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(objectStoreName)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error('TV display session storage is unavailable.'))
  })
}

async function readSession() {
  const database = await openSessionDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(objectStoreName, 'readonly')
    const request = transaction.objectStore(objectStoreName).get(activeSessionKey)
    request.onsuccess = () => resolve(request.result ?? null)
    request.onerror = () => reject(new Error('TV display session could not be loaded.'))
    transaction.oncomplete = () => database.close()
    transaction.onerror = () => reject(new Error('TV display session could not be loaded.'))
  })
}

async function writeSession(session) {
  const database = await openSessionDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(objectStoreName, 'readwrite')
    transaction.objectStore(objectStoreName).put(session, activeSessionKey)
    transaction.oncomplete = () => {
      database.close()
      resolve()
    }
    transaction.onerror = () => {
      database.close()
      reject(new Error('TV display session could not be saved.'))
    }
    transaction.onabort = () => {
      database.close()
      reject(new Error('TV display session could not be saved.'))
    }
  })
}

async function clearSession() {
  const database = await openSessionDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(objectStoreName, 'readwrite')
    transaction.objectStore(objectStoreName).delete(activeSessionKey)
    transaction.oncomplete = () => {
      database.close()
      resolve()
    }
    transaction.onerror = () => {
      database.close()
      reject(new Error('TV display session could not be cleared.'))
    }
    transaction.onabort = () => {
      database.close()
      reject(new Error('TV display session could not be cleared.'))
    }
  })
}

function toBase64Url(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

async function createSession() {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Secure TV pairing requires a modern browser over HTTPS.')
  }
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  )
  const exportedPublicKey = await crypto.subtle.exportKey('jwk', keyPair.publicKey)
  const response = await apiRequest('/public/display-sessions', {
    method: 'POST',
    body: {
      publicKey: {
        kty: exportedPublicKey.kty,
        crv: exportedPublicKey.crv,
        x: exportedPublicKey.x,
        y: exportedPublicKey.y,
      },
    },
  })
  const session = {
    sessionId: response.sessionId,
    privateKey: keyPair.privateKey,
    pairingCode: response.pairingCode,
    expiresAt: response.expiresAt,
  }
  await writeSession(session)
  return { ...session, status: 'pending' }
}

export async function getOrCreateDisplaySession() {
  const saved = await readSession()
  if (saved?.sessionId && saved.privateKey) {
    try {
      const state = await apiRequest(`/public/display-sessions/${saved.sessionId}`)
      if (state.status === 'active') {
        const activeSession = {
          ...saved,
          pairingCode: null,
          expiresAt: null,
          status: 'active',
        }
        await writeSession(activeSession)
        return activeSession
      }
      if (
        state.status === 'pending'
        && typeof saved.pairingCode === 'string'
      ) {
        return { ...saved, status: 'pending' }
      }
    } catch (error) {
      if (error.status !== 404) throw error
    }
    await clearSession()
  }
  return createSession()
}

export async function sendDisplayHeartbeat(session) {
  const challenge = await apiRequest(
    `/public/display-sessions/${session.sessionId}/heartbeat-challenge`,
    { method: 'POST' },
  )
  const message = new TextEncoder().encode(`${session.sessionId}.${challenge.nonce}`)
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    session.privateKey,
    message,
  )
  return apiRequest(`/public/display-sessions/${session.sessionId}/heartbeat`, {
    method: 'POST',
    body: {
      nonce: challenge.nonce,
      signature: toBase64Url(new Uint8Array(signature)),
    },
  })
}
