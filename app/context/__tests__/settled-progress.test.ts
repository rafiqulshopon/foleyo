import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { CourseProvider, useCourse } from '@/app/context/course-context';
import { recordWatchSeconds } from '@/app/lib/watch-history';
import { FakeFileHandle } from '@/app/lib/__tests__/helpers/fake-fs';
import type { Lesson } from '@/app/types';

beforeEach(() => {
  localStorage.clear();
  vi.useRealTimers();
});

describe('settledProgress & etaPaceSeconds calm recalculation', () => {
  const makeLesson = (id: string, name: string): Lesson => ({
    id,
    title: name,
    fileName: name,
    fileHandle: new FakeFileHandle(name, new File([''], name)),
    moduleId: 'm1',
    index: 0,
    localIndex: 0,
    kind: 'html',
  });

  it('does not recalculate settledProgress or etaPaceSeconds on live playback ticks, and recalculates on video end or lesson switch', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useCourse(), { wrapper: CourseProvider });
    const l1 = makeLesson('m1/01.html', '01.html');
    const l2 = makeLesson('m1/02.html', '02.html');

    // Start lesson 1
    await act(async () => {
      await result.current.selectLesson(l1);
    });
    const initialSettled = result.current.settledProgress;
    const initialPace = result.current.etaPaceSeconds;

    // Simulate live playback position ticks + watch-history recording during the video
    act(() => {
      result.current.updatePosition(120);
      vi.advanceTimersByTime(2500);
      recordWatchSeconds(180);
    });

    // Live progress saved for resume-on-refresh, but calm stats stayed still
    expect(result.current.progress.lessons[l1.id]?.lastPosition).toBe(120);
    expect(result.current.settledProgress).toBe(initialSettled);
    expect(result.current.etaPaceSeconds).toBe(initialPace);

    // When the video ends, both settledProgress and etaPaceSeconds recalculate
    act(() => {
      result.current.onVideoEnded();
    });
    expect(result.current.settledProgress.lessons[l1.id]?.completed).toBe(true);
    expect(result.current.etaPaceSeconds).toBe(180);

    // More live watch-history seconds while still on l1 do not shift etaPaceSeconds
    act(() => {
      recordWatchSeconds(120);
    });
    expect(result.current.etaPaceSeconds).toBe(180);

    // Starting a new video recalculates both settledProgress and etaPaceSeconds
    await act(async () => {
      await result.current.selectLesson(l2);
    });
    expect(result.current.settledProgress.lastLessonId).toBe(l2.id);
    expect(result.current.etaPaceSeconds).toBe(300);
  });
});
