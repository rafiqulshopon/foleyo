'use client';

/**
 * Reusable shimmer skeleton primitive styled from the active theme variables
 * so it matches both dark and light modes seamlessly.
 */
export function Skeleton({ className = '' }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`block skeleton rounded-md ${className}`}
    />
  );
}

/**
 * Matches the main video-player column while the player bundle or lesson loads.
 */
export function VideoPlayerAreaSkeleton({
  showTranscript = false,
}: {
  showTranscript?: boolean;
}) {
  return (
    <div
      className="flex-1 flex flex-col items-center overflow-hidden"
      aria-busy="true"
      aria-label="Loading lesson"
    >
      <div
        className={`w-full px-4 py-6 ${
          showTranscript ? 'max-w-360' : 'max-w-240'
        }`}
      >
        <div
          className={
            showTranscript
              ? 'flex flex-col lg:flex-row lg:items-start gap-6'
              : ''
          }
        >
          <div className={showTranscript ? 'flex-1 min-w-0' : ''}>
            {/* Lesson module + title + action buttons */}
            <div className="mb-4 flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex items-center gap-2">
                  <Skeleton className="h-3 w-36 rounded-full" />
                  <Skeleton className="h-3 w-20 rounded-full" />
                </div>
                <Skeleton className="h-6 w-2/3 max-w-md rounded-lg" />
              </div>
              <div className="shrink-0 flex items-center gap-2">
                <Skeleton className="h-8 w-24 rounded-lg" />
                <Skeleton className="h-8 w-28 rounded-lg" />
              </div>
            </div>

            {/* 16:9 video frame */}
            <div className="relative aspect-video rounded-xl overflow-hidden bg-surface border border-border shadow-sm">
              <Skeleton className="w-full h-full rounded-none opacity-75" />
              <div className="absolute inset-0 flex items-center justify-center">
                <div className="w-14 h-14 rounded-full bg-surface/80 border border-border flex items-center justify-center">
                  <div className="w-6 h-6 rounded-full border-2 border-accent/30 border-t-accent animate-spin" />
                </div>
              </div>
            </div>

            {/* Prev / position / Next navigation row */}
            <div className="flex items-center justify-between mt-5">
              <Skeleton className="h-10 w-28 rounded-xl" />
              <Skeleton className="h-3.5 w-14 rounded-full" />
              <Skeleton className="h-10 w-24 rounded-xl" />
            </div>

            {/* Playback toolbar */}
            <div className="mt-4 bg-surface border border-border rounded-xl px-4 py-3 flex flex-wrap items-center gap-5">
              <Skeleton className="h-7 w-24 rounded-lg" />
              <Skeleton className="h-7 w-28 rounded-lg" />
              <Skeleton className="h-7 w-28 rounded-lg" />
              <Skeleton className="h-7 w-24 rounded-lg" />
              <Skeleton className="ml-auto h-7 w-18 rounded-lg" />
            </div>

            {/* Notes card */}
            <div className="mt-8 bg-surface border border-border rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-border flex items-center justify-between">
                <Skeleton className="h-4 w-28 rounded-md" />
                <Skeleton className="h-7 w-20 rounded-lg" />
              </div>
              <div className="p-5 space-y-2.5">
                <Skeleton className="h-3.5 w-3/4 rounded-md" />
                <Skeleton className="h-3.5 w-1/2 rounded-md" />
                <Skeleton className="h-3.5 w-2/3 rounded-md" />
              </div>
            </div>
          </div>

          {/* Right-side transcript panel skeleton when transcript is kept open */}
          {showTranscript && (
            <div className="w-full lg:w-84 xl:w-96 shrink-0">
              <div className="flex flex-col bg-surface border border-border rounded-xl overflow-hidden h-[420px] lg:h-[calc(100vh-8.5rem)]">
                <div className="px-4 py-3 border-b border-border flex items-center justify-between">
                  <Skeleton className="h-4 w-24 rounded-md" />
                  <Skeleton className="h-5 w-5 rounded-md" />
                </div>
                <div className="px-3 py-2.5 border-b border-border/60 space-y-2">
                  <Skeleton className="h-8 w-full rounded-lg" />
                  <div className="flex items-center justify-between">
                    <Skeleton className="h-6 w-36 rounded-lg" />
                    <Skeleton className="h-3 w-14 rounded-full" />
                  </div>
                </div>
                <div className="flex-1 p-3 space-y-3 overflow-hidden">
                  {Array.from({ length: 8 }).map((_, idx) => (
                    <div key={idx} className="flex items-start gap-2.5">
                      <Skeleton className="h-3.5 w-8 rounded-sm shrink-0 mt-0.5" />
                      <div className="flex-1 space-y-1.5">
                        <Skeleton className="h-3 w-full rounded-sm" />
                        <Skeleton
                          className={`h-3 rounded-sm ${
                            idx % 2 === 0 ? 'w-3/4' : 'w-1/2'
                          }`}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Full course page shell skeleton shown while restoring a `?course=...` link
 * on refresh or scanning a newly opened folder (prevents flashing WelcomeScreen).
 */
export function CoursePageSkeleton({
  showSidebar = true,
  showTranscript = false,
}: {
  showSidebar?: boolean;
  showTranscript?: boolean;
}) {
  return (
    <div
      className="flex-1 flex overflow-hidden"
      aria-busy="true"
      aria-label="Loading course"
    >
      {/* Left curriculum sidebar skeleton */}
      {showSidebar && (
        <aside className="hidden md:flex w-72 border-r border-border bg-surface/50 flex-col shrink-0 overflow-hidden">
          <div className="px-4 py-4 border-b border-border/50 space-y-2">
            <Skeleton className="h-4 w-44 rounded-md" />
            <Skeleton className="h-3 w-28 rounded-full" />
            <Skeleton className="h-8 w-full rounded-lg mt-2" />
          </div>
          <div className="flex-1 p-3 space-y-4 overflow-hidden">
            {[4, 5, 3].map((lessonCount, modIdx) => (
              <div key={modIdx} className="space-y-2">
                <div className="px-2 space-y-1.5">
                  <Skeleton className="h-3.5 w-40 rounded-md" />
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-1 flex-1 rounded-full" />
                    <Skeleton className="h-2.5 w-14 rounded-full" />
                  </div>
                </div>
                <div className="ml-3 pl-3 border-l border-border-subtle space-y-2 py-1">
                  {Array.from({ length: lessonCount }).map((_, lessonIdx) => (
                    <div
                      key={lessonIdx}
                      className="flex items-center gap-2 px-1 py-1"
                    >
                      <Skeleton className="w-4 h-4 rounded-full shrink-0" />
                      <Skeleton
                        className={`h-3 rounded-sm ${
                          lessonIdx % 3 === 0
                            ? 'w-4/5'
                            : lessonIdx % 3 === 1
                              ? 'w-3/5'
                              : 'w-2/3'
                        }`}
                      />
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </aside>
      )}

      <VideoPlayerAreaSkeleton showTranscript={showTranscript} />
    </div>
  );
}
