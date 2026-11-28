'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getLessonKind, type Course } from '@/app/types';

const EMPTY_DURATIONS: Record<string, number> = {};
const EMPTY_MODULES: ReadonlySet<string> = new Set();

/**
 * Background scan: extract duration metadata from every video in the course,
 * in small cancellable batches.
 *
 * - Scans `priorityModuleId` (the active lesson's module) first so module
 *   watch-time resolves quickly.
 * - Exposes `isScanningDurations` and per-module `isModuleScanning(moduleId)`
 *   so the UI can display calm shimmer skeletons instead of flickering partial
 *   totals and jumping ETA dates while calculating.
 * - Pauses automatically when `enabled` is false (e.g. while waiting for folder
 *   read permission after refresh) and resumes cleanly once granted.
 */
export function useDurationScanner(
  course: Course | null,
  enabled: boolean = true,
  priorityModuleId?: string | null,
) {
  const [durationsState, setDurationsState] = useState<{
    course: Course | null;
    map: Record<string, number>;
  }>({ course: null, map: EMPTY_DURATIONS });
  const [completedCourse, setCompletedCourse] = useState<Course | null>(null);
  const [completedModulesState, setCompletedModulesState] = useState<{
    course: Course | null;
    ids: ReadonlySet<string>;
  }>({ course: null, ids: EMPTY_MODULES });

  const durationsRef = useRef<{ course: Course | null; map: Record<string, number> }>({
    course: null,
    map: {},
  });
  const priorityModuleIdRef = useRef(priorityModuleId);
  useEffect(() => {
    priorityModuleIdRef.current = priorityModuleId;
  }, [priorityModuleId]);

  const setLessonDuration = useCallback(
    (lessonId: string, duration: number) => {
      if (!course || !duration || !isFinite(duration) || duration <= 0) return;
      const rounded = Math.round(duration);
      const currentMap =
        durationsRef.current.course === course ? durationsRef.current.map : {};
      if (currentMap[lessonId] === rounded) return;
      const nextMap = { ...currentMap, [lessonId]: rounded };
      durationsRef.current = { course, map: nextMap };
      setDurationsState({ course, map: nextMap });
    },
    [course],
  );

  useEffect(() => {
    if (!course || !enabled) return;

    const targetCourse = course;
    let cancelled = false;
    const blobUrls: string[] = [];

    async function scanDurations() {
      // Order modules with the active module first so its remaining time resolves first
      const prioId = priorityModuleIdRef.current;
      const orderedModules = [...targetCourse.modules].sort((a, b) => {
        if (a.id === prioId) return -1;
        if (b.id === prioId) return 1;
        return 0;
      });

      const doneModules = new Set<string>();
      const BATCH_SIZE = 3;

      for (const mod of orderedModules) {
        if (cancelled) break;

        const videoLessons = mod.lessons.filter(
          (l) => getLessonKind(l) === 'video',
        );

        for (let i = 0; i < videoLessons.length; i += BATCH_SIZE) {
          if (cancelled) break;

          const batch = videoLessons.slice(i, i + BATCH_SIZE);
          await Promise.all(
            batch.map(async (lesson) => {
              if (cancelled) return;

              const currentMap =
                durationsRef.current.course === targetCourse
                  ? durationsRef.current.map
                  : {};
              if (currentMap[lesson.id]) return;

              try {
                const file = await lesson.fileHandle.getFile();
                if (cancelled) return;
                const url = URL.createObjectURL(file);
                blobUrls.push(url);

                const duration = await new Promise<number>((resolve, reject) => {
                  const video = document.createElement('video');
                  video.preload = 'metadata';
                  video.muted = true;

                  const cleanup = () => {
                    video.removeAttribute('src');
                    video.load();
                  };

                  video.onerror = () => {
                    cleanup();
                    reject(new Error('Failed to load metadata'));
                  };

                  const timer = setTimeout(() => {
                    cleanup();
                    reject(new Error('Metadata timeout'));
                  }, 10000);

                  video.onloadedmetadata = () => {
                    clearTimeout(timer);
                    const dur = video.duration;
                    cleanup();
                    if (dur && isFinite(dur) && dur > 0) {
                      resolve(dur);
                    } else {
                      reject(new Error('Invalid duration'));
                    }
                  };

                  video.src = url;
                });

                if (!cancelled) {
                  setLessonDuration(lesson.id, duration);
                }
              } catch {
                // Silently skip videos that fail metadata extraction
              }
            }),
          );
        }

        if (!cancelled) {
          doneModules.add(mod.id);
          setCompletedModulesState({
            course: targetCourse,
            ids: new Set(doneModules),
          });
        }
      }

      if (!cancelled) {
        setCompletedCourse(targetCourse);
      }
    }

    scanDurations();

    return () => {
      cancelled = true;
      blobUrls.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      });
    };
  }, [course, enabled, setLessonDuration]);

  const lessonDurations =
    durationsState.course === course ? durationsState.map : EMPTY_DURATIONS;

  const hasVideoLessons = useMemo(
    () =>
      Boolean(
        course?.modules.some((m) =>
          m.lessons.some((l) => getLessonKind(l) === 'video'),
        ),
      ),
    [course],
  );

  const isScanningDurations = Boolean(
    course && enabled && hasVideoLessons && completedCourse !== course,
  );

  const completedModuleIds =
    completedModulesState.course === course
      ? completedModulesState.ids
      : EMPTY_MODULES;

  const isModuleScanning = useCallback(
    (moduleId: string | undefined): boolean => {
      if (!moduleId || !isScanningDurations) return false;
      return !completedModuleIds.has(moduleId);
    },
    [isScanningDurations, completedModuleIds],
  );

  return {
    lessonDurations,
    setLessonDuration,
    isScanningDurations,
    isModuleScanning,
  };
}
