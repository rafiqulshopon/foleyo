'use client';

import dynamic from 'next/dynamic';
import { VideoPlayerAreaSkeleton } from '@/app/components/course-skeleton';

const VideoPlayer = dynamic(
  () => import('./video-player').then((mod) => ({ default: mod.VideoPlayer })),
  {
    ssr: false,
    loading: () => <VideoPlayerAreaSkeleton />,
  }
);

export { VideoPlayer };
