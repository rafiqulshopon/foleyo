import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  Input,
  BlobSource,
  MATROSKA,
  MkvOutputFormat,
  MP4,
  Mp4OutputFormat,
  Output,
  WEBM,
} from 'mediabunny';
import {
  buildLessonAudioTracks,
  extractEmbeddedAudioTrack,
  formatAudioTrackLabel,
  getAudioLanguageLabel,
  inspectEmbeddedAudioTracks,
  normalizeAudioLanguage,
  pickPreferredAudioTrack,
  preferenceFromTrack,
  readGlobalAudioPreference,
  saveGlobalAudioPreference,
  type LessonAudioTrack,
} from '@/app/lib/audio-tracks';
import { useAudioTrackController } from '@/app/lib/use-audio-track-controller';
import { readCourseSettings } from '@/app/lib/course-settings';
import { FakeFileHandle } from './helpers/fake-fs';
import type { MediaPlayerInstance } from '@vidstack/react';

/**
 * Build a real in-memory dual-audio MP4 file using Mediabunny (two AAC tracks
 * with distinct languages, names, dispositions, and optional start offset).
 */
async function createSyntheticDualAudioMp4(options?: {
  track1Lang?: string;
  track1Name?: string;
  track1Default?: boolean;
  track2Lang?: string;
  track2Name?: string;
  track2Default?: boolean;
  track2StartOffset?: number;
}): Promise<File> {
  const {
    track1Lang = 'hin',
    track1Name = 'Hindi',
    track1Default = true,
    track2Lang = 'eng',
    track2Name = 'English',
    track2Default = false,
    track2StartOffset = 0,
  } = options ?? {};

  const target = new BufferTarget();
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target,
  });

  const src1 = new EncodedAudioPacketSource('aac');
  const src2 = new EncodedAudioPacketSource('aac');

  output.addAudioTrack(src1, {
    languageCode: track1Lang,
    name: track1Name,
    disposition: { default: track1Default },
  });
  output.addAudioTrack(src2, {
    languageCode: track2Lang,
    name: track2Name,
    disposition: { default: track2Default },
  });

  await output.start();

  // Minimal AAC-LC 44.1kHz stereo AudioSpecificConfig (0x12, 0x10)
  const decoderConfig: AudioDecoderConfig = {
    codec: 'mp4a.40.2',
    numberOfChannels: 2,
    sampleRate: 44100,
    description: new Uint8Array([0x12, 0x10]),
  };
  const frameDuration = 1024 / 44100;
  const dummyFrame = new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);

  for (let i = 0; i < 10; i++) {
    const p1 = new EncodedPacket(dummyFrame, 'key', i * frameDuration, frameDuration);
    const p2 = new EncodedPacket(
      dummyFrame,
      'key',
      track2StartOffset + i * frameDuration,
      frameDuration,
    );
    await src1.add(p1, i === 0 ? { decoderConfig } : undefined);
    await src2.add(p2, i === 0 ? { decoderConfig } : undefined);
  }

  src1.close();
  src2.close();
  await output.finalize();

  return new File([target.buffer!], 'lesson.mp4', { type: 'video/mp4' });
}

beforeEach(() => {
  localStorage.clear();
});

describe('audio language normalization & formatting', () => {
  it('normalizes ISO 639-2/T, 639-2/B, BCP-47, and language names to ISO 639-1', () => {
    expect(normalizeAudioLanguage('eng')).toBe('en');
    expect(normalizeAudioLanguage('en-US')).toBe('en');
    expect(normalizeAudioLanguage('English')).toBe('en');
    expect(normalizeAudioLanguage('hin')).toBe('hi');
    expect(normalizeAudioLanguage('Hindi')).toBe('hi');
    expect(normalizeAudioLanguage('fre')).toBe('fr');
    expect(normalizeAudioLanguage('fra')).toBe('fr');
    expect(normalizeAudioLanguage('ger')).toBe('de');
    expect(normalizeAudioLanguage('deu')).toBe('de');
    expect(normalizeAudioLanguage('chi')).toBe('zh');
    expect(normalizeAudioLanguage('zho')).toBe('zh');
    expect(normalizeAudioLanguage('ben')).toBe('bn');
    expect(normalizeAudioLanguage('und')).toBeUndefined();
    expect(normalizeAudioLanguage('unknown')).toBeUndefined();
    expect(normalizeAudioLanguage('')).toBeUndefined();
  });

  it('formats non-redundant labels and ignores generic muxer handler names', () => {
    expect(getAudioLanguageLabel('hin')).toBe('Hindi');
    expect(formatAudioTrackLabel('en', 'SoundHandler', 1)).toBe('English');
    expect(formatAudioTrackLabel('en', 'English', 1)).toBe('English');
    expect(formatAudioTrackLabel('hi', 'Hindi (Original)', 1)).toBe('Hindi (Original)');
    expect(formatAudioTrackLabel('en', 'Commentary', 2)).toBe('English (Commentary)');
    expect(formatAudioTrackLabel(undefined, 'Dubbed Track', 2)).toBe('Dubbed Track');
    expect(formatAudioTrackLabel(undefined, null, 2)).toBe('Audio 2');
  });
});

describe('pickPreferredAudioTrack & persistence', () => {
  const hindiTrack: LessonAudioTrack = {
    id: 'embedded-2',
    source: 'embedded',
    embeddedIndex: 0,
    containerTrackId: 2,
    language: 'hi',
    rawName: 'Hindi',
    label: 'Hindi',
    isNativeDefault: true,
  };
  const englishTrack: LessonAudioTrack = {
    id: 'embedded-3',
    source: 'embedded',
    embeddedIndex: 1,
    containerTrackId: 3,
    language: 'en',
    rawName: 'English',
    label: 'English',
    isNativeDefault: false,
  };

  it('matches by language even when track order swaps in the next video', () => {
    const pref = preferenceFromTrack(englishTrack, 1);
    expect(pickPreferredAudioTrack([hindiTrack, englishTrack], pref)?.id).toBe('embedded-3');

    // Swapped order in next video: English is index 0, Hindi is index 1
    const swapped = [
      { ...englishTrack, id: 'next-1', embeddedIndex: 0, isNativeDefault: true },
      { ...hindiTrack, id: 'next-2', embeddedIndex: 1, isNativeDefault: false },
    ];
    expect(pickPreferredAudioTrack(swapped, pref)?.id).toBe('next-1');
  });

  it('disambiguates multiple tracks of the same language by label', () => {
    const orig: LessonAudioTrack = {
      id: 't1',
      source: 'embedded',
      embeddedIndex: 0,
      language: 'en',
      rawName: 'Original',
      label: 'English (Original)',
      isNativeDefault: true,
    };
    const commentary: LessonAudioTrack = {
      id: 't2',
      source: 'embedded',
      embeddedIndex: 1,
      language: 'en',
      rawName: 'Commentary',
      label: 'English (Commentary)',
      isNativeDefault: false,
    };

    const pref = preferenceFromTrack(commentary, 1);
    expect(pickPreferredAudioTrack([orig, commentary], pref)?.id).toBe('t2');
  });

  it('matches untagged tracks by label or index fallback', () => {
    const t1: LessonAudioTrack = {
      id: 't1',
      source: 'embedded',
      embeddedIndex: 0,
      label: 'Audio 1',
      isNativeDefault: true,
    };
    const t2: LessonAudioTrack = {
      id: 't2',
      source: 'embedded',
      embeddedIndex: 1,
      label: 'Audio 2',
      isNativeDefault: false,
    };

    const pref = preferenceFromTrack(t2, 1);
    expect(pref).toEqual({ index: 1 });
    expect(pickPreferredAudioTrack([t1, t2], pref)?.id).toBe('t2');
  });

  it('falls back to container default when the preferred language is unavailable in a tagged lesson', () => {
    const fr: LessonAudioTrack = {
      id: 'fr',
      source: 'embedded',
      embeddedIndex: 0,
      language: 'fr',
      label: 'French',
      isNativeDefault: true,
    };
    const de: LessonAudioTrack = {
      id: 'de',
      source: 'embedded',
      embeddedIndex: 1,
      language: 'de',
      label: 'German',
      isNativeDefault: false,
    };

    const pref = preferenceFromTrack(englishTrack, 1);
    expect(pickPreferredAudioTrack([fr, de], pref)?.id).toBe('fr');
  });

  it('round-trips global audio preference through localStorage', () => {
    const pref = preferenceFromTrack(englishTrack, 1);
    saveGlobalAudioPreference(pref);
    expect(readGlobalAudioPreference()).toEqual({
      language: 'en',
      label: 'English',
      index: 1,
    });
  });

  it('combines embedded tracks with external sidecar audio files', () => {
    const externalHandle = new FakeFileHandle('01_Intro.es.m4a', new File([''], '01_Intro.es.m4a'));
    const combined = buildLessonAudioTracks([hindiTrack], [
      { language: 'es', fileName: '01_Intro.es.m4a', fileHandle: externalHandle },
    ]);
    expect(combined).toHaveLength(2);
    expect(combined[0].label).toBe('Hindi');
    expect(combined[1].label).toBe('Spanish');
    expect(combined[1].source).toBe('external');
  });
});

describe('Mediabunny embedded audio inspection & lossless extraction', () => {
  it('inspects all embedded audio tracks, languages, labels, and default disposition from a real MP4', async () => {
    const file = await createSyntheticDualAudioMp4({
      track1Lang: 'hin',
      track1Name: 'Hindi',
      track1Default: true,
      track2Lang: 'eng',
      track2Name: 'English',
      track2Default: false,
    });

    const tracks = await inspectEmbeddedAudioTracks(file);
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({
      source: 'embedded',
      embeddedIndex: 0,
      language: 'hi',
      label: 'Hindi',
      isNativeDefault: true,
      codec: 'aac',
      channels: 2,
      sampleRate: 44100,
    });
    expect(tracks[1]).toMatchObject({
      source: 'embedded',
      embeddedIndex: 1,
      language: 'en',
      label: 'English',
      isNativeDefault: false,
      codec: 'aac',
      channels: 2,
      sampleRate: 44100,
    });
  });

  it('respects non-first default disposition when Track 2 is marked default', async () => {
    const file = await createSyntheticDualAudioMp4({
      track1Lang: 'eng',
      track1Name: 'English',
      track1Default: false,
      track2Lang: 'hin',
      track2Name: 'Hindi',
      track2Default: true,
    });

    const tracks = await inspectEmbeddedAudioTracks(file);
    expect(tracks[0].isNativeDefault).toBe(false);
    expect(tracks[1].isNativeDefault).toBe(true);
  });

  it('losslessly extracts a single embedded audio track into a playable audio/mp4 blob and normalizes positive start offsets', async () => {
    const file = await createSyntheticDualAudioMp4({
      track2StartOffset: 1.5,
    });
    const tracks = await inspectEmbeddedAudioTracks(file);
    const secondTrack = tracks[1];

    // Capture the Blob handed to URL.createObjectURL so we can inspect it with Mediabunny
    let createdBlob: Blob | null = null;
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = (obj: Blob | MediaSource) => {
      if (obj instanceof Blob) createdBlob = obj;
      return 'blob:extracted-audio';
    };

    try {
      const result = await extractEmbeddedAudioTrack(file, secondTrack.containerTrackId!);
      expect(result.url).toBe('blob:extracted-audio');
      expect(result.mimeType).toBe('audio/mp4');
      expect(result.timeOffset).toBeCloseTo(1.5, 2);
      expect(createdBlob).not.toBeNull();

      // Re-open the extracted audio blob to confirm it contains 1 valid AAC track starting at t=0
      const outInput = new Input({
        source: new BlobSource(createdBlob!),
        formats: [MP4],
      });
      try {
        const outAudio = await outInput.getAudioTracks();
        expect(outAudio).toHaveLength(1);
        expect(await outAudio[0].getCodec()).toBe('aac');
        expect(await outAudio[0].getFirstTimestamp()).toBeCloseTo(0, 2);
      } finally {
        outInput.dispose();
      }
    } finally {
      URL.createObjectURL = origCreate;
    }
  });

  it('inspects and extracts Opus audio from a real dual-audio MKV container', async () => {
    const target = new BufferTarget();
    const output = new Output({ format: new MkvOutputFormat(), target });
    const src1 = new EncodedAudioPacketSource('aac');
    const src2 = new EncodedAudioPacketSource('opus');
    output.addAudioTrack(src1, {
      languageCode: 'hin',
      name: 'Hindi',
      disposition: { default: true },
    });
    output.addAudioTrack(src2, {
      languageCode: 'eng',
      name: 'English (Opus)',
      disposition: { default: false },
    });
    await output.start();

    const aacConfig: AudioDecoderConfig = {
      codec: 'mp4a.40.2',
      numberOfChannels: 2,
      sampleRate: 44100,
      description: new Uint8Array([0x12, 0x10]),
    };
    const opusConfig: AudioDecoderConfig = {
      codec: 'opus',
      numberOfChannels: 2,
      sampleRate: 48000,
    };
    const dummyAac = new Uint8Array([0x21, 0x10, 0x04, 0x60]);
    const dummyOpus = new Uint8Array([0xfc, 0xff, 0xfe]);

    for (let i = 0; i < 5; i++) {
      await src1.add(
        new EncodedPacket(dummyAac, 'key', i * 0.023, 0.023),
        i === 0 ? { decoderConfig: aacConfig } : undefined,
      );
      await src2.add(
        new EncodedPacket(dummyOpus, 'key', i * 0.02, 0.02),
        i === 0 ? { decoderConfig: opusConfig } : undefined,
      );
    }
    src1.close();
    src2.close();
    await output.finalize();

    const mkvFile = new File([target.buffer!], 'lesson.mkv');
    const tracks = await inspectEmbeddedAudioTracks(mkvFile);
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({ language: 'hi', label: 'Hindi', isNativeDefault: true, codec: 'aac' });
    expect(tracks[1]).toMatchObject({ language: 'en', label: 'English (Opus)', isNativeDefault: false, codec: 'opus' });

    let createdBlob: Blob | null = null;
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = (obj: Blob | MediaSource) => {
      if (obj instanceof Blob) createdBlob = obj;
      return 'blob:extracted-opus';
    };

    try {
      const result = await extractEmbeddedAudioTrack(mkvFile, tracks[1].containerTrackId!);
      expect(result.url).toBe('blob:extracted-opus');
      expect(['audio/webm', 'audio/mp4', 'audio/ogg']).toContain(result.mimeType);
      expect(createdBlob).not.toBeNull();

      const outInput = new Input({
        source: new BlobSource(createdBlob!),
        formats: [WEBM, MATROSKA, MP4],
      });
      try {
        const outAudio = await outInput.getAudioTracks();
        expect(outAudio).toHaveLength(1);
        expect(await outAudio[0].getCodec()).toBe('opus');
      } finally {
        outInput.dispose();
      }
    } finally {
      URL.createObjectURL = origCreate;
    }
  });

  it('returns an empty list gracefully for unparseable/non-container blobs', async () => {
    const garbage = new Blob(['not a real video file']);
    await expect(inspectEmbeddedAudioTracks(garbage)).resolves.toEqual([]);
  });
});

describe('useAudioTrackController persistence across refresh and next video', () => {
  const lesson1Tracks: LessonAudioTrack[] = [
    {
      id: 'embedded-2',
      source: 'embedded',
      embeddedIndex: 0,
      containerTrackId: 2,
      language: 'hi',
      rawName: 'Hindi',
      label: 'Hindi',
      isNativeDefault: true,
      codec: 'aac',
    },
    {
      id: 'embedded-3',
      source: 'embedded',
      embeddedIndex: 1,
      containerTrackId: 3,
      language: 'en',
      rawName: 'English',
      label: 'English',
      isNativeDefault: false,
      codec: 'aac',
    },
  ];

  const lesson2Tracks: LessonAudioTrack[] = [
    {
      id: 'embedded-10',
      source: 'embedded',
      embeddedIndex: 0,
      containerTrackId: 10,
      language: 'hi',
      rawName: 'Hindi',
      label: 'Hindi',
      isNativeDefault: true,
      codec: 'aac',
    },
    {
      id: 'embedded-11',
      source: 'embedded',
      embeddedIndex: 1,
      containerTrackId: 11,
      language: 'en',
      rawName: 'English',
      label: 'English',
      isNativeDefault: false,
      codec: 'aac',
    },
  ];

  it('persists selected audio language to course settings + global storage and restores it on next video and after refresh', () => {
    const playerRef = { current: null as MediaPlayerInstance | null };

    const { result, rerender, unmount } = renderHook(
      ({
        videoUrl,
        audioTracks,
        savedPreference,
      }: {
        videoUrl: string;
        audioTracks: LessonAudioTrack[];
        savedPreference?: { language?: string; label?: string; index?: number };
      }) =>
        useAudioTrackController({
          playerRef,
          videoUrl,
          videoFile: null,
          audioTracks,
          courseName: 'Dual Audio Course',
          savedPreference,
          volume: 1,
          muted: false,
          playbackRate: 1,
          isVideoReady: false,
        }),
      {
        initialProps: {
          videoUrl: 'blob:lesson-1',
          audioTracks: lesson1Tracks,
          savedPreference: undefined as
            | { language?: string; label?: string; index?: number }
            | undefined,
        },
      },
    );

    // Defaults to native default track (Hindi)
    expect(result.current.activeTrack?.language).toBe('hi');

    // User switches to English
    act(() => {
      result.current.selectAudioTrack('embedded-3');
    });

    expect(result.current.activeTrack?.language).toBe('en');
    const savedCourseSettings = readCourseSettings('Dual Audio Course');
    expect(savedCourseSettings.audioPreference).toEqual({
      language: 'en',
      label: 'English',
      index: 1,
    });
    expect(readGlobalAudioPreference()).toEqual({
      language: 'en',
      label: 'English',
      index: 1,
    });

    // Advance to Next Video (different videoUrl & different track IDs)
    rerender({
      videoUrl: 'blob:lesson-2',
      audioTracks: lesson2Tracks,
      savedPreference: savedCourseSettings.audioPreference,
    });
    expect(result.current.activeTrack?.id).toBe('embedded-11');
    expect(result.current.activeTrack?.language).toBe('en');

    // Simulate full browser refresh (unmount + remount reading persisted courseSettings)
    unmount();
    const afterRefresh = renderHook(() =>
      useAudioTrackController({
        playerRef,
        videoUrl: 'blob:lesson-2-reloaded',
        videoFile: null,
        audioTracks: lesson2Tracks,
        courseName: 'Dual Audio Course',
        savedPreference: readCourseSettings('Dual Audio Course').audioPreference,
        volume: 1,
        muted: false,
        playbackRate: 1,
        isVideoReady: false,
      }),
    );

    expect(afterRefresh.result.current.activeTrack?.id).toBe('embedded-11');
    expect(afterRefresh.result.current.activeTrack?.language).toBe('en');
  });

  it('never throws if createMediaElementSource fails with InvalidStateError', () => {
    const video = document.createElement('video');
    const throwingAudioGain = {
      currentGain: null,
      setGain: () => {
        throw new DOMException(
          "Failed to execute 'createMediaElementSource' on 'AudioContext': HTMLMediaElement already connected previously to a different MediaElementSourceNode.",
          'InvalidStateError',
        );
      },
      removeGain: () => {},
    };
    const fakePlayer = {
      provider: { media: video, audioGain: throwingAudioGain },
      el: null,
    } as unknown as MediaPlayerInstance;
    const playerRef = { current: fakePlayer };

    const origAudioContext = window.AudioContext;
    class ThrowingAudioContext {
      createMediaElementSource() {
        throw new DOMException(
          'HTMLMediaElement already connected previously to a different MediaElementSourceNode.',
          'InvalidStateError',
        );
      }
      close() {
        return Promise.resolve();
      }
    }
    window.AudioContext = ThrowingAudioContext as unknown as typeof AudioContext;

    try {
      expect(() => {
        renderHook(() =>
          useAudioTrackController({
            playerRef,
            videoUrl: 'blob:lesson-1',
            videoFile: null,
            audioTracks: lesson1Tracks,
            courseName: 'Dual Audio Course',
            savedPreference: { language: 'en', label: 'English', index: 1 },
            volume: 1,
            muted: false,
            playbackRate: 1,
            isVideoReady: false,
          }),
        );
      }).not.toThrow();
    } finally {
      window.AudioContext = origAudioContext;
    }
  });
});
