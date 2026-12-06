import { useCallback, useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { io } from 'socket.io-client'
import { apiRequest, getBackendOrigin } from '../../services/api'
import {
  ADVERTISEMENT_VIDEO_SOURCES,
  ADVERTISEMENT_VOLUME,
  createAdvertisementAudioCoordinator,
  getNextAdvertisementIndex,
} from './advertisement-player'
import { sendDisplayHeartbeat } from './display-heartbeat-client'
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
  const [advertisementPlaybackBlocked, setAdvertisementPlaybackBlocked] = useState(false)
  const [queue, setQueue] = useState(null)
  const [queueLoading, setQueueLoading] = useState(true)
  const [queueError, setQueueError] = useState('')
  const [dailyEntryCode, setDailyEntryCode] = useState(null)
  const [dailyEntryCodeError, setDailyEntryCodeError] = useState('')
  const [socketConnected, setSocketConnected] = useState(false)
  const [heartbeatError, setHeartbeatError] = useState('')
  const [voiceEnabled, setVoiceEnabled] = useState(false)
  const advertisementVideoRef = useRef(null)
  const advertisementAudioUnlockedRef = useRef(false)
  const advertisementAudioCoordinatorRef = useRef(null)
  if (!advertisementAudioCoordinatorRef.current) {
    advertisementAudioCoordinatorRef.current = createAdvertisementAudioCoordinator(
      () => advertisementVideoRef.current,
    )
  }
  const attachAdvertisementVideo = useCallback((video) => {
    advertisementVideoRef.current = video
    advertisementAudioCoordinatorRef.current.attachVideo(video)
  }, [])
  const refreshQueueRef = useRef(null)
  const socketConnectedRef = useRef(false)
  const sendDisplayHeartbeatRef = useRef(null)
  const voiceEnabledRef = useRef(false)
  const announcedCallIds = useRef(new Set())
  const hasServingTicket = queue?.windows.some((queueWindow) => (
    Boolean(queueWindow.currentTicketNumber)
  ))
  const statusLabel = queueError
    ? queue ? 'STALE DATA' : 'DATA ERROR'
    : socketConnected && queue ? 'LIVE' : 'CONNECTING'

  function advanceAdvertisement(index) {
    setAdvertisementIndex((currentIndex) => (
      currentIndex === index
        ? getNextAdvertisementIndex(currentIndex)
        : currentIndex
    ))
  }

  const attemptAdvertisementPlayback = useCallback((enableSound = false) => {
    const video = advertisementVideoRef.current
    if (!video) return

    video.volume = ADVERTISEMENT_VOLUME
    if (enableSound) advertisementAudioUnlockedRef.current = true
    if (
      advertisementAudioUnlockedRef.current
      && !advertisementAudioCoordinatorRef.current.isAnnouncementActive()
    ) {
      video.muted = false
    }

    const playback = video.play()
    if (playback) {
      void playback.then(
        () => {
          if (!video.muted) setAdvertisementPlaybackBlocked(false)
        },
        (error) => {
          if (error.name === 'NotAllowedError') {
            setAdvertisementPlaybackBlocked(true)
            if (!video.muted) {
              video.muted = true
              const mutedPlayback = video.play()
              if (mutedPlayback) {
                void mutedPlayback.catch((mutedPlaybackError) => {
                  if (mutedPlaybackError.name !== 'AbortError') {
                    console.error(
                      'Unable to autoplay the public display advertisement',
                      mutedPlaybackError,
                    )
                  }
                })
              }
            }
          } else if (error.name !== 'AbortError') {
            console.error('Unable to play the public display advertisement', error)
          }
        },
      )
    }
  }, [])

  useEffect(() => {
    attemptAdvertisementPlayback()
  }, [advertisementIndex, attemptAdvertisementPlayback])

  useEffect(() => {
    let active = true
    let heartbeatInFlight = false

    async function sendHeartbeat() {
      if (!socketConnectedRef.current || heartbeatInFlight) return
      heartbeatInFlight = true
      try {
        await sendDisplayHeartbeat()
        if (active) setHeartbeatError('')
      } catch {
        if (active) setHeartbeatError('The public display heartbeat could not be confirmed. Retrying…')
      } finally {
        heartbeatInFlight = false
      }
    }

    sendDisplayHeartbeatRef.current = sendHeartbeat
    const heartbeatTimer = window.setInterval(() => void sendHeartbeat(), 30 * 1000)
    if (socketConnectedRef.current) void sendHeartbeat()

    return () => {
      active = false
      sendDisplayHeartbeatRef.current = null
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
      const audioCoordinator = advertisementAudioCoordinatorRef.current
      audioCoordinator.beginAnnouncement()
      let announcementFinished = false
      const finishAnnouncement = () => {
        if (announcementFinished) return
        announcementFinished = true
        audioCoordinator.finishAnnouncement()
      }
      utterance.onend = finishAnnouncement
      utterance.onerror = finishAnnouncement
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
      advertisementAudioCoordinatorRef.current.cancelAnnouncements()
      socket.disconnect()
    }
  }, [])

  function toggleVoiceAnnouncements() {
    const enabled = !voiceEnabled
    voiceEnabledRef.current = enabled
    setVoiceEnabled(enabled)
    if (!enabled) {
      window.speechSynthesis?.cancel()
      advertisementAudioCoordinatorRef.current.cancelAnnouncements()
    }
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

        <div className="tv-display__layout">
          <div className="tv-display__left-column">
            <section className="tv-advertisement" aria-label="San Isidro College advertisements">
              <div className="tv-advertisement__image">
                <video
                  key={advertisementIndex}
                  ref={attachAdvertisementVideo}
                  src={ADVERTISEMENT_VIDEO_SOURCES[advertisementIndex]}
                  poster={displayAdvertisement[0]?.image}
                  autoPlay
                  playsInline
                  preload="auto"
                  aria-label="San Isidro College advertisement"
                  onEnded={() => advanceAdvertisement(advertisementIndex)}
                  onError={() => advanceAdvertisement(advertisementIndex)}
                />
              </div>
              <div className="tv-advertisement__shade" />
              {advertisementPlaybackBlocked && (
                <button
                  className="tv-advertisement__play-control"
                  type="button"
                  onClick={() => attemptAdvertisementPlayback(true)}
                >
                  Enable advertisement audio
                </button>
              )}
            </section>

            <footer className="tv-display__queue-footer" aria-label="Queue entry and latest queue number">
              <aside className="tv-qr-card" aria-label="QueueMate daily queue-entry code">
                <div className="tv-qr-card__code">
                  {dailyEntryCode
                    ? <QRCodeSVG value={dailyEntryCode} size={180} level="M" marginSize={2} />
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
              <div className="tv-advertisement__latest">
                <span>LATEST QUEUE NUMBER</span>
                <strong>{queue?.latestIssuedQueueNumber ?? '—'}</strong>
              </div>
            </footer>
          </div>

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
            {heartbeatError && (
              <div className="tv-display__connection-message" role="status">
                {heartbeatError}
                <button type="button" onClick={() => void sendDisplayHeartbeatRef.current?.()}>
                  Retry
                </button>
              </div>
            )}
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
