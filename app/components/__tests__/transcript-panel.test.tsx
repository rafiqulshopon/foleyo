import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, screen, renderHook, act } from '@testing-library/react';
import {
  TranscriptPanel,
  computeTranscriptScrollTop,
} from '@/app/components/transcript-panel';
import {
  CourseProvider,
  useCourse,
  type SubtitleTrack,
} from '@/app/context/course-context';
import type { Lesson } from '@/app/types';

beforeEach(() => {
  localStorage.clear();
});

describe('computeTranscriptScrollTop', () => {
  it('anchors the active cue in the upper-middle reading zone (~36%) and clamps to list bounds', () => {
    // Container 400px tall, 1200px total scrollable content (maxScrollTop = 800)
    // Cue sits at offset 500px inside list, 40px tall -> 500 - 144 + 20 = 376
    expect(computeTranscriptScrollTop(0, 100, 400, 1200, 600, 40)).toBeCloseTo(376, 1);

    // Near top -> clamps to 0
    expect(computeTranscriptScrollTop(0, 100, 400, 1200, 120, 40)).toBe(0);

    // Near bottom -> clamps to maxScrollTop (800)
    expect(computeTranscriptScrollTop(0, 100, 400, 1200, 1250, 40)).toBe(800);

    // Non-scrollable list -> always 0
    expect(computeTranscriptScrollTop(0, 100, 400, 300, 200, 40)).toBe(0);
  });
});

describe('TranscriptPanel isolated smooth auto-scroll', () => {
  const cues = Array.from({ length: 20 }, (_, i) => ({
    id: `cue-${i}`,
    startTime: i * 3,
    endTime: i * 3 + 2.8,
    text: `Transcript line number ${i + 1}`,
  }));

  const tracks: SubtitleTrack[] = [
    { src: 'blob:sub', language: 'en', label: 'English', cues },
  ];

  const lesson = {
    id: 'm1/01.mp4',
    title: 'Intro',
    fileName: '01.mp4',
    moduleId: 'm1',
    index: 0,
    localIndex: 0,
  } as Lesson;

  it('auto-scrolls only its own container without calling scrollIntoView and without falsely pausing', () => {
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;

    // Force reduced motion so scroll updates synchronously in jsdom
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;

    try {
      const { container, rerender } = render(
        <TranscriptPanel
          tracks={tracks}
          currentTime={1}
          onSeek={() => {}}
          onClose={() => {}}
          course={null}
          currentLesson={lesson}
          lessonOverrides={{}}
          onJumpToLessonCue={() => {}}
        />,
      );

      const listEl = container.querySelector('.overflow-y-auto') as HTMLDivElement;
      expect(listEl).not.toBeNull();
      expect(listEl.className).toContain('overscroll-contain');

      Object.defineProperty(listEl, 'clientHeight', { value: 400, configurable: true });
      Object.defineProperty(listEl, 'scrollHeight', { value: 1200, configurable: true });
      listEl.getBoundingClientRect = () =>
        ({ top: 100, left: 0, width: 320, height: 400, bottom: 500, right: 320, x: 0, y: 100, toJSON: () => {} });

      // Mock cue #10 geometry below the fold
      const cue10Btn = screen.getByText('Transcript line number 11').closest('button')!;
      cue10Btn.getBoundingClientRect = () =>
        ({ top: 650, left: 0, width: 300, height: 40, bottom: 690, right: 300, x: 0, y: 650, toJSON: () => {} });

      // Advance video to cue #10 (startTime = 30s)
      rerender(
        <TranscriptPanel
          tracks={tracks}
          currentTime={31}
          onSeek={() => {}}
          onClose={() => {}}
          course={null}
          currentLesson={lesson}
          lessonOverrides={{}}
          onJumpToLessonCue={() => {}}
        />,
      );

      // Must NOT use scrollIntoView (which scrolls the outer video panel!)
      expect(scrollIntoViewSpy).not.toHaveBeenCalled();
      // Must scroll ONLY the transcript's own container
      expect(listEl.scrollTop).toBeGreaterThan(0);

      // Programmatic scroll events must NOT falsely pause auto-scroll
      fireEvent.scroll(listEl);
      expect(screen.queryByText('Auto-scroll paused')).toBeNull();

      // Genuine user wheel gesture pauses auto-scroll and shows Sync button
      fireEvent.wheel(listEl, { deltaY: -120 });
      expect(screen.getByText('Auto-scroll paused')).toBeInTheDocument();

      // Clicking "Sync to video" resumes auto-scroll
      fireEvent.click(screen.getByRole('button', { name: 'Sync to video' }));
      expect(screen.queryByText('Auto-scroll paused')).toBeNull();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});

describe('transcriptOpen persistence across refresh', () => {
  it('remembers open and closed states in localStorage across CourseProvider remounts', () => {
    const first = renderHook(() => useCourse(), { wrapper: CourseProvider });
    expect(first.result.current.transcriptOpen).toBe(false);

    // Turn transcript on
    act(() => {
      first.result.current.toggleTranscript();
    });
    expect(first.result.current.transcriptOpen).toBe(true);
    expect(localStorage.getItem('foleyo_transcript_open')).toBe('true');

    // Simulate page refresh (unmount + fresh CourseProvider mount)
    first.unmount();
    const afterOnRefresh = renderHook(() => useCourse(), { wrapper: CourseProvider });
    expect(afterOnRefresh.result.current.transcriptOpen).toBe(true);

    // Turn transcript off
    act(() => {
      afterOnRefresh.result.current.toggleTranscript();
    });
    expect(afterOnRefresh.result.current.transcriptOpen).toBe(false);
    expect(localStorage.getItem('foleyo_transcript_open')).toBe('false');

    // Simulate page refresh again
    afterOnRefresh.unmount();
    const afterOffRefresh = renderHook(() => useCourse(), { wrapper: CourseProvider });
    expect(afterOffRefresh.result.current.transcriptOpen).toBe(false);
  });
});
