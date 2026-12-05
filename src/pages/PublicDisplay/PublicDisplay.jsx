import { useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { io } from 'socket.io-client'
import { apiRequest, getBackendOrigin } from '../../services/api'
import {
  getOrCreateDisplaySession,
  sendDisplayHeartbeat,
} from './display-session-client'
import { displayAdvertisement } from './displayMockData'
import './PublicDisplay.css'

const queueEvents = [
  'ticket:issued',
  'ticket:called',
  'ticket:completed',
  'ticket:skipped',
  'window:updated',
  'notification:created',
]

function formatClock(date) {
  return date.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
}

function WindowCard({ window }) {
  const isUnavailable = window.status !== 'available'
  const ticketIsServing = Boolean(window.currentTicketNumber)
  const stateLabel = ticketIsServing ? 'SERVING' : isUnavailable ? 'UNAVAILABLE' : 'AVAILABLE'
  const cardState = ticketIsServing ? 'serving' : isUnavailable ? 'unavailable' : 'available'

  return (
    <article className={`tv-window-card tv-window-card--${cardState}`}>
      <div className="tv-window-card__heading">
        <h2>WINDOW {window.number}</h2>
        <span className="tv-window-card__state">{stateLabel}</span>
      </div>
      <div className="tv-window-card__details">
        <strong className={ticketIsServing ? '' : 'tv-window-card__idle'}>
          {ticketIsServing ? window.currentTicketNumber : '—'}
        </strong>
      </div>
    </article>
  )
}

function PublicDisplay() {
  const [now, setNow] = useState(() => new Date())
  const [advertisementIndex, setAdvertisementIndex] = useState(0)
  const [queue, setQueue] = useState(null)
  const [queueLoading, setQueueLoading] = useState(true)
  const [queueError, setQueueError] = useState('')
  const [dailyEntryCode, setDailyEntryCode] = useState(null)
  const [dailyEntryCodeError, setDailyEntryCodeError] = useState('')
  const [socketConnected, setSocketConnected] = useState(false)
  const [displaySession, setDisplaySession] = useState({ status: 'checking' })
  const [voiceEnabled, setVoiceEnabled] = useState(false)
  const refreshQueueRef = useRef(null)
  const socketConnectedRef = useRef(false)
  const sendDisplayHeartbeatRef = useRef(null)
  const voiceEnabledRef = useRef(false)
  const announcedCallIds = useRef(new Set())
  const advertisement = displayAdvertisement[advertisementIndex]
  const hasServingTicket = queue?.windows.some((queueWindow) => (
    Boolean(queueWindow.currentTicketNumber)
  ))
  const statusLabel = queueError
    ? queue ? 'STALE DATA' : 'DATA ERROR'
    : socketConnected && queue ? 'LIVE' : 'CONNECTING'

  useEffect(() => {
    let active = true
    let checking = false
    let heartbeatInFlight = false
    let session = null
    let sessionId = null
    let heartbeatTimer

    async function sendHeartbeat() {
      if (!session || !socketConnectedRef.current || heartbeatInFlight) return
      heartbeatInFlight = true
      try {
        await sendDisplayHeartbeat(session)
        if (active) setDisplaySession({ status: 'active' })
      } catch {
        if (active) {
          setDisplaySession({
            status: 'error',
            message: 'Secure TV heartbeat could not be confirmed. Retrying…',
          })
        }
      } finally {
        heartbeatInFlight = false
      }
    }

    async function refreshDisplaySession() {
      if (checking) return
      checking = true
      try {
        const nextSession = await getOrCreateDisplaySession()
        if (!active) return
        session = nextSession
        if (sessionId !== nextSession.sessionId) {
          window.clearInterval(heartbeatTimer)
          sessionId = nextSession.sessionId
          heartbeatTimer = undefined
        }
        if (nextSession.status === 'pending') {
          window.clearInterval(heartbeatTimer)
          heartbeatTimer = undefined
          sendDisplayHeartbeatRef.current = null
          setDisplaySession({
            status: 'pending',
            pairingCode: nextSession.pairingCode,
            expiresAt: nextSession.expiresAt,
          })
        } else {
          setDisplaySession({ status: 'active' })
          sendDisplayHeartbeatRef.current = sendHeartbeat
          if (!heartbeatTimer) {
            if (socketConnectedRef.current) void sendHeartbeat()
            heartbeatTimer = window.setInterval(() => void sendHeartbeat(), 30 * 1000)
          }
        }
      } catch {
        if (active) {
          setDisplaySession({
            status: 'error',
            message: 'Secure TV pairing is unavailable. The public display will keep retrying.',
          })
        }
      } finally {
        checking = false
      }
    }

    void refreshDisplaySession()
    const statusTimer = window.setInterval(() => {
      void refreshDisplaySession()
    }, 15 * 1000)

    return () => {
      active = false
      sendDisplayHeartbeatRef.current = null
      window.clearInterval(statusTimer)
      window.clearInterval(heartbeatTimer)
    }
  }, [])

  useEffect(() => {
    let active = true
    let latestRequestId = 0

    async function refreshQueue() {
      const requestId = ++latestRequestId
      try {
        const response = await apiRequest('/public/queue')
        if (!active || requestId !== latestRequestId) return
        setQueue(response)
        setQueueError('')
      } catch (error) {
        if (!active || requestId !== latestRequestId) return
        setQueueError(error instanceof Error
          ? error.message
          : 'Unable to load the public queue.')
      } finally {
        if (active && requestId === latestRequestId) setQueueLoading(false)
      }
    }

    refreshQueueRef.current = refreshQueue
    void refreshQueue()

    const socket = io(getBackendOrigin())
    const handleConnect = () => {
      socketConnectedRef.current = true
      setSocketConnected(true)
      void sendDisplayHeartbeatRef.current?.()
      void refreshQueue()
    }
    const handleDisconnect = () => {
      socketConnectedRef.current = false
      setSocketConnected(false)
    }
    const handleCall = (event) => {
      void refreshQueue()
      if (!voiceEnabledRef.current || !window.speechSynthesis) return
      const callId = event?.callId
        ?? `${event?.businessDate}:${event?.ticketId}:${event?.callAttempt}`
      if (!event?.ticketNumber || !event?.windowNumber || announcedCallIds.current.has(callId)) {
        return
      }
      announcedCallIds.current.add(callId)
      const spokenNumber = String(event.ticketNumber).split('').join(' ')
      const utterance = new SpeechSynthesisUtterance(
        `Now serving, number ${spokenNumber}, window ${event.windowNumber}.`,
      )
      utterance.lang = 'en-PH'
      window.speechSynthesis.speak(utterance)
    }

    socket.on('connect', handleConnect)
    socket.on('disconnect', handleDisconnect)
    socket.on('connect_error', handleDisconnect)
    for (const event of queueEvents.filter((name) => name !== 'ticket:called')) {
      socket.on(event, refreshQueue)
    }
    socket.on('ticket:called', handleCall)
    return () => {
      active = false
      socketConnectedRef.current = false
      refreshQueueRef.current = null
      window.speechSynthesis?.cancel()
      socket.disconnect()
    }
  }, [])

  function toggleVoiceAnnouncements() {
    const enabled = !voiceEnabled
    voiceEnabledRef.current = enabled
    setVoiceEnabled(enabled)
    if (!enabled) window.speechSynthesis?.cancel()
  }

  useEffect(() => {
    let active = true
    let requestInFlight = false

    async function refreshDailyEntryCode() {
      if (requestInFlight) return
      requestInFlight = true
      try {
        const response = await apiRequest('/public/queue-entry-code')
        if (!/^[A-Z0-9]{6}$/.test(response.code)) {
          throw new Error('The backend returned an invalid daily code.')
        }
        if (active) {
          setDailyEntryCode(response.code)
          setDailyEntryCodeError('')
        }
      } catch {
        if (active) {
          setDailyEntryCode(null)
          setDailyEntryCodeError('The daily queue-entry code is unavailable.')
        }
      } finally {
        requestInFlight = false
      }
    }

    void refreshDailyEntryCode()
    const timer = window.setInterval(() => {
      void refreshDailyEntryCode()
    }, 30 * 1000)

    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (displayAdvertisement.length < 2) return undefined

    const timer = window.setInterval(() => {
      setAdvertisementIndex((index) => (index + 1) % displayAdvertisement.length)
    }, 12000)
    return () => window.clearInterval(timer)
  }, [])

  return (
    <>
      <main className="tv-display">
        <header className="tv-display__header">
          <a className="tv-display__brand" href="/display" aria-label="QueueMate public display">
            <span className="tv-display__brand-mark">Q</span>
            <span>Queue<span>Mate</span></span>
          </a>
          <div className="tv-display__location">
            <span className="tv-display__school">SAN ISIDRO COLLEGE</span>
            <span className="tv-display__business-office">BUSINESS OFFICE</span>
          </div>
          <div className="tv-display__header-right">
            <button
              className="tv-display__voice-control"
              type="button"
              onClick={toggleVoiceAnnouncements}
              disabled={!('speechSynthesis' in window)}
              aria-pressed={voiceEnabled}
              title={('speechSynthesis' in window)
                ? 'Enable or mute ticket call announcements'
                : 'Voice announcements are not supported by this browser'}
            >
              {voiceEnabled ? 'Mute voice' : 'Enable voice announcements'}
            </button>
            <div className="tv-display__system-status"><i /> {statusLabel}</div>
            <div className="tv-display__datetime">
              <strong>{formatClock(now)}</strong>
              <span>{now.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}</span>
            </div>
          </div>
        </header>

        {displaySession.status === 'pending' && (
          <aside className="tv-display__pairing" role="status">
            <strong>Authorize this TV in System Admin → System Health</strong>
            <span>Pairing code</span>
            <code>{displaySession.pairingCode}</code>
            <small>This code expires at {new Date(displaySession.expiresAt).toLocaleTimeString()}.</small>
          </aside>
        )}
        {displaySession.status === 'error' && (
          <aside className="tv-display__pairing tv-display__pairing--error" role="status">
            {displaySession.message}
          </aside>
        )}

        <div className="tv-display__layout">
          <section className="tv-advertisement" aria-label="Campus advertisement preview">
            <div className="tv-advertisement__image">
              <img src={advertisement.image} alt="" />
            </div>
            <div className="tv-advertisement__shade" />
            <div className="tv-advertisement__copy">
              <span className="tv-display__eyebrow">{advertisement.eyebrow}</span>
              <h1>{advertisement.title}</h1>
              <p>{advertisement.description}</p>
              <span className="tv-advertisement__placeholder">{advertisement.note}</span>
            </div>
            <div className="tv-advertisement__latest">
              <span>LATEST QUEUE NUMBER</span>
              <strong>{queue?.latestIssuedQueueNumber ?? '—'}</strong>
            </div>
            <aside className="tv-qr-card" aria-label="QueueMate daily queue-entry code">
              <div className="tv-qr-card__code">
                {dailyEntryCode
                  ? <QRCodeSVG value={dailyEntryCode} size={180} level="M" includeMargin />
                  : <span role="status">{dailyEntryCodeError || 'Loading daily code…'}</span>}
              </div>
              <div className="tv-qr-card__copy">
                <span>SCAN TO START QUEUE ENTRY</span>
                <p>Or enter today's six-character code in the student app:</p>
                {dailyEntryCode && (
                  <code className="tv-qr-card__manual-code">{dailyEntryCode}</code>
                )}
              </div>
            </aside>
            {displayAdvertisement.length > 1 && (
              <div className="tv-advertisement__pagination" aria-label="Advertisement slides">
                {displayAdvertisement.map((slide, index) => (
                  <span
                    className={index === advertisementIndex ? 'is-active' : ''}
                    key={slide.title}
                  />
                ))}
              </div>
            )}
          </section>

          <section className="tv-queue-column" aria-label="Cashier windows and serving tickets">
            <header className="tv-queue-column__heading">
              <div>
                <span className="tv-display__eyebrow">BUSINESS OFFICE</span>
                <h1>Now Serving</h1>
              </div>
              <span className={`tv-queue-column__live ${socketConnected ? 'is-connected' : 'is-disconnected'}`}>
                <i /> {socketConnected ? 'LIVE UPDATES' : 'RECONNECTING'}
              </span>
            </header>
            {queueError && queue && (
              <div className="tv-display__connection-message" role="status">
                Live queue refresh failed: {queueError}. Showing the last loaded data.
                <button type="button" onClick={() => void refreshQueueRef.current?.()}>
                  Retry
                </button>
              </div>
            )}
            {queueLoading && !queue && (
              <div className="tv-display__queue-state" role="status">
                Connecting to the live queue…
              </div>
            )}
            {!queueLoading && !queue && (
              <div className="tv-display__queue-state" role="alert">
                <strong>Queue data is unavailable.</strong>
                <span>{queueError}</span>
                <button type="button" onClick={() => void refreshQueueRef.current?.()}>
                  Retry connection
                </button>
              </div>
            )}
            {queue && queue.windows.length === 0 && (
              <div className="tv-display__queue-state" role="status">
                No cashier windows are configured.
              </div>
            )}
            {queue && queue.windows.length > 0 && (
              <div className="tv-queue-column__windows">
                {queue.windows.map((queueWindow) => (
                  <WindowCard key={queueWindow.windowNumber} window={{
                    number: queueWindow.windowNumber,
                    status: queueWindow.status,
                    currentTicketNumber: queueWindow.currentTicketNumber,
                  }} />
                ))}
              </div>
            )}
            <footer className="tv-queue-column__footer">
              {queue && queue.waitingCount === 0 && !hasServingTicket
                ? 'No active queue tickets · Queue numbers reset each business day'
                : queue
                  ? `${queue.waitingCount} waiting · Queue numbers reset each business day`
                  : 'Queue numbers reset each business day'}
            </footer>
          </section>
        </div>
      </main>
      <main className="tv-display-restriction">
        This display is intended for a PC connected to a TV.
      </main>
    </>
  )
}

export default PublicDisplay
