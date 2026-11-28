'use client';

import {
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  createContext,
  useContext,
  type ReactNode,
} from 'react';
import {
  Course,
  CourseResource,
  Lesson,
  CourseProgress,
  getLessonKind,
  hasCodecRisk,
  isInAppResource,
} from '@/app/types';
import { parseCourseDirectory } from '@/app/lib/parse-course';
import { buildVirtualDirectoryFromFiles } from '@/app/lib/webkit-directory';
import {
  applyCourseSyncPayload,
  buildCourseSyncPayload,
  readCourseSyncFile,
  writeCourseSyncFile,
} from '@/app/lib/folder-sync';
import { generateCourseThumbnail } from '@/app/lib/thumbnail-generator';
import {
  loadProgress,
  saveProgress,
  createEmptyProgress,
  updateLessonProgress,
  toggleLessonComplete,
  setModuleCompletion,
  resetCourseProgress,
} from '@/app/lib/progress-store';
import {
  computeWatchStreakStats,
  readWatchHistory,
} from '@/app/lib/watch-history';
import {
  readLessonOverrides,
  getVisibleLessons,
  setLessonHidden,
} from '@/app/lib/lesson-overrides';
import { downloadFileHandle } from '@/app/lib/open-resource';
import {
  saveRecentCourse,
  updateRecentCourseMetadata,
  getDirectoryHandle,
  getCourseCache,
  saveCourseCache,
  checkHandlePermission,
  type RecentCourse,
} from '@/app/lib/recent-courses-store';
import {
  useVideoLoader,
  type SubtitleTrack,
  type LessonChapters,
} from './use-video-loader';
import type { LessonAudioTrack } from '@/app/lib/audio-tracks';
import { useDurationScanner } from './use-duration-scanner';
import { useCourseHistory } from './use-course-history';
import { LessonDurationsProvider } from './lesson-durations-context';

export type { SubtitleTrack, LessonChapters, LessonAudioTrack };

/** Delay before autoplay advances to the next lesson after a video ends. */
export const AUTO_ADVANCE_DELAY_MS = 5000;

/** A pending auto-advance: which lesson is next and when the countdown ends. */
export interface AutoAdvance {
  lessonId: string;
  endsAt: number;
}

/** A one-shot seek request (e.g. jumping to a subtitle match in any lesson). */
export interface PendingSeek {
  lessonId: string;
  time: number;
  nonce: number;
}

export type FolderSyncStatus = 'idle' | 'syncing' | 'synced' | 'error';

interface CourseContextType {
  // State
  course: Course | null;
  currentLesson: Lesson | null;
  activeResource: CourseResource | null;
  videoUrl: string | null;
  videoFile: File | null;
  audioTracks: LessonAudioTrack[];
  subtitleTracks: SubtitleTrack[];
  chapters: LessonChapters | null;
  progress: CourseProgress;
  /**
   * Snapshot of `progress` that updates only on course load, lesson start,
   * video end, and explicit completion/reset actions — never on live playback
   * position ticks — so remaining time & ETA stay calm while watching.
   */
  settledProgress: CourseProgress;
  /** Daily watch-pace average snapshotted at the same calm boundaries for ETA. */
  etaPaceSeconds: number;
  autoplay: boolean;
  autoAdvance: AutoAdvance | null;
  pendingSeek: PendingSeek | null;
  sidebarOpen: boolean;
  transcriptOpen: boolean;
  activityOpen: boolean;
  commandPaletteOpen: boolean;
  backupOpen: boolean;
  shortcutsOpen: boolean;
  tourOpen: boolean;
  windowFullscreen: boolean;
  isLoading: boolean;
  /** True while restoring a course on refresh or scanning a newly opened folder before course data mounts. */
  isRestoringCourse: boolean;
  error: string | null;
  hasUnsupportedFormat: boolean;
  requiresPermission: boolean;
  invalidLink: boolean;
  supportsFileSystemAccess: boolean;
  isFallbackSession: boolean;
  syncStatus: FolderSyncStatus;
  syncMessage: string | null;

  // Actions
  openFolder: () => Promise<void>;
  openFolderFromFiles: (files: FileList) => Promise<void>;
  resumeRecentCourse: (folderName: string) => Promise<void>;
  selectLesson: (lesson: Lesson, seekTime?: number) => Promise<void>;
  clearPendingSeek: () => void;
  openResource: (resource: CourseResource) => Promise<void>;
  closeResource: () => void;
  nextLesson: () => void;
  prevLesson: () => void;
  toggleAutoplay: () => void;
  toggleSidebar: () => void;
  toggleTranscript: () => void;
  setActivityOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setBackupOpen: (open: boolean) => void;
  setShortcutsOpen: (open: boolean) => void;
  setTourOpen: (open: boolean) => void;
  toggleWindowFullscreen: () => void;
  exitWindowFullscreen: () => void;
  markComplete: (lessonId: string) => void;
  setModuleComplete: (moduleId: string, completed: boolean) => void;
  resetProgress: () => void;
  reloadCourseProgress: () => void;
  syncToFolder: () => Promise<void>;
  hideLesson: (lessonId: string) => void;
  updatePosition: (position: number) => void;
  onVideoEnded: () => void;
  cancelAutoAdvance: () => void;
  closeCourse: () => void;
  refreshCourse: () => Promise<void>;
  grantPermission: () => Promise<void>;
}

const CourseContext = createContext<CourseContextType | null>(null);

export function useCourse() {
  const ctx = useContext(CourseContext);
  if (!ctx) throw new Error('useCourse must be used within CourseProvider');
  return ctx;
}

const subscribeNoop = () => () => {};

const TRANSCRIPT_OPEN_KEY = 'foleyo_transcript_open';
const TRANSCRIPT_OPEN_EVENT = 'foleyo_transcript_open_updated';

function readTranscriptOpen(): boolean {
  try {
    return localStorage.getItem(TRANSCRIPT_OPEN_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeTranscriptOpen(open: boolean) {
  try {
    localStorage.setItem(TRANSCRIPT_OPEN_KEY, String(open));
    window.dispatchEvent(new Event(TRANSCRIPT_OPEN_EVENT));
  } catch {
    // storage unavailable
  }
}

function subscribeTranscriptOpen(onChange: () => void) {
  window.addEventListener(TRANSCRIPT_OPEN_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(TRANSCRIPT_OPEN_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

export function CourseProvider({ children }: { children: ReactNode }) {
  const supportsFileSystemAccess = useSyncExternalStore(
    subscribeNoop,
    () => typeof window !== 'undefined' && 'showDirectoryPicker' in window,
    () => true
  );
  const transcriptOpen = useSyncExternalStore(
    subscribeTranscriptOpen,
    readTranscriptOpen,
    () => false
  );
  const initialHasCourseParam = useSyncExternalStore(
    subscribeNoop,
    () =>
      typeof window !== 'undefined' &&
      Boolean(new URLSearchParams(window.location.search).get('course')),
    () => false
  );

  const [course, setCourse] = useState<Course | null>(null);
  const [currentLesson, setCurrentLesson] = useState<Lesson | null>(null);
  const [activeResource, setActiveResource] = useState<CourseResource | null>(null);
  const [progress, setProgress] = useState<CourseProgress>(
    createEmptyProgress('')
  );
  const [settledProgress, setSettledProgress] = useState<CourseProgress>(
    createEmptyProgress('')
  );
  const [etaPaceSeconds, setEtaPaceSeconds] = useState<number>(0);
  const latestProgressRef = useRef<CourseProgress>(progress);

  useEffect(() => {
    latestProgressRef.current = progress;
  }, [progress]);

  const commitSettledProgress = useCallback(
    (
      nextOrUpdater:
        | CourseProgress
        | ((prev: CourseProgress) => CourseProgress)
    ) => {
      const next =
        typeof nextOrUpdater === 'function'
          ? nextOrUpdater(latestProgressRef.current)
          : nextOrUpdater;
      latestProgressRef.current = next;
      setProgress(next);
      setSettledProgress(next);
      setEtaPaceSeconds(
        computeWatchStreakStats(readWatchHistory()).averageDailySeconds
      );
    },
    []
  );
  const [autoplay, setAutoplay] = useState(true);
  const [autoAdvance, setAutoAdvance] = useState<AutoAdvance | null>(null);
  const [pendingSeek, setPendingSeek] = useState<PendingSeek | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [activityOpen, setActivityOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const [windowFullscreen, setWindowFullscreen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [cacheRestoreDone, setCacheRestoreDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasUnsupportedFormat, setHasUnsupportedFormat] = useState(false);
  const [requiresPermission, setRequiresPermission] = useState(false);
  const [invalidLink, setInvalidLink] = useState(false);
  const [isFallbackSession, setIsFallbackSession] = useState(false);
  const [syncStatus, setSyncStatus] = useState<FolderSyncStatus>('idle');
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  const isRestoringCourse =
    !course &&
    !invalidLink &&
    (isLoading || (initialHasCourseParam && !cacheRestoreDone));

  // Video/subtitle blob-URL lifecycle, background duration scan
  const {
    videoUrl,
    videoFile,
    audioTracks,
    subtitleTracks,
    chapters,
    loadVideo,
    showVideo,
    resetVideo,
  } = useVideoLoader();
  const {
    lessonDurations,
    setLessonDuration,
    isScanningDurations,
    isModuleScanning,
  } = useDurationScanner(course, !requiresPermission, currentLesson?.moduleId);

  // Track current directory handle for saving to recent courses
  const dirHandleRef = useRef<FileSystemDirectoryHandle | null>(null);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoAdvanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Guards the completed-count → recent-course metadata sync so position
  // ticks (which also change `progress`) don't trigger IndexedDB writes.
  const lastSyncedCompletedRef = useRef<{ courseName: string; completed: number } | null>(null);

  const clearAutoAdvanceTimer = useCallback(() => {
    if (autoAdvanceTimerRef.current) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
  }, []);

  /** Dismiss a pending auto-advance countdown without advancing. */
  const cancelAutoAdvance = useCallback(() => {
    clearAutoAdvanceTimer();
    setAutoAdvance(null);
  }, [clearAutoAdvanceTimer]);

  // Single persistence funnel: every progress change is written once here.
  // (Updaters themselves are pure — StrictMode may invoke them twice.)
  useEffect(() => {
    if (!progress.courseName) return;
    saveProgress(progress);
  }, [progress]);

  const closeCourse = useCallback(
    async (isPopState = false) => {
      if (course && dirHandleRef.current) {
        try {
          const allLessons = course.modules.flatMap((m) => m.lessons);
          const completedCount = allLessons.filter(
            (l) => progress.lessons[l.id]?.completed
          ).length;

          await updateRecentCourseMetadata(dirHandleRef.current.name, {
            lastOpenedAt: Date.now(),
            completedLessons: completedCount,
            percentage:
              course.totalLessons > 0
                ? Math.round((completedCount / course.totalLessons) * 100)
                : 0,
          });
        } catch (e) {
          console.error('Failed to update recent course metadata on close', e);
        }
      }

      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }

      cancelAutoAdvance();
      setWindowFullscreen(false);
      setActiveResource(null);
      resetVideo();
      setCourse(null);
      setCurrentLesson(null);
      setIsFallbackSession(false);
      setSyncStatus('idle');
      setSyncMessage(null);
      dirHandleRef.current = null;

      if (!isPopState) {
        if (window.history.state?.fromDirectLink) {
          window.history.replaceState({}, '', '/');
        } else if (window.history.state?.isCourseOpen) {
          window.history.back();
        } else {
          window.history.pushState({}, '', '/');
        }
      }
    },
    [course, progress, resetVideo, cancelAutoAdvance]
  );

  const toggleWindowFullscreen = useCallback(() => {
    setWindowFullscreen((prev) => !prev);
  }, []);

  const exitWindowFullscreen = useCallback(() => {
    setWindowFullscreen(false);
  }, []);

  useCourseHistory({
    course,
    closeCourse,
    autoAdvanceActive: autoAdvance !== null,
    cancelAutoAdvance,
    windowFullscreen,
    exitWindowFullscreen,
  });

  // Clear pending timers on unmount
  useEffect(() => {
    return () => {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      clearAutoAdvanceTimer();
    };
  }, [clearAutoAdvanceTimer]);

  // Get all visible (non-hidden) lessons in course order
  const getAllLessons = useCallback((): Lesson[] => {
    if (!course) return [];
    const overrides = readLessonOverrides(course.name);
    return getVisibleLessons(course, overrides);
  }, [course]);

  /**
   * Shared logic: once we have a dirHandle and a parsed course,
   * set up state, load progress, resume last lesson, and persist to IndexedDB.
   */
  const initializeCourse = useCallback(
    async (
      dirHandle: FileSystemDirectoryHandle,
      parsedCourse: Course,
      options: { isFallback?: boolean } = {}
    ) => {
      const isFallback = Boolean(options.isFallback);
      dirHandleRef.current = isFallback ? null : dirHandle;
      setIsFallbackSession(isFallback);
      setSyncStatus('idle');
      setSyncMessage(null);

      // Check for codec-risk containers (MKV/MOV)
      const hasUnsupported = parsedCourse.modules.some((m) =>
        m.lessons.some((l) => hasCodecRisk(l.fileName))
      );
      setHasUnsupportedFormat(hasUnsupported);

      setCourse(parsedCourse);

      // Load progress (persisted by the save funnel when it's fresh)
      let courseProgress = loadProgress(parsedCourse.name);
      if (!courseProgress) {
        courseProgress = createEmptyProgress(parsedCourse.name);
      }

      // If the folder contains a portable `.foleyo.json`, merge its progress/notes/settings
      const folderSync = await readCourseSyncFile(dirHandle);
      if (folderSync) {
        courseProgress = applyCourseSyncPayload(
          parsedCourse.name,
          folderSync,
          courseProgress
        );
      }

      commitSettledProgress(courseProgress);

      // Resume last lesson or start from first visible lesson
      const allLessons = parsedCourse.modules.flatMap((m) => m.lessons);
      const overrides = readLessonOverrides(parsedCourse.name);
      const visibleLessons = getVisibleLessons(parsedCourse, overrides);
      const candidates = visibleLessons.length > 0 ? visibleLessons : allLessons;
      let resumeLesson: Lesson | undefined;

      if (courseProgress.lastLessonId) {
        resumeLesson = candidates.find(
          (l) => l.id === courseProgress!.lastLessonId
        );
      }

      if (!resumeLesson) {
        resumeLesson = candidates[0];
      }

      setActiveResource(null);
      if (resumeLesson) {
        if (getLessonKind(resumeLesson) === 'video') {
          const url = await loadVideo(resumeLesson);
          if (url) showVideo(url);
        } else {
          resetVideo();
        }
        setCurrentLesson(resumeLesson);
      }

      // Find the current lesson info for the recent course card
      const currentLessonForCard = resumeLesson || candidates[0];
      const currentModule = parsedCourse.modules.find(
        (m) => m.id === currentLessonForCard?.moduleId
      );

      // Calculate completed count from progress
      const completedCount = candidates.filter(
        (l) => courseProgress!.lessons[l.id]?.completed
      ).length;
      // saveRecentCourse below writes this count; remember it so the
      // metadata-sync effect doesn't immediately write the same thing.
      lastSyncedCompletedRef.current = {
        courseName: parsedCourse.name,
        completed: completedCount,
      };

      if (!isFallback) {
        const recentEntry: RecentCourse = {
          name: parsedCourse.name,
          folderName: dirHandle.name,
          totalLessons: candidates.length,
          completedLessons: completedCount,
          totalModules: parsedCourse.modules.length,
          lastOpenedAt: Date.now(),
          lastLessonTitle: currentLessonForCard?.title || '',
          lastLessonModule: currentModule?.title || '',
          percentage:
            candidates.length > 0
              ? Math.round((completedCount / candidates.length) * 100)
              : 0,
        };
        await saveRecentCourse(recentEntry, dirHandle);

        // Trigger thumbnail generation in the background from the first video lesson
        const firstVideoLesson = allLessons.find((l) => getLessonKind(l) === 'video');
        if (firstVideoLesson) {
          generateCourseThumbnail(parsedCourse.name, firstVideoLesson).catch(console.error);
        }

        await saveCourseCache(dirHandle.name, parsedCourse);

        const urlParam = `?course=${encodeURIComponent(dirHandle.name)}`;
        if (window.location.search === urlParam) {
          window.history.replaceState({ isCourseOpen: true, fromDirectLink: true }, '', urlParam);
        } else if (!window.history.state?.isCourseOpen) {
          window.history.pushState({ isCourseOpen: true, fromDirectLink: false }, '', urlParam);
        } else {
          window.history.replaceState({ isCourseOpen: true, fromDirectLink: false }, '', urlParam);
        }
      }

      setCourse(parsedCourse);
    },
    [loadVideo, showVideo, resetVideo, commitSettledProgress]
  );

  // Open folder picker
  const openFolder = useCallback(async () => {
    setIsLoading(true);
    setError(null);

    try {
      // Check browser support
      if (!('showDirectoryPicker' in window)) {
        setError(
          'Your browser does not support the File System Access API. Please use Chrome or Edge.'
        );
        setIsLoading(false);
        return;
      }

      const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      const parsedCourse = await parseCourseDirectory(dirHandle);

      if (parsedCourse.totalLessons === 0) {
        setError(
          'No video or HTML lesson files found in the selected folder. Make sure your course folder contains .mp4, .m4v, .webm, .ogv, .mkv, .mov, or .html files.'
        );
        setIsLoading(false);
        return;
      }

      await initializeCourse(dirHandle, parsedCourse);
      setIsLoading(false);
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') {
        // User cancelled picker
        setIsLoading(false);
        return;
      }
      console.error('Error opening folder:', e);
      setError(`Failed to open folder: ${e instanceof Error ? e.message : 'Unknown error'}`);
      setIsLoading(false);
    }
  }, [initializeCourse]);

  // Firefox/Safari fallback: open course from `<input type="file" webkitdirectory />`
  const openFolderFromFiles = useCallback(
    async (files: FileList) => {
      if (!files || files.length === 0) return;
      setIsLoading(true);
      setError(null);
      try {
        const virtualDir = buildVirtualDirectoryFromFiles(files);
        if (!virtualDir) {
          setIsLoading(false);
          return;
        }
        const parsedCourse = await parseCourseDirectory(virtualDir);
        if (parsedCourse.totalLessons === 0) {
          setError(
            'No video or HTML lesson files found in the selected folder. Make sure your course folder contains .mp4, .m4v, .webm, .ogv, .mkv, .mov, or .html files.'
          );
          setIsLoading(false);
          return;
        }
        await initializeCourse(virtualDir, parsedCourse, { isFallback: true });
        setIsLoading(false);
      } catch (e) {
        console.error('Error opening folder from files:', e);
        setError(
          `Failed to open folder: ${e instanceof Error ? e.message : 'Unknown error'}`
        );
        setIsLoading(false);
      }
    },
    [initializeCourse]
  );

  // Resume a recently opened course from IndexedDB handle
  const resumeRecentCourse = useCallback(
    async (folderName: string) => {
      setIsLoading(true);
      setError(null);

      try {
        const handle = await getDirectoryHandle(folderName);
        if (!handle) {
          setError('Course folder handle not found. Please open the folder again.');
          setIsLoading(false);
          return;
        }

        // Request permission (may show a prompt)
        const permission = await handle.requestPermission({ mode: 'read' });
        if (permission !== 'granted') {
          setError('Permission denied. Please grant access to continue.');
          setIsLoading(false);
          return;
        }

        const parsedCourse = await parseCourseDirectory(handle);

        if (parsedCourse.totalLessons === 0) {
          setError('No video files found. The folder may have been moved or deleted.');
          setIsLoading(false);
          return;
        }

        await initializeCourse(handle, parsedCourse);
        setIsLoading(false);
      } catch (e) {
        console.error('Error resuming course:', e);
        setError(
          `Failed to resume course: ${e instanceof Error ? e.message : 'Unknown error'}. Try opening the folder again.`
        );
        setIsLoading(false);
      }
    },
    [initializeCourse]
  );

  const clearPendingSeek = useCallback(() => {
    setPendingSeek(null);
  }, []);

  // Select a specific lesson (optionally seeking to a timestamp once loaded)
  const selectLesson = useCallback(
    async (lesson: Lesson, seekTime?: number) => {
      cancelAutoAdvance(); // manual navigation cancels any pending countdown
      setActiveResource(null);
      setError(null);

      // If selecting the already-open lesson with a seekTime, just trigger the seek
      if (
        currentLesson?.id === lesson.id &&
        typeof seekTime === 'number' &&
        Number.isFinite(seekTime)
      ) {
        setPendingSeek({ lessonId: lesson.id, time: Math.max(0, seekTime), nonce: Date.now() });
        return;
      }

      if (typeof seekTime === 'number' && Number.isFinite(seekTime)) {
        setPendingSeek({ lessonId: lesson.id, time: Math.max(0, seekTime), nonce: Date.now() });
      } else {
        setPendingSeek(null);
      }

      try {
        if (saveTimeoutRef.current) {
          clearTimeout(saveTimeoutRef.current);
          saveTimeoutRef.current = null;
        }
        if (getLessonKind(lesson) === 'video') {
          const url = await loadVideo(lesson);
          if (!url) return;
          showVideo(url);
        } else {
          resetVideo();
        }
        setCurrentLesson(lesson);
        commitSettledProgress((prev) => updateLessonProgress(prev, lesson.id, {}));
      } catch (e) {
        console.error('Error loading lesson:', e);
        setError(`Failed to load lesson: ${e instanceof Error ? e.message : 'Unknown error'}`);
      }
    },
    [currentLesson?.id, loadVideo, showVideo, resetVideo, cancelAutoAdvance, commitSettledProgress]
  );

  // Open a non-video course resource (in-app for PDF/MD/TXT/Folder, system/download for others)
  const openResource = useCallback(
    async (resource: CourseResource) => {
      cancelAutoAdvance();
      setError(null);
      if (isInAppResource(resource.kind)) {
        setActiveResource(resource);
        return;
      }
      if (resource.fileHandle) {
        try {
          await downloadFileHandle(resource.fileHandle, resource.name);
        } catch (e) {
          console.error('Error opening resource:', e);
          setError(
            `Failed to open resource: ${e instanceof Error ? e.message : 'Unknown error'}`
          );
        }
      }
    },
    [cancelAutoAdvance]
  );

  const closeResource = useCallback(() => {
    setActiveResource(null);
  }, []);

  // Refresh course to detect new files
  const refreshCourse = useCallback(async () => {
    if (!dirHandleRef.current || !course) return;
    setIsLoading(true);
    setError(null);
    try {
      const parsedCourse = await parseCourseDirectory(dirHandleRef.current);
      await saveCourseCache(dirHandleRef.current.name, parsedCourse);
      setCourse(parsedCourse);

      if (currentLesson) {
        const allLessons = parsedCourse.modules.flatMap(m => m.lessons);
        const newLessonRef = allLessons.find(l => l.id === currentLesson.id);
        if (newLessonRef) {
          setCurrentLesson(newLessonRef);
        }
      }
    } catch (e) {
      console.error('Failed to refresh course:', e);
      setError(
        `Failed to refresh course folder: ${e instanceof Error ? e.message : 'Unknown error'}. The folder may have been moved, renamed, or disconnected.`
      );
    } finally {
      setIsLoading(false);
    }
  }, [course, currentLesson]);

  // Navigate to next lesson
  const nextLesson = useCallback(() => {
    if (!currentLesson || !course) return;
    const allLessons = getAllLessons();
    const currentIdx = allLessons.findIndex((l) => l.id === currentLesson.id);
    if (currentIdx < allLessons.length - 1) {
      selectLesson(allLessons[currentIdx + 1]);
    }
  }, [currentLesson, course, getAllLessons, selectLesson]);

  // Navigate to previous lesson
  const prevLesson = useCallback(() => {
    if (!currentLesson || !course) return;
    const allLessons = getAllLessons();
    const currentIdx = allLessons.findIndex((l) => l.id === currentLesson.id);
    if (currentIdx > 0) {
      selectLesson(allLessons[currentIdx - 1]);
    }
  }, [currentLesson, course, getAllLessons, selectLesson]);

  // Handle video ended
  const onVideoEnded = useCallback(() => {
    if (!currentLesson) return;

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }

    // Mark current lesson as complete and recalculate calm watch-time / ETA stats
    commitSettledProgress((prev) =>
      updateLessonProgress(prev, currentLesson.id, {
        completed: true,
        lastPosition: 0,
      })
    );

    // Auto-play next if enabled — after a cancelable countdown
    if (autoplay) {
      const allLessons = getAllLessons();
      const currentIdx = allLessons.findIndex(
        (l) => l.id === currentLesson.id
      );
      const next =
        currentIdx < allLessons.length - 1 ? allLessons[currentIdx + 1] : null;
      if (next) {
        clearAutoAdvanceTimer();
        setAutoAdvance({
          lessonId: next.id,
          endsAt: Date.now() + AUTO_ADVANCE_DELAY_MS,
        });
        autoAdvanceTimerRef.current = setTimeout(() => {
          autoAdvanceTimerRef.current = null;
          setAutoAdvance(null);
          selectLesson(next);
        }, AUTO_ADVANCE_DELAY_MS);
      }
    }
  }, [currentLesson, autoplay, getAllLessons, selectLesson, clearAutoAdvanceTimer, commitSettledProgress]);

  // Toggle autoplay
  const toggleAutoplay = useCallback(() => {
    setAutoplay((prev) => !prev);
    // Turning autoplay off also dismisses a pending countdown
    if (autoplay) cancelAutoAdvance();
  }, [autoplay, cancelAutoAdvance]);

  // Toggle sidebar
  const toggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => !prev);
  }, []);

  // Toggle transcript panel (persisted in localStorage across refreshes)
  const toggleTranscript = useCallback(() => {
    writeTranscriptOpen(!readTranscriptOpen());
  }, []);

  // Mark lesson complete/incomplete (updater is pure; the metadata sync
  // effect below reacts to the completed-count change)
  const markComplete = useCallback(
    (lessonId: string) => {
      commitSettledProgress((prev) => toggleLessonComplete(prev, lessonId));
    },
    [commitSettledProgress]
  );

  // Mark an entire module complete or incomplete
  const setModuleComplete = useCallback(
    (moduleId: string, completed: boolean) => {
      if (!course) return;
      const mod = course.modules.find((m) => m.id === moduleId);
      if (!mod) return;
      const overrides = readLessonOverrides(course.name);
      const visibleIds = mod.lessons
        .filter((l) => !overrides.hidden?.[l.id])
        .map((l) => l.id);
      const targetIds =
        visibleIds.length > 0 ? visibleIds : mod.lessons.map((l) => l.id);
      commitSettledProgress((prev) =>
        setModuleCompletion(prev, targetIds, completed)
      );
    },
    [course, commitSettledProgress]
  );

  // Reset all progress for the current course
  const resetProgress = useCallback(() => {
    if (!course) return;
    cancelAutoAdvance();
    commitSettledProgress(
      resetCourseProgress(course.name, currentLesson?.id ?? '')
    );
  }, [course, currentLesson, cancelAutoAdvance, commitSettledProgress]);

  // Reload active course progress from localStorage (e.g. after backup import)
  const reloadCourseProgress = useCallback(() => {
    if (!course) return;
    const loaded = loadProgress(course.name);
    commitSettledProgress(loaded ?? createEmptyProgress(course.name));
  }, [course, commitSettledProgress]);

  // Write portable `.foleyo.json` into the open course folder
  const syncToFolder = useCallback(async () => {
    if (!course) return;
    if (!dirHandleRef.current) {
      setSyncStatus('error');
      setSyncMessage(
        'Folder sync requires opening the folder in Chrome or Edge (File System Access API).'
      );
      return;
    }
    setSyncStatus('syncing');
    setSyncMessage(null);
    const payload = buildCourseSyncPayload(course.name, progress);
    const res = await writeCourseSyncFile(dirHandleRef.current, payload);
    if (res.ok) {
      setSyncStatus('synced');
      setSyncMessage('Saved .foleyo.json to course folder');
    } else {
      setSyncStatus('error');
      setSyncMessage(res.reason);
    }
  }, [course, progress]);

  // Hide a lesson (without touching disk); advance if it's currently open
  const hideLesson = useCallback(
    (lessonId: string) => {
      if (!course) return;
      const visibleBefore = getVisibleLessons(
        course,
        readLessonOverrides(course.name)
      );
      setLessonHidden(course.name, lessonId, true);

      if (currentLesson?.id === lessonId) {
        const idx = visibleBefore.findIndex((l) => l.id === lessonId);
        const replacement =
          visibleBefore[idx + 1] ?? visibleBefore[idx - 1] ?? null;
        if (replacement) {
          selectLesson(replacement);
        }
      }
    },
    [course, currentLesson, selectLesson]
  );

  // Sync the completed count to the recent-courses card — only when the
  // count actually changes for this course.
  useEffect(() => {
    if (!course || !dirHandleRef.current) return;

    const allLessons = course.modules.flatMap((m) => m.lessons);
    const completedCount = allLessons.filter(
      (l) => progress.lessons[l.id]?.completed
    ).length;

    const last = lastSyncedCompletedRef.current;
    if (last && last.courseName === course.name && last.completed === completedCount) {
      return;
    }
    lastSyncedCompletedRef.current = {
      courseName: course.name,
      completed: completedCount,
    };

    updateRecentCourseMetadata(dirHandleRef.current.name, {
      completedLessons: completedCount,
      percentage:
        course.totalLessons > 0
          ? Math.round((completedCount / course.totalLessons) * 100)
          : 0,
    }).catch((e) => console.error('Failed to sync course metadata', e));
  }, [course, progress]);

  // Update playback position (debounced save)
  const updatePosition = useCallback(
    (position: number) => {
      if (!currentLesson) return;

      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);

      saveTimeoutRef.current = setTimeout(() => {
        setProgress((prev) =>
          updateLessonProgress(prev, currentLesson.id, {
            lastPosition: position,
          })
        );
      }, 2000); // Save every 2 seconds at most
    },
    [currentLesson]
  );

  const grantPermission = useCallback(async () => {
    if (!dirHandleRef.current || !course) return;
    try {
      const status = await dirHandleRef.current.requestPermission({ mode: 'read' });
      if (status === 'granted') {
        setRequiresPermission(false);
        if (currentLesson && getLessonKind(currentLesson) === 'video') {
          const url = await loadVideo(currentLesson);
          if (url) showVideo(url);
        }
      }
    } catch (e) {
      console.warn('Failed to grant permission', e);
    }
  }, [course, currentLesson, loadVideo, showVideo]);

  // Read URL param on mount to restore cached course state
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const params = new URLSearchParams(window.location.search);
    const courseParam = params.get('course');
    if (!courseParam) return;

    let isCancelled = false;
    async function loadFromCache() {
      setIsLoading(true);
      const dirHandle = await getDirectoryHandle(courseParam!);
      const courseCache = await getCourseCache(courseParam!);

      if (isCancelled) return;

      if (!dirHandle || !courseCache) {
        setInvalidLink(true);
        setCacheRestoreDone(true);
        setIsLoading(false);
        return;
      }

      const status = await checkHandlePermission(courseParam!);
      if (status === 'granted') {
        await initializeCourse(dirHandle, courseCache);
        setCacheRestoreDone(true);
        setIsLoading(false);
        return;
      }

      dirHandleRef.current = dirHandle;

      const hasUnsupported = courseCache.modules.some((m) =>
        m.lessons.some((l) => hasCodecRisk(l.fileName))
      );
      setHasUnsupportedFormat(hasUnsupported);
      setCourse(courseCache);

      let courseProgress = loadProgress(courseCache.name);
      if (!courseProgress) {
        courseProgress = createEmptyProgress(courseCache.name);
      }
      commitSettledProgress(courseProgress);

      const allLessons = courseCache.modules.flatMap((m) => m.lessons);
      const resumeLesson = allLessons.find((l) => l.id === courseProgress!.lastLessonId) || allLessons[0];

      setCurrentLesson(resumeLesson);
      setRequiresPermission(true);
      setCacheRestoreDone(true);
      setIsLoading(false);
    }

    loadFromCache();

    return () => { isCancelled = true; };
  }, [initializeCourse, commitSettledProgress]);

  const value = useMemo(
    () => ({
      course,
      currentLesson,
      activeResource,
      videoUrl,
      videoFile,
      audioTracks,
      subtitleTracks,
      chapters,
      progress,
      settledProgress,
      etaPaceSeconds,
      autoplay,
      autoAdvance,
      pendingSeek,
      sidebarOpen,
      transcriptOpen,
      activityOpen,
      commandPaletteOpen,
      backupOpen,
      shortcutsOpen,
      tourOpen,
      windowFullscreen,
      isLoading,
      isRestoringCourse,
      error,
      hasUnsupportedFormat,
      requiresPermission,
      invalidLink,
      supportsFileSystemAccess,
      isFallbackSession,
      syncStatus,
      syncMessage,
      openFolder,
      openFolderFromFiles,
      resumeRecentCourse,
      selectLesson,
      clearPendingSeek,
      openResource,
      closeResource,
      nextLesson,
      prevLesson,
      toggleAutoplay,
      toggleSidebar,
      toggleTranscript,
      setActivityOpen,
      setCommandPaletteOpen,
      setBackupOpen,
      setShortcutsOpen,
      setTourOpen,
      toggleWindowFullscreen,
      exitWindowFullscreen,
      markComplete,
      setModuleComplete,
      resetProgress,
      reloadCourseProgress,
      syncToFolder,
      hideLesson,
      updatePosition,
      onVideoEnded,
      cancelAutoAdvance,
      closeCourse,
      refreshCourse,
      grantPermission,
    }),
    [
      course,
      currentLesson,
      activeResource,
      videoUrl,
      videoFile,
      audioTracks,
      subtitleTracks,
      chapters,
      progress,
      settledProgress,
      etaPaceSeconds,
      autoplay,
      autoAdvance,
      pendingSeek,
      sidebarOpen,
      transcriptOpen,
      activityOpen,
      commandPaletteOpen,
      backupOpen,
      shortcutsOpen,
      tourOpen,
      windowFullscreen,
      isLoading,
      isRestoringCourse,
      error,
      hasUnsupportedFormat,
      requiresPermission,
      invalidLink,
      supportsFileSystemAccess,
      isFallbackSession,
      syncStatus,
      syncMessage,
      openFolder,
      openFolderFromFiles,
      resumeRecentCourse,
      selectLesson,
      clearPendingSeek,
      openResource,
      closeResource,
      nextLesson,
      prevLesson,
      toggleAutoplay,
      toggleSidebar,
      toggleTranscript,
      setActivityOpen,
      setCommandPaletteOpen,
      setBackupOpen,
      setShortcutsOpen,
      setTourOpen,
      toggleWindowFullscreen,
      exitWindowFullscreen,
      markComplete,
      setModuleComplete,
      resetProgress,
      reloadCourseProgress,
      syncToFolder,
      hideLesson,
      updatePosition,
      onVideoEnded,
      cancelAutoAdvance,
      closeCourse,
      refreshCourse,
      grantPermission,
    ]
  );

  return (
    <CourseContext.Provider value={value}>
      <LessonDurationsProvider
        lessonDurations={lessonDurations}
        setLessonDuration={setLessonDuration}
        isScanningDurations={isScanningDurations}
        isModuleScanning={isModuleScanning}
      >
        {children}
      </LessonDurationsProvider>
    </CourseContext.Provider>
  );
}
