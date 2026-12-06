import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ADVERTISEMENT_VIDEO_SOURCES,
  ADVERTISEMENT_VOLUME,
  createAdvertisementAudioCoordinator,
  getNextAdvertisementIndex,
} from './advertisement-player.js'

test('advertisements advance in the supplied order and wrap continuously', () => {
  assert.equal(ADVERTISEMENT_VIDEO_SOURCES.length, 4)
  assert.deepEqual(
    ADVERTISEMENT_VIDEO_SOURCES.map((source) => source.slice('/videos/'.length)),
    [
      'DREAM_BIG._STUDY_SMART._PAY_LESS._At_San_Isidr.mp4',
      'Education_that_inspires._Formatio.mp4',
      'Ready_to_elevate_your_future_Discover_the_vibrant_courses_at_San_Isidro_College_Enrollment_is_still_ongoing_and_c.mp4',
      'YOUR_FUTURE_STARTS_HERE_Enrolment_at_San_Isidro_College_is_st.mp4',
    ],
  )

  let index = 0
  const sequence = []
  for (let count = 0; count < ADVERTISEMENT_VIDEO_SOURCES.length; count += 1) {
    sequence.push(index)
    index = getNextAdvertisementIndex(index)
  }

  assert.deepEqual(sequence, [0, 1, 2, 3])
  assert.equal(index, 0)
})

test('60% advertisement audio is muted immediately and restored after announcements', () => {
  const video = { volume: 1, muted: false }
  const coordinator = createAdvertisementAudioCoordinator(() => video)
  coordinator.attachVideo(video)

  assert.equal(ADVERTISEMENT_VOLUME, 0.6)
  assert.equal(video.volume, ADVERTISEMENT_VOLUME)
  assert.ok(video.volume <= 0.75)
  coordinator.beginAnnouncement()
  assert.equal(video.muted, true)
  assert.equal(coordinator.isAnnouncementActive(), true)

  coordinator.finishAnnouncement()
  assert.equal(video.muted, false)
  assert.equal(video.volume, ADVERTISEMENT_VOLUME)
  assert.equal(coordinator.isAnnouncementActive(), false)
})

test('overlapping announcements keep replacement videos muted until all finish', () => {
  let video = { volume: ADVERTISEMENT_VOLUME, muted: false }
  const coordinator = createAdvertisementAudioCoordinator(() => video)
  coordinator.attachVideo(video)
  coordinator.beginAnnouncement()
  coordinator.beginAnnouncement()

  coordinator.finishAnnouncement()
  assert.equal(video.muted, true)

  video = { volume: 1, muted: false }
  coordinator.attachVideo(video)
  assert.equal(video.volume, ADVERTISEMENT_VOLUME)
  assert.equal(video.muted, true)

  coordinator.finishAnnouncement()
  assert.equal(video.volume, ADVERTISEMENT_VOLUME)
  assert.equal(video.muted, false)
})

test('canceling announcements restores advertisement audio', () => {
  const video = { volume: ADVERTISEMENT_VOLUME, muted: false }
  const coordinator = createAdvertisementAudioCoordinator(() => video)
  coordinator.attachVideo(video)
  coordinator.beginAnnouncement()
  coordinator.cancelAnnouncements()

  assert.equal(video.muted, false)
  assert.equal(video.volume, ADVERTISEMENT_VOLUME)
  assert.equal(coordinator.isAnnouncementActive(), false)
})
