'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type {
  MediaPlayerInstance,
  MediaProviderAdapter,
} from '@vidstack/react';
import {
  extractEmbeddedAudioTrack,
  pickPreferredAudioTrack,
  preferenceFromTrack,
  readGlobalAudioPreference,
  saveGlobalAudioPreference,
  type LessonAudioTrack,
} from '@/app/lib/audio-tracks';
import {
  updateCourseSettings,
  type AudioTrackPreference,
} from '@/app/lib/course-settings';

interface NativeAudioTrackLike {
  id: string;
  enabled: boolean;
  label: string;
  language: string;
}

interface NativeAudioTrackListLike extends ArrayLike<NativeAudioTrackLike> {
  addEventListener?: (type: string, listener: EventListener) => void;
  removeEventListener?: (type: string, listener: EventListener) => void;
}

interface HTMLMediaElementWithAudioTracks extends HTMLVideoElement {
  audioTracks?: NativeAudioTrackListLike;
}

interface AudioElementWithPitch extends HTMLAudioElement {
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
}

interface VideoSilencer {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  gain: GainNode;
}

interface VidstackProviderWithAudioGain {
  media?: HTMLMediaElement;
  audioGain?: {
    setGain: (gain: number) => void;
    removeGain: () => void;
    currentGain: number | null;
  };
}

/**
 * Web Audio gain nodes bound once per `<video>` DOM element, stored on
 * `globalThis` via a shared Symbol so they survive HMR / Fast Refresh without
 * ever calling `createMediaElementSource(video)` twice on the same element.
 * Routing `<video>` through a 0-gain node silences its built-in audio track
 * without touching `video.muted` or `video.volume`, so Vidstack's volume slider,
 * mute toggle, and keyboard shortcuts continue working identically.
 */
const SILENCER_MAP_KEY = Symbol.for('foleyo.videoSilencers');

function getVideoSilencers(): WeakMap<HTMLMediaElement, VideoSilencer> {
  const g = globalThis as Record<symbol, WeakMap<HTMLMediaElement, VideoSilencer> | undefined>;
  let map = g[SILENCER_MAP_KEY];
  if (!map) {
    map = new WeakMap<HTMLMediaElement, VideoSilencer>();
    g[SILENCER_MAP_KEY] = map;
  }
  return map;
}

function extractVideoElement(
  player: MediaPlayerInstance | null,
  provider?: MediaProviderAdapter | null,
): HTMLMediaElementWithAudioTracks | null {
  const activeProvider = (provider ?? player?.provider) as
    | VidstackProviderWithAudioGain
    | null
    | undefined;
  if (activeProvider?.media instanceof HTMLVideoElement) {
    return activeProvider.media as HTMLMediaElementWithAudioTracks;
  }
  const el = player?.el?.querySelector('video');
  return el instanceof HTMLVideoElement
    ? (el as HTMLMediaElementWithAudioTracks)
    : null;
}

function getAudioGain(player: MediaPlayerInstance | null) {
  const provider = player?.provider as VidstackProviderWithAudioGain | null;
  return provider?.audioGain ?? null;
}

function setPreservesPitch(audio: AudioElementWithPitch) {
  try {
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
    audio.webkitPreservesPitch = true;
  } catch {
    // non-standard property ignored
  }
}

function browserHasNativeAudioTracksProp(): boolean {
  return (
    typeof HTMLMediaElement !== 'undefined' &&
    'audioTracks' in HTMLMediaElement.prototype
  );
}

function clampAudioTime(audio: HTMLAudioElement, targetTime: number): number {
  const dur = audio.duration;
  if (Number.isFinite(dur) && dur > 0) {
    return Math.min(Math.max(0, targetTime), Math.max(0, dur - 0.05));
  }
  return Math.max(0, targetTime);
}

function waitForMediaReady(
  media: HTMLMediaElement,
  signal: AbortSignal,
  errorMessage: string,
): Promise<void> {
  if (media.readyState >= 2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      media.removeEventListener('canplay', onReady);
      media.removeEventListener('loadeddata', onReady);
      media.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(errorMessage));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    media.addEventListener('canplay', onReady, { once: true });
    media.addEventListener('loadeddata', onReady, { once: true });
    media.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function yieldOneTick(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const id = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, 0);
    const onAbort = () => {
      clearTimeout(id);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface UseAudioTrackControllerParams {
  playerRef: RefObject<MediaPlayerInstance | null>;
  videoUrl: string | null;
  videoFile: File | null;
  audioTracks: LessonAudioTrack[];
  courseName: string | undefined;
  savedPreference: AudioTrackPreference | undefined;
  volume: number;
  muted: boolean;
  playbackRate: number;
  isVideoReady: boolean;
}

export interface AudioTrackController {
  audioTracks: LessonAudioTrack[];
  activeTrack: LessonAudioTrack | null;
  activeTrackId: string | null;
  isSwitchingAudio: boolean;
  /** True while an alternate track is being prepared on lesson load so autoPlay waits cleanly. */
  isPreparingAlternateAudio: boolean;
  audioSwitchError: string | null;
  dismissAudioError: () => void;
  selectAudioTrack: (trackId: string) => void;
  /** Pass to `<MediaPlayer onProviderChange={...}>` so `<video>` is bound before first play. */
  handleProviderChange: (provider: MediaProviderAdapter | null) => void;
  /** True once a Web Audio silencer is bound to the video element (hides Vidstack's conflicting AudioGain slider). */
  hasExternalSilencer: boolean;
}

/**
 * Orchestrates multi-audio track switching and persistence across lessons & refreshes.
 *
 * Strategy:
 * - Single-audio lessons: complete no-op (zero overhead).
 * - Multi-audio on Safari (native `video.audioTracks` with matching embedded track count):
 *   switches natively via `track.enabled`.
 * - Multi-audio on Chrome / Edge / Firefox (where `video.audioTracks` is unavailable)
 *   and external sidecar audio files: losslessly extracts the selected audio track via
 *   Mediabunny into a cached Blob URL played on a hidden `<audio>` element tightly synced
 *   to `<video>`, while silencing `<video>` through a 0-gain Web Audio node so Vidstack's
 *   volume, mute, speed (with pitch preservation), seek, and A–B loop work seamlessly.
 */
export function useAudioTrackController({
  playerRef,
  videoUrl,
  videoFile,
  audioTracks,
  courseName,
  savedPreference,
  volume,
  muted,
  playbackRate,
  isVideoReady,
}: UseAudioTrackControllerParams): AudioTrackController {
  const [providerVersion, setProviderVersion] = useState(0);
  const [manualSelection, setManualSelection] = useState<{
    url: string;
    trackId: string;
  } | null>(null);
  const [switchingState, setSwitchingState] = useState<{
    key: string;
    active: boolean;
  }>({ key: '', active: false });
  const [readySyncedKey, setReadySyncedKey] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{
    url: string | null;
    message: string | null;
  }>({ url: null, message: null });

  const [silencerBound, setSilencerBound] = useState(false);

  const hasExternalSilencer =
    silencerBound ||
    (audioTracks.length > 1 &&
      (!browserHasNativeAudioTracksProp() ||
        audioTracks.some((t) => t.source === 'external')));

  const videoElRef = useRef<HTMLMediaElementWithAudioTracks | null>(null);
  const audioElRef = useRef<AudioElementWithPitch | null>(null);
  const cacheRef = useRef<{
    url: string | null;
    entries: Map<string, { url: string; timeOffset: number }>;
  }>({ url: null, entries: new Map() });
  const syncedActiveRef = useRef(false);
  const syncedOffsetRef = useRef(0);
  const isSwitchingRef = useRef(false);
  const resumeAfterSwitchRef = useRef(false);
  const isVideoReadyRef = useRef(isVideoReady);
  const readyUrlWaitersRef = useRef<Array<() => void>>([]);
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  const playbackRateRef = useRef(playbackRate);
  const needsSyncedAudioRef = useRef(false);
  const usedVidstackGainFallbackRef = useRef(false);
  const usedVideoMuteFallbackRef = useRef(false);

  useEffect(() => {
    isVideoReadyRef.current = isVideoReady;
    if (isVideoReady && readyUrlWaitersRef.current.length > 0) {
      const waiters = readyUrlWaitersRef.current;
      readyUrlWaitersRef.current = [];
      waiters.forEach((resolve) => resolve());
    }
    volumeRef.current = volume;
    mutedRef.current = muted;
    playbackRateRef.current = playbackRate;
  }, [isVideoReady, volume, muted, playbackRate]);

  const waitForCurrentVideoReady = useCallback(
    (
      video: HTMLMediaElementWithAudioTracks,
      expectedUrl: string,
      signal: AbortSignal,
    ): Promise<void> => {
      if (isVideoReadyRef.current) return Promise.resolve();
      // Also resolve immediately if `<video>` already loaded this exact blob URL
      // (e.g. after Fast Refresh / HMR where `canplay` fired prior to remount).
      const sourceElSrc = video.querySelector('source')?.getAttribute('src');
      const matchesCurrentSrc =
        video.currentSrc === expectedUrl ||
        video.src === expectedUrl ||
        sourceElSrc === expectedUrl;
      if (matchesCurrentSrc && video.readyState >= 2) {
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onReady = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          readyUrlWaitersRef.current = readyUrlWaitersRef.current.filter(
            (fn) => fn !== onReady,
          );
          reject(new DOMException('Aborted', 'AbortError'));
        };
        readyUrlWaitersRef.current.push(onReady);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
    [],
  );

  // Resolve the active track synchronously so refresh & next-video loads pick
  // the saved language on frame 1 without flashing Track 0.
  const preferredTrack = useMemo(() => {
    if (!videoUrl || audioTracks.length === 0) return null;
    const pref = savedPreference ?? readGlobalAudioPreference();
    return pickPreferredAudioTrack(audioTracks, pref);
  }, [videoUrl, audioTracks, savedPreference]);

  const activeTrack = useMemo(() => {
    if (!videoUrl || audioTracks.length === 0) return null;
    if (manualSelection?.url === videoUrl) {
      const found = audioTracks.find((t) => t.id === manualSelection.trackId);
      if (found) return found;
    }
    return preferredTrack ?? audioTracks[0];
  }, [videoUrl, audioTracks, manualSelection, preferredTrack]);

  const activeTrackId = activeTrack?.id ?? null;
  const activeKey = videoUrl && activeTrackId ? `${videoUrl}::${activeTrackId}` : '';

  const needsSyncedAudio = useMemo(() => {
    if (!activeTrack || audioTracks.length <= 1) return false;
    if (activeTrack.source === 'external') return true;
    if (activeTrack.isNativeDefault) return false;
    return !browserHasNativeAudioTracksProp();
  }, [activeTrack, audioTracks.length]);

  useLayoutEffect(() => {
    needsSyncedAudioRef.current = needsSyncedAudio;
  }, [needsSyncedAudio]);

  // Only Safari (where `audioTracks` exists on HTMLMediaElement.prototype)
  // needs to wait for `isVideoReady` before checking native track count.
  const waitingForNativeTracks =
    Boolean(activeTrack) &&
    audioTracks.length > 1 &&
    activeTrack!.source === 'embedded' &&
    !activeTrack!.isNativeDefault &&
    browserHasNativeAudioTracksProp() &&
    !isVideoReady;

  const isSwitchingAudio =
    switchingState.active && switchingState.key === activeKey;
  const isPreparingAlternateAudio =
    needsSyncedAudio && readySyncedKey !== activeKey;
  const audioSwitchError =
    errorState.url === videoUrl ? errorState.message : null;

  const getOrCreateAudioEl = useCallback((): AudioElementWithPitch => {
    if (!audioElRef.current) {
      const el = new Audio() as AudioElementWithPitch;
      el.preload = 'auto';
      setPreservesPitch(el);
      audioElRef.current = el;
    }
    return audioElRef.current;
  }, []);

  const setVideoSilenced = useCallback(
    (video: HTMLMediaElementWithAudioTracks | null, silenced: boolean) => {
      if (!video) return;

      const silencers = getVideoSilencers();
      const existing = silencers.get(video);
      if (!silenced) {
        if (existing) {
          existing.gain.gain.value = 1;
          if (existing.ctx.state === 'suspended') {
            existing.ctx.resume().catch(() => {});
          }
        }
        if (usedVidstackGainFallbackRef.current) {
          usedVidstackGainFallbackRef.current = false;
          try {
            getAudioGain(playerRef.current)?.setGain(1);
          } catch {
            // ignore audioGain teardown errors
          }
        }
        if (usedVideoMuteFallbackRef.current) {
          usedVideoMuteFallbackRef.current = false;
          try {
            video.muted = mutedRef.current;
          } catch {
            // ignore
          }
        }
        return;
      }

      if (existing) {
        existing.gain.gain.value = 0;
        return;
      }

      // If Vidstack's AudioGain already bound createMediaElementSource on this
      // element, reuse its GainNode instead of calling createMediaElementSource twice.
      const audioGain = getAudioGain(playerRef.current);
      if (audioGain && audioGain.currentGain !== null) {
        try {
          usedVidstackGainFallbackRef.current = true;
          audioGain.setGain(0);
          return;
        } catch {
          // continue to safe fallback below
        }
      }

      let ctx: AudioContext | null = null;
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (!AudioCtx) throw new Error('AudioContext unavailable');
        ctx = new AudioCtx();
        const source = ctx.createMediaElementSource(video);
        const gain = ctx.createGain();
        gain.gain.value = 0;
        source.connect(gain);
        gain.connect(ctx.destination);
        silencers.set(video, { ctx, source, gain });
      } catch {
        ctx?.close().catch(() => {});
        // Last resort if another controller/extension already bound this `<video>`
        // to a MediaElementAudioSourceNode: never throw into React ErrorBoundary.
        if (audioGain && audioGain.currentGain !== null) {
          try {
            usedVidstackGainFallbackRef.current = true;
            audioGain.setGain(0);
            return;
          } catch {
            // ignore
          }
        }
        try {
          usedVideoMuteFallbackRef.current = true;
          video.muted = true;
        } catch {
          // ignore
        }
      }
    },
    [playerRef],
  );

  const getVideoEl = useCallback((): HTMLMediaElementWithAudioTracks | null => {
    const el = videoElRef.current ?? extractVideoElement(playerRef.current);
    if (el && el !== videoElRef.current) {
      videoElRef.current = el;
    }
    return el;
  }, [playerRef]);

  // Called by `<MediaPlayer onProviderChange>` as soon as `<video>` is created,
  // before playback can start.
  const handleProviderChange = useCallback(
    (provider: MediaProviderAdapter | null) => {
      const el = extractVideoElement(playerRef.current, provider);
      if (el !== videoElRef.current) {
        videoElRef.current = el;
        setProviderVersion((v) => v + 1);
      }
      if (el && needsSyncedAudioRef.current) {
        setVideoSilenced(el, true);
      }
    },
    [playerRef, setVideoSilenced],
  );

  // Pre-silence `<video>` before paint whenever an alternate synced track is active.
  useLayoutEffect(() => {
    if (!videoUrl) {
      videoElRef.current = null;
      return;
    }
    const found = videoElRef.current ?? extractVideoElement(playerRef.current);
    if (found) {
      videoElRef.current = found;
      if (needsSyncedAudio) {
        setVideoSilenced(found, true);
      }
    }
  }, [videoUrl, providerVersion, needsSyncedAudio, isVideoReady, playerRef, setVideoSilenced]);

  // Revoke extracted audio Blob URLs whenever the video changes or unmounts.
  useEffect(() => {
    if (cacheRef.current.url !== videoUrl) {
      cacheRef.current.entries.forEach((entry) => URL.revokeObjectURL(entry.url));
      cacheRef.current = { url: videoUrl, entries: new Map() };
      if (audioElRef.current) {
        audioElRef.current.pause();
        audioElRef.current.removeAttribute('src');
        audioElRef.current.load();
      }
      syncedActiveRef.current = false;
      syncedOffsetRef.current = 0;
    }
  }, [videoUrl]);

  useEffect(() => {
    return () => {
      cacheRef.current.entries.forEach((entry) => URL.revokeObjectURL(entry.url));
      cacheRef.current.entries.clear();
      if (audioElRef.current) {
        audioElRef.current.pause();
        audioElRef.current.removeAttribute('src');
        audioElRef.current.load();
      }
    };
  }, []);

  // Mirror volume, mute, and playbackRate onto the hidden `<audio>` element.
  useEffect(() => {
    const audio = audioElRef.current;
    if (!audio) return;
    audio.volume = Math.min(1, Math.max(0, volume));
    audio.muted = muted;
    if (Math.abs(audio.playbackRate - playbackRate) > 1e-3) {
      audio.playbackRate = playbackRate;
    }
    setPreservesPitch(audio);
  }, [volume, muted, playbackRate]);

  // Main track activation effect: runs ONCE per `(videoUrl, activeTrack)` (and
  // once `<video>` exists). Never aborts on `canplay` in Chrome/Edge/Firefox!
  useEffect(() => {
    if (!videoUrl || !activeTrack || audioTracks.length <= 1) {
      syncedActiveRef.current = false;
      isSwitchingRef.current = false;
      if (audioElRef.current) audioElRef.current.pause();
      setVideoSilenced(getVideoEl(), false);
      return;
    }

    const video = getVideoEl();
    const embeddedTracks = audioTracks.filter((t) => t.source === 'embedded');

    const tryNativeSwitch = (
      targetVideo: HTMLMediaElementWithAudioTracks | null,
    ): boolean => {
      if (activeTrack.source !== 'embedded' || activeTrack.embeddedIndex === undefined) {
        return false;
      }
      const nativeList = targetVideo?.audioTracks;
      if (!nativeList || nativeList.length < 2) return false;
      if (nativeList.length !== embeddedTracks.length) return false;

      for (let i = 0; i < nativeList.length; i++) {
        nativeList[i].enabled = i === activeTrack.embeddedIndex;
      }
      syncedActiveRef.current = false;
      isSwitchingRef.current = false;
      if (audioElRef.current) audioElRef.current.pause();
      setVideoSilenced(targetVideo, false);
      return true;
    };

    // Path 1: Native `video.audioTracks` (Safari or experimental Chromium flag)
    if (tryNativeSwitch(video)) {
      return;
    }

    // Path 2: Selected track IS the video's native default embedded track
    if (activeTrack.source === 'embedded' && activeTrack.isNativeDefault) {
      syncedActiveRef.current = false;
      isSwitchingRef.current = false;
      if (audioElRef.current) audioElRef.current.pause();
      setVideoSilenced(video, false);

      const onMeta = () => {
        tryNativeSwitch(getVideoEl());
      };
      video?.addEventListener('loadedmetadata', onMeta, { once: true });
      return () => {
        video?.removeEventListener('loadedmetadata', onMeta);
      };
    }

    // Path 3: Safari waits until metadata loads so `video.audioTracks` can populate
    if (waitingForNativeTracks) {
      return;
    }

    // Wait for `<video>` to mount before binding the synced audio track
    if (!video) {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    let cancelled = false;

    // Path 4: Synced `<audio>` engine (Chrome / Edge / Firefox, or external sidecar file)
    const activateSyncedTrack = async () => {
      const wasPlaying = !video.paused;
      const isInitialLoad = !isVideoReadyRef.current;
      const shouldResume = wasPlaying || isInitialLoad;

      setVideoSilenced(video, true);
      isSwitchingRef.current = true;
      resumeAfterSwitchRef.current = shouldResume;

      if (!video.paused) {
        video.pause();
      }
      if (audioElRef.current && !audioElRef.current.paused) {
        audioElRef.current.pause();
      }

      setSwitchingState({ key: activeKey, active: true });
      setErrorState({ url: videoUrl, message: null });

      try {
        let cached = cacheRef.current.entries.get(activeTrack.id);

        if (!cached) {
          if (activeTrack.source === 'external' && activeTrack.fileHandle) {
            const extFile = await activeTrack.fileHandle.getFile();
            if (cancelled || signal.aborted) return;
            cached = { url: URL.createObjectURL(extFile), timeOffset: 0 };
          } else if (
            activeTrack.source === 'embedded' &&
            activeTrack.containerTrackId !== undefined &&
            videoFile
          ) {
            const extracted = await extractEmbeddedAudioTrack(
              videoFile,
              activeTrack.containerTrackId,
              signal,
            );
            if (cancelled || signal.aborted) {
              URL.revokeObjectURL(extracted.url);
              return;
            }
            cached = {
              url: extracted.url,
              timeOffset: extracted.timeOffset,
            };
          } else {
            throw new Error('Unable to read the selected audio track.');
          }
          cacheRef.current.entries.set(activeTrack.id, cached);
        }

        const audio = getOrCreateAudioEl();
        if (audio.src !== cached.url) {
          audio.src = cached.url;
          audio.load();
        }

        // Wait for BOTH the extracted audio AND `<MediaPlayer>`'s `canplay` for
        // the CURRENT videoUrl (never trusting stale `video.readyState` from a
        // previous lesson) so position restore / intro skip applies before audio starts.
        await Promise.all([
          waitForMediaReady(
            audio,
            signal,
            'Your browser could not decode this audio track.',
          ),
          waitForCurrentVideoReady(video, videoUrl, signal),
        ]);
        if (cancelled || signal.aborted) return;

        // If the video just became ready on initial load, yield one tick so
        // VideoPlayer's position-restore / intro-skip effect runs first.
        if (isInitialLoad) {
          await yieldOneTick(signal);
          if (cancelled || signal.aborted) return;
        }

        setVideoSilenced(video, true);
        if (getVideoSilencers().has(video)) {
          setSilencerBound(true);
        }

        syncedOffsetRef.current = cached.timeOffset;
        syncedActiveRef.current = true;
        isSwitchingRef.current = false;

        audio.volume = Math.min(1, Math.max(0, video.volume ?? volumeRef.current));
        audio.muted = usedVideoMuteFallbackRef.current
          ? mutedRef.current
          : (video.muted ?? mutedRef.current);
        audio.playbackRate = video.playbackRate || playbackRateRef.current;
        setPreservesPitch(audio);

        const targetTime = video.currentTime - cached.timeOffset;
        audio.currentTime = clampAudioTime(audio, targetTime);

        setSwitchingState({ key: activeKey, active: false });
        setReadySyncedKey(activeKey);

        if (resumeAfterSwitchRef.current) {
          resumeAfterSwitchRef.current = false;
          const videoPlay = video.play();
          if (targetTime >= 0 && targetTime < (audio.duration || Infinity)) {
            audio.play().catch(() => {
              if (!audio.muted && !video.paused) {
                video.pause();
              }
            });
          }
          videoPlay?.catch(() => {
            audio.pause();
          });
        }
      } catch (err) {
        if (
          cancelled ||
          signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return;
        }
        console.error('Failed to switch audio track:', err);
        isSwitchingRef.current = false;
        syncedActiveRef.current = false;
        setSwitchingState({ key: activeKey, active: false });
        setErrorState({
          url: videoUrl,
          message:
            err instanceof Error
              ? err.message
              : 'Failed to switch to this audio track.',
        });

        // Recover gracefully to the video's native audio so the user isn't left muted
        setVideoSilenced(video, false);
        const fallbackTrack =
          audioTracks.find((t) => t.isNativeDefault) ?? audioTracks[0];
        if (fallbackTrack && fallbackTrack.id !== activeTrack.id) {
          setManualSelection({ url: videoUrl, trackId: fallbackTrack.id });
        }
        if (resumeAfterSwitchRef.current) {
          resumeAfterSwitchRef.current = false;
          video.play().catch(() => {});
        }
      }
    };

    activateSyncedTrack();

    return () => {
      cancelled = true;
      controller.abort();
      isSwitchingRef.current = false;
    };
  }, [
    videoUrl,
    videoFile,
    providerVersion,
    activeTrack,
    activeKey,
    audioTracks,
    waitingForNativeTracks,
    getVideoEl,
    getOrCreateAudioEl,
    setVideoSilenced,
    waitForCurrentVideoReady,
  ]);

  // Continuous A/V synchronization between `<video>` and hidden `<audio>`.
  useEffect(() => {
    if (!videoUrl) return;
    const video = getVideoEl();
    if (!video) return;

    const syncAudioToVideo = (shouldPlay: boolean) => {
      if (!syncedActiveRef.current) return;
      const audio = audioElRef.current;
      if (!audio || !audio.src) return;

      const offset = syncedOffsetRef.current;
      const targetTime = video.currentTime - offset;

      audio.volume = Math.min(1, Math.max(0, video.volume));
      audio.muted = usedVideoMuteFallbackRef.current
        ? mutedRef.current
        : video.muted;
      if (Math.abs(audio.playbackRate - video.playbackRate) > 1e-3) {
        audio.playbackRate = video.playbackRate;
      }
      setPreservesPitch(audio);

      if (
        targetTime < 0 ||
        (Number.isFinite(audio.duration) && targetTime >= audio.duration)
      ) {
        if (!audio.paused) audio.pause();
        return;
      }

      if (Math.abs(audio.currentTime - targetTime) > 0.08) {
        audio.currentTime = clampAudioTime(audio, targetTime);
      }

      if (shouldPlay && audio.paused && audio.readyState >= 2) {
        audio.play().catch(() => {});
      }
    };

    const onPlay = () => {
      // Ensure Web Audio context resumes if returning to native track after suspension
      const silencer = getVideoSilencers().get(video);
      if (
        silencer &&
        silencer.gain.gain.value > 0 &&
        silencer.ctx.state === 'suspended'
      ) {
        silencer.ctx.resume().catch(() => {});
      }
      if (isSwitchingRef.current) {
        resumeAfterSwitchRef.current = true;
        video.pause();
        return;
      }
      syncAudioToVideo(true);
    };

    const onPlaying = () => {
      if (isSwitchingRef.current) return;
      syncAudioToVideo(true);
    };

    const onPause = () => {
      if (!syncedActiveRef.current) return;
      audioElRef.current?.pause();
    };

    const onWaiting = () => {
      if (!syncedActiveRef.current) return;
      audioElRef.current?.pause();
    };

    const onSeeking = () => {
      if (!syncedActiveRef.current) return;
      const audio = audioElRef.current;
      if (!audio || !audio.src) return;
      const targetTime = video.currentTime - syncedOffsetRef.current;
      if (targetTime < 0) {
        audio.pause();
        audio.currentTime = 0;
      } else {
        audio.currentTime = clampAudioTime(audio, targetTime);
      }
    };

    const onSeeked = () => {
      syncAudioToVideo(!video.paused);
    };

    const onRateChange = () => {
      if (!syncedActiveRef.current) return;
      const audio = audioElRef.current;
      if (!audio) return;
      audio.playbackRate = video.playbackRate;
      setPreservesPitch(audio);
    };

    const onVolumeChange = () => {
      if (!syncedActiveRef.current) return;
      const audio = audioElRef.current;
      if (!audio) return;
      audio.volume = Math.min(1, Math.max(0, video.volume));
      audio.muted = usedVideoMuteFallbackRef.current
        ? mutedRef.current
        : video.muted;
    };

    const onTimeUpdate = () => {
      if (!syncedActiveRef.current || isSwitchingRef.current) return;
      const audio = audioElRef.current;
      if (!audio || !audio.src) return;

      const targetTime = video.currentTime - syncedOffsetRef.current;
      if (video.paused) {
        if (!audio.paused) audio.pause();
        return;
      }

      if (
        targetTime < 0 ||
        (Number.isFinite(audio.duration) && targetTime >= audio.duration - 0.05)
      ) {
        if (!audio.paused) audio.pause();
        return;
      }

      if (audio.paused && audio.readyState >= 2) {
        audio.currentTime = clampAudioTime(audio, targetTime);
        audio.playbackRate = video.playbackRate;
        audio.play().catch(() => {});
        return;
      }

      const drift = audio.currentTime - targetTime;
      const absDrift = Math.abs(drift);

      if (absDrift > 0.25) {
        // Hard snap for large jumps or tab throttling
        audio.currentTime = clampAudioTime(audio, targetTime);
        audio.playbackRate = video.playbackRate;
      } else if (absDrift > 0.06) {
        // Gentle ±3% rate nudge to converge smoothly without audible clicks
        const factor = drift > 0 ? 0.97 : 1.03;
        audio.playbackRate = Math.min(
          4,
          Math.max(0.25, video.playbackRate * factor),
        );
        setPreservesPitch(audio);
      } else if (Math.abs(audio.playbackRate - video.playbackRate) > 1e-3) {
        audio.playbackRate = video.playbackRate;
        setPreservesPitch(audio);
      }
    };

    const onEnded = () => {
      if (!syncedActiveRef.current) return;
      audioElRef.current?.pause();
    };

    // Keep state & persistence synced if a Safari user changes tracks via Vidstack's native Audio menu
    const nativeList = video.audioTracks;
    const onNativeAudioChange = () => {
      if (!nativeList || audioTracks.length <= 1) return;
      const embedded = audioTracks.filter((t) => t.source === 'embedded');
      if (nativeList.length !== embedded.length) return;
      for (let i = 0; i < nativeList.length; i++) {
        if (nativeList[i].enabled) {
          const matched = embedded[i];
          if (matched && matched.id !== activeTrackId) {
            setManualSelection({ url: videoUrl, trackId: matched.id });
            const idx = audioTracks.findIndex((t) => t.id === matched.id);
            const pref = preferenceFromTrack(matched, idx >= 0 ? idx : i);
            if (courseName) {
              updateCourseSettings(courseName, { audioPreference: pref });
            }
            saveGlobalAudioPreference(pref);
          }
          break;
        }
      }
    };

    video.addEventListener('play', onPlay);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('pause', onPause);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('stalled', onWaiting);
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('ratechange', onRateChange);
    video.addEventListener('volumechange', onVolumeChange);
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('ended', onEnded);
    nativeList?.addEventListener?.('change', onNativeAudioChange);

    return () => {
      video.removeEventListener('play', onPlay);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('stalled', onWaiting);
      video.removeEventListener('seeking', onSeeking);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('ratechange', onRateChange);
      video.removeEventListener('volumechange', onVolumeChange);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('ended', onEnded);
      nativeList?.removeEventListener?.('change', onNativeAudioChange);
    };
  }, [videoUrl, providerVersion, isVideoReady, audioTracks, activeTrackId, courseName, getVideoEl]);

  const selectAudioTrack = useCallback(
    (trackId: string) => {
      if (!videoUrl) return;
      const trackIdx = audioTracks.findIndex((t) => t.id === trackId);
      if (trackIdx === -1) return;
      const track = audioTracks[trackIdx];

      setManualSelection({ url: videoUrl, trackId });
      setErrorState({ url: videoUrl, message: null });

      const pref = preferenceFromTrack(track, trackIdx);
      if (courseName) {
        updateCourseSettings(courseName, { audioPreference: pref });
      }
      saveGlobalAudioPreference(pref);
    },
    [videoUrl, audioTracks, courseName],
  );

  const dismissAudioError = useCallback(() => {
    setErrorState({ url: videoUrl, message: null });
  }, [videoUrl]);

  return {
    audioTracks,
    activeTrack,
    activeTrackId,
    isSwitchingAudio,
    isPreparingAlternateAudio,
    audioSwitchError,
    dismissAudioError,
    selectAudioTrack,
    handleProviderChange,
    hasExternalSilencer: hasExternalSilencer || needsSyncedAudio,
  };
}
