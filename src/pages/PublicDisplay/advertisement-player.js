export const ADVERTISEMENT_VIDEO_SOURCES = [
  '/videos/DREAM_BIG._STUDY_SMART._PAY_LESS._At_San_Isidr.mp4',
  '/videos/Education_that_inspires._Formatio.mp4',
  '/videos/Ready_to_elevate_your_future_Discover_the_vibrant_courses_at_San_Isidro_College_Enrollment_is_still_ongoing_and_c.mp4',
  '/videos/YOUR_FUTURE_STARTS_HERE_Enrolment_at_San_Isidro_College_is_st.mp4',
]

export const ADVERTISEMENT_VOLUME = 0.6
const MAX_ADVERTISEMENT_VOLUME = 0.75

export function getNextAdvertisementIndex(index) {
  return (index + 1) % ADVERTISEMENT_VIDEO_SOURCES.length
}

export function createAdvertisementAudioCoordinator(getVideo) {
  let activeAnnouncements = 0
  let previousAudioState = null

  function mute(video) {
    if (!previousAudioState) {
      previousAudioState = {
        volume: Math.min(video.volume, MAX_ADVERTISEMENT_VOLUME),
        muted: video.muted,
      }
    }
    video.muted = true
  }

  function restore() {
    const video = getVideo()
    if (video && previousAudioState) {
      video.volume = previousAudioState.volume
      video.muted = previousAudioState.muted
    }
    previousAudioState = null
  }

  return {
    attachVideo(video) {
      if (!video) return
      video.volume = ADVERTISEMENT_VOLUME
      if (activeAnnouncements > 0) mute(video)
    },
    beginAnnouncement() {
      activeAnnouncements += 1
      const video = getVideo()
      if (video) mute(video)
    },
    finishAnnouncement() {
      if (activeAnnouncements === 0) return
      activeAnnouncements -= 1
      if (activeAnnouncements === 0) restore()
    },
    cancelAnnouncements() {
      activeAnnouncements = 0
      restore()
    },
    isAnnouncementActive() {
      return activeAnnouncements > 0
    },
  }
}
