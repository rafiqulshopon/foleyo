'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  dedupeSubtitles,
  getSubtitleLabel,
  loadSubtitleWithCues,
  type SubtitleCue,
} from '@/app/lib/subtitles';
import { parseChapterText, type Chapter } from '@/app/lib/chapters';
import {
  buildLessonAudioTracks,
  inspectEmbeddedAudioTracks,
  type LessonAudioTrack,
} from '@/app/lib/audio-tracks';
import type { ChapterSource, Lesson } from '@/app/types';

export interface SubtitleTrack {
  src: string;
  language: string;
  label: string;
  cues: SubtitleCue[];
}

/**
 * Chapters for the active lesson: a WebVTT chapters file handed to the player
 * as-is, or start times parsed from a text/description file (cues are built
 * once the video duration is known).
 */
export type LessonChapters =
  | { kind: 'vtt'; src: string }
  | { kind: 'list'; chapters: Chapter[] };

async function loadChapters(source: ChapterSource): Promise<LessonChapters | null> {
  const file = await source.fileHandle.getFile();
  if (source.format === 'vtt') {
    return { kind: 'vtt', src: URL.createObjectURL(file) };
  }
  const chapters = parseChapterText(await file.text());
  return chapters.length > 0 ? { kind: 'list', chapters } : null;
}

/**
 * Owns the video object URL and subtitle blob URLs for the active lesson.
 * Every load revokes the previous URLs before creating new ones
 * (revoke-before-create), and everything is revoked on unmount.
 */
export function useVideoLoader() {
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [audioTracks, setAudioTracks] = useState<LessonAudioTrack[]>([]);
  const [subtitleTracks, setSubtitleTracks] = useState<SubtitleTrack[]>([]);
  const [chapters, setChapters] = useState<LessonChapters | null>(null);
  const currentUrlRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);

  const revokeUrl = useCallback(() => {
    if (currentUrlRef.current) {
      URL.revokeObjectURL(currentUrlRef.current);
      currentUrlRef.current = null;
    }
    setVideoFile(null);
    setAudioTracks([]);
    setSubtitleTracks((prev) => {
      prev.forEach((track) => URL.revokeObjectURL(track.src));
      return [];
    });
    setChapters((prev) => {
      if (prev?.kind === 'vtt') URL.revokeObjectURL(prev.src);
      return null;
    });
  }, []);

  // Revoke any remaining URLs when the provider unmounts
  useEffect(() => () => revokeUrl(), [revokeUrl]);

  /**
   * Revoke the previous URLs, load the lesson's video file, audio track metadata,
   * subtitles, and chapters, and return the new video object URL.
   */
  const loadVideo = useCallback(
    async (lesson: Lesson): Promise<string> => {
      const seq = ++loadSeqRef.current;
      revokeUrl();
      const file = await lesson.fileHandle.getFile();
      if (loadSeqRef.current !== seq) return '';

      const url = URL.createObjectURL(file);
      currentUrlRef.current = url;

      // Inspect embedded audio tracks (header-only via BlobSource, ~5ms),
      // subtitles, and chapters in parallel so audio track choices are known
      // on the very first render of the new video.
      const [embeddedAudio, loadedSubtitles, loadedChapters] = await Promise.all([
        inspectEmbeddedAudioTracks(file).catch((e) => {
          console.error('Failed to inspect audio tracks', e);
          return [] as LessonAudioTrack[];
        }),
        lesson.subtitles && lesson.subtitles.length > 0
          ? (async () => {
              try {
                // Deduplicate to handle courses cached before subtitle dedup existed
                const uniqueSubtitles = dedupeSubtitles(lesson.subtitles!);
                return await Promise.all(
                  uniqueSubtitles.map(async (sub) => {
                    const { src, cues } = await loadSubtitleWithCues(
                      sub.fileHandle,
                      sub.format
                    );
                    return {
                      src,
                      language: sub.language,
                      label: getSubtitleLabel(sub.language),
                      cues,
                    };
                  })
                );
              } catch (e) {
                console.error('Failed to load subtitles', e);
                return [] as SubtitleTrack[];
              }
            })()
          : Promise.resolve([] as SubtitleTrack[]),
        lesson.chapters
          ? loadChapters(lesson.chapters).catch((e) => {
              console.error('Failed to load chapters', e);
              return null;
            })
          : Promise.resolve(null),
      ]);

      if (loadSeqRef.current !== seq) {
        URL.revokeObjectURL(url);
        loadedSubtitles.forEach((t) => URL.revokeObjectURL(t.src));
        if (loadedChapters?.kind === 'vtt') URL.revokeObjectURL(loadedChapters.src);
        return '';
      }

      setVideoFile(file);
      setAudioTracks(buildLessonAudioTracks(embeddedAudio, lesson.audioFiles));
      setSubtitleTracks(loadedSubtitles);
      setChapters(loadedChapters);

      return url;
    },
    [revokeUrl]
  );

  /** Drop all URLs and clear the video URL (course close). */
  const resetVideo = useCallback(() => {
    loadSeqRef.current++;
    revokeUrl();
    setVideoUrl(null);
  }, [revokeUrl]);

  return {
    videoUrl,
    videoFile,
    audioTracks,
    subtitleTracks,
    chapters,
    loadVideo,
    showVideo: setVideoUrl,
    resetVideo,
  };
}
